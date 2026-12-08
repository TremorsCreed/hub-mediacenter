import { Router } from 'express'
import { z } from 'zod'
import { randomUUID, createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { db } from '../db'
import { isValidAdminToken } from '../auth'
import { isConnected, sendPlayCommand } from '../ws'
import { ensureAwake } from '../wake'
import { WsPlayCommand } from '../types'
import {
  RommError, rommGet, rommFetchAsset, accountInfo, unlinkAccount, startPairing, getPairing, cancelPairingsOf, getAccount,
} from '../romm'
import { registerRequest, getRequest, failRequest, getAllSessions } from '../frontstation'
import { isDead, markDead } from '../imageNegCache'
import { rommUrl } from '../modules/romm'

// Module « Jeux » : catalogue RomM (jeton du profil actif), lancement dans FrontStation
// sur un appareil, suivi des demandes. Le jeton RomM ne sort jamais d'ici.
const router = Router()

const FRONTSTATION_PKG = 'tech.tremors.frontstation'

function userIdOf(req: any): number | null { return (req as any).userId ?? null }

function sendError(res: any, e: unknown) {
  if (e instanceof RommError) return res.status(e.status).json({ error: e.code, message: e.message })
  console.error('[games]', (e as Error)?.message)
  return res.status(500).json({ error: 'internal', message: 'Erreur interne' })
}

// Seul le profil lui-même ou un admin (token PIN) peut gérer l'association d'un compte.
function canManage(req: any, targetUserId: number): boolean {
  const me = userIdOf(req)
  if (me != null && me === targetUserId) return true
  return isValidAdminToken(req.header('X-Admin-Token') ?? undefined)
}

// ── Compte RomM d'un profil ──────────────────────────────────────────────────
router.get('/account', async (req, res) => {
  const uid = userIdOf(req)
  if (uid == null) return res.json({ linked: false })
  res.json({ ...(await accountInfo(uid)), romm_url: await rommUrl() })
})

router.post('/account/pair', async (req, res) => {
  const parsed = z.object({ user_id: z.number().int().optional() }).safeParse(req.body ?? {})
  if (!parsed.success) return res.status(400).json({ error: 'corps invalide' })
  const target = parsed.data.user_id ?? userIdOf(req)
  if (target == null) return res.status(403).json({ error: 'no_profile' })
  if (!canManage(req, target)) return res.status(403).json({ error: 'forbidden' })
  const { rows } = await db.execute({ sql: 'SELECT name FROM users WHERE id = ?', args: [target] })
  if (!rows.length) return res.status(404).json({ error: 'profil introuvable' })
  try {
    res.json(await startPairing(target, String((rows[0] as any).name)))
  } catch (e) { sendError(res, e) }
})

router.get('/account/pair/:id', (req, res) => {
  const p = getPairing(req.params.id)
  if (!p) return res.status(404).json({ error: 'appairage introuvable ou terminé' })
  if (!canManage(req, p.user_id)) return res.status(403).json({ error: 'forbidden' })
  res.json(p)
})

router.delete('/account/:userId', async (req, res) => {
  const target = parseInt(req.params.userId, 10)
  if (!Number.isFinite(target)) return res.status(400).json({ error: 'userId invalide' })
  if (!canManage(req, target)) return res.status(403).json({ error: 'forbidden' })
  cancelPairingsOf(target)
  await unlinkAccount(target)
  res.json({ ok: true })
})

// ── Catalogue ────────────────────────────────────────────────────────────────
function needProfile(req: any, res: any): number | null {
  const uid = userIdOf(req)
  if (uid == null) { res.status(403).json({ error: 'no_profile', message: 'Aucun profil actif' }); return null }
  return uid
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

function slimRom(g: any) {
  return {
    id: Number(g.id),
    name: str(g.name) || str(g.fs_name_no_ext) || str(g.fs_name),
    platform_id: g.platform_id ?? null,
    platform_slug: str(g.platform_slug),
    platform_name: str(g.platform_display_name) || str(g.platform_custom_name) || str(g.platform_slug),
    cover_small: str(g.path_cover_small) || null,
    cover_large: str(g.path_cover_large) || null,
    summary: str(g.summary),
    last_played: g.rom_user?.last_played ?? null,
    hidden: g.rom_user?.hidden === true,
  }
}

router.get('/platforms', async (req, res) => {
  const uid = needProfile(req, res); if (uid == null) return
  try {
    const list = await rommGet(uid, '/api/platforms')
    const arr: any[] = Array.isArray(list) ? list : []
    const out = arr
      .filter(p => Number(p.rom_count) > 0)
      .map(p => ({
        id: Number(p.id), slug: str(p.slug), fs_slug: str(p.fs_slug),
        name: str(p.custom_name) || str(p.display_name) || str(p.name),
        rom_count: Number(p.rom_count) || 0,
      }))
    // Plusieurs consoles au même nom (Arcade CPS1, CPS2, CPS3) : on les distingue par leur
    // dossier dans RomM, comme FrontStation.
    const seen = new Map<string, number>()
    for (const p of out) seen.set(p.name, (seen.get(p.name) ?? 0) + 1)
    for (const p of out) if ((seen.get(p.name) ?? 0) > 1 && p.fs_slug) p.name = `${p.name} ${p.fs_slug.toUpperCase()}`
    res.json(out
      .map(({ fs_slug: _f, ...p }) => p)
      .sort((a, b) => a.name.localeCompare(b.name, 'fr')))
  } catch (e) { sendError(res, e) }
})

const ListSchema = z.object({
  platform_id: z.coerce.number().int().optional(),
  collection_id: z.coerce.number().int().optional(),
  q: z.string().max(100).optional(),
  favorite: z.enum(['1', 'true']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(48),
  offset: z.coerce.number().int().min(0).default(0),
})

router.get('/roms', async (req, res) => {
  const uid = needProfile(req, res); if (uid == null) return
  const parsed = ListSchema.safeParse(req.query)
  if (!parsed.success) return res.status(400).json({ error: 'paramètres invalides' })
  const { platform_id, collection_id, q, favorite, limit, offset } = parsed.data
  const qs = new URLSearchParams({ order_by: 'name', order_dir: 'asc', limit: String(limit), offset: String(offset) })
  if (platform_id != null) qs.set('platform_ids', String(platform_id))
  if (collection_id != null) qs.set('collection_id', String(collection_id))
  // Favoris du joueur : la collection « Favorites » de RomM, comme FrontStation.
  if (favorite) qs.set('favorite', 'true')
  if (q?.trim()) qs.set('search_term', q.trim())
  try {
    const page = await rommGet(uid, `/api/roms?${qs}`)
    const items: any[] = Array.isArray(page?.items) ? page.items : []
    res.json({
      total: Number(page?.total ?? items.length),
      offset, limit,
      items: items.map(slimRom).filter(g => !g.hidden),
    })
  } catch (e) { sendError(res, e) }
})

// Collections du joueur dans RomM. Les favoris sont aussi une collection : ils ont déjà
// leur rangée, on ne les répète pas ici.
router.get('/collections', async (req, res) => {
  const uid = needProfile(req, res); if (uid == null) return
  try {
    const list = await rommGet(uid, '/api/collections')
    const arr: any[] = Array.isArray(list) ? list : []
    res.json(arr
      .filter(c => c.is_favorite !== true)
      .map(c => ({
        id: Number(c.id), name: str(c.name) || 'Sans nom', description: str(c.description),
        rom_count: Number(c.rom_count ?? (Array.isArray(c.rom_ids) ? c.rom_ids.length : 0)) || 0,
      }))
      .filter(c => c.rom_count > 0)
      .sort((a, b) => a.name.localeCompare(b.name, 'fr')))
  } catch (e) { sendError(res, e) }
})

router.get('/recent', async (req, res) => {
  const uid = needProfile(req, res); if (uid == null) return
  try {
    const page = await rommGet(uid, '/api/roms?last_played=true&order_by=last_played&order_dir=desc&limit=20&offset=0')
    const items: any[] = Array.isArray(page?.items) ? page.items : []
    res.json(items.map(slimRom).filter(g => !g.hidden))
  } catch (e) { sendError(res, e) }
})

router.get('/roms/:id', async (req, res) => {
  const uid = needProfile(req, res); if (uid == null) return
  const id = parseInt(req.params.id, 10)
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'id invalide' })
  try {
    const g = await rommGet(uid, `/api/roms/${id}`)
    const md = g?.metadatum ?? {}
    const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(x => String(x)).filter(Boolean) : [])
    res.json({
      ...slimRom(g),
      genres: list(md.genres),
      companies: list(md.companies),
      player_count: md.player_count ?? null,
      first_release_date: md.first_release_date ?? null,
      regions: list(g.regions),
      languages: list(g.languages),
      size_bytes: Number(g.fs_size_bytes) || null,
    })
  } catch (e) { sendError(res, e) }
})

// ── Jaquettes (proxy + cache disque) ─────────────────────────────────────────
const COVER_DIR = join(process.env.DATA_DIR || (process.env.DB_PATH ? dirname(process.env.DB_PATH) : process.cwd()), 'romm-cover-cache')
if (!existsSync(COVER_DIR)) mkdirSync(COVER_DIR, { recursive: true })

// GET /api/games/cover?path=/assets/romm/resources/... : chemin relatif au serveur RomM.
// Les jaquettes sont publiques ; un <img> n'envoie pas X-User-Id, donc pas de jeton ici
// sauf en repli (un compte lié quelconque) si RomM les protège.
router.get('/cover', async (req, res) => {
  const path = String(req.query.path ?? '')
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('..') || path.includes('://') || path.length > 600) {
    return res.status(400).json({ error: 'chemin invalide' })
  }
  const hash = createHash('md5').update(path).digest('hex')
  const file = join(COVER_DIR, hash)
  const ctFile = file + '.ct'
  const send = (buf: Buffer, ct: string) => {
    res.set('Content-Type', ct)
    res.set('Cache-Control', 'public, max-age=2592000, immutable')
    res.send(buf)
  }
  if (existsSync(file)) {
    try { return send(readFileSync(file), existsSync(ctFile) ? readFileSync(ctFile, 'utf-8') : 'image/jpeg') } catch { /* refetch */ }
  }
  if (isDead(hash)) return res.status(404).end()
  // Module éteint : pas de jaquette, et surtout pas de marque « introuvable » durable.
  if (!(await rommUrl())) return res.status(404).end()
  let asset = await rommFetchAsset(path)
  if (!asset) {
    const { rows } = await db.execute('SELECT user_id FROM romm_accounts ORDER BY updated_at DESC LIMIT 1')
    if (rows.length) {
      const acc = await getAccount(Number((rows[0] as any).user_id))
      if (acc) asset = await rommFetchAsset(path, acc.access_token)
    }
  }
  if (!asset || !asset.contentType.startsWith('image/')) { markDead(hash); return res.status(404).end() }
  try { writeFileSync(file, asset.buf); writeFileSync(ctFile, asset.contentType) } catch { /* cache best-effort */ }
  send(asset.buf, asset.contentType)
})

// ── Appareils proposés pour jouer ────────────────────────────────────────────
interface Target { id: string; name: string; platform: string; online: boolean; supported: boolean; reason?: string }

async function loadTargets(): Promise<Target[]> {
  const { rows } = await db.execute('SELECT id, name, platform, apps FROM devices ORDER BY name')
  return (rows as any[])
    .filter(d => d.platform !== 'companion')
    .map(d => {
      const online = isConnected(String(d.id))
      let supported = false
      let reason: string | undefined
      if (d.platform === 'pc_windows') {
        supported = true
      } else if (d.platform === 'fire_tv') {
        reason = 'FrontStation n\'est pas disponible sur Fire TV pour l\'instant'
      } else {
        let apps: string[] = []
        try { apps = d.apps ? JSON.parse(d.apps) : [] } catch { /* liste illisible */ }
        if (apps.includes(FRONTSTATION_PKG)) supported = true
        else reason = 'FrontStation n\'est pas installée sur cet appareil'
      }
      return { id: String(d.id), name: String(d.name), platform: String(d.platform), online, supported, reason }
    })
}

router.get('/devices', async (req, res) => {
  const targets = await loadTargets()
  const uid = userIdOf(req)
  let defaultDevice: string | null = null
  if (uid != null) {
    const { rows } = await db.execute({ sql: 'SELECT default_device_id FROM users WHERE id = ?', args: [uid] })
    defaultDevice = ((rows[0] as any)?.default_device_id as string) || null
  }
  res.json({ devices: targets, default_device_id: defaultDevice })
})

// ── Lancer ───────────────────────────────────────────────────────────────────
const PlaySchema = z.object({
  device_id: z.string().min(1),
  rom_id: z.number().int(),
  profile_id: z.number().int().optional(),
  mode: z.enum(['host']).optional(),
})

router.post('/play', async (req, res) => {
  const parsed = PlaySchema.safeParse(req.body ?? {})
  if (!parsed.success) return res.status(400).json({ error: 'corps invalide', message: 'device_id et rom_id requis' })
  const { device_id, rom_id, mode } = parsed.data
  const profileId = parsed.data.profile_id ?? userIdOf(req)
  if (profileId == null) return res.status(403).json({ error: 'no_profile', message: 'Aucun profil actif' })
  // Jouer « en tant que » un autre profil : réservé à l'admin.
  if (profileId !== userIdOf(req) && !isValidAdminToken(req.header('X-Admin-Token') ?? undefined)) {
    return res.status(403).json({ error: 'forbidden' })
  }

  const acc = await getAccount(profileId)
  if (!acc) return res.status(409).json({ error: 'not_linked', message: 'Ce profil n\'a pas de compte RomM associé' })

  const target = (await loadTargets()).find(t => t.id === device_id)
  if (!target) return res.status(404).json({ error: 'device_not_found', message: 'Appareil introuvable' })
  if (!target.supported) return res.status(422).json({ error: 'unsupported_device', message: target.reason ?? 'Appareil non pris en charge' })
  if (!target.online) return res.status(503).json({ error: 'device_offline', message: `${target.name} est hors ligne` })

  // Le jeu existe-t-il, et que vaut-il ? (nom/jaquette pour le bandeau et l'historique)
  let rom: ReturnType<typeof slimRom>
  try {
    rom = slimRom(await rommGet(profileId, `/api/roms/${rom_id}`))
  } catch (e) {
    if (e instanceof RommError && e.code === 'romm_http') return res.status(404).json({ error: 'rom_not_found', message: 'Jeu introuvable dans RomM' })
    return sendError(res, e)
  }

  const reqId = randomUUID().replace(/-/g, '').slice(0, 12)
  const link = `frontstation://jouer/${rom_id}?joueur=${encodeURIComponent(acc.romm_username)}&req=${reqId}${mode === 'host' ? '&mode=host' : ''}`

  const cmd: WsPlayCommand = target.platform === 'pc_windows'
    // PC : l'agent ouvre le lien (protocole Windows inscrit par FrontStation).
    ? { type: 'play', catalog_id: `romm:${rom_id}`, app: 'external', title: rom.name, external_url: link, external_platform: 'frontstation', requester: 'manual' }
    // Android : l'AppLauncher fait un ACTION_VIEW de media_uri restreint au package.
    : { type: 'play', catalog_id: `romm:${rom_id}`, app: 'app', title: rom.name, package: FRONTSTATION_PKG, media_uri: link, requester: 'manual' }

  registerRequest({
    req: reqId, device_id, profile_id: profileId, rom_id, mode: mode === 'host' ? 'host' : 'solo',
    name: rom.name, platform: rom.platform_name, cover_path: rom.cover_small ?? rom.cover_large ?? '',
  }, acc.romm_username)

  await ensureAwake(device_id)
  if (!sendPlayCommand(device_id, cmd)) {
    failRequest(reqId, 'Envoi à l\'appareil impossible')
    return res.status(503).json({ error: 'send_failed', message: 'Envoi de la commande à l\'appareil impossible' })
  }
  console.log(`[games] lancement « ${rom.name} » (#${rom_id}) sur ${target.name} pour ${acc.romm_username} req=${reqId}${mode === 'host' ? ' (host)' : ''}`)
  res.json({ req: reqId })
})

// Parties partagées en cours (FrontStation en hôte) : le Hub prévient les autres membres
// du foyer. Le joueur est retrouvé par son pseudo RomM pour afficher son prénom.
router.get('/shared', async (_req, res) => {
  const hosts = getAllSessions().filter(s => s.host)
  if (!hosts.length) return res.json([])
  const { rows: devs } = await db.execute('SELECT id, name FROM devices')
  const devName = new Map((devs as any[]).map(d => [String(d.id), String(d.name)]))
  const { rows: accs } = await db.execute('SELECT a.user_id, a.romm_username, u.name FROM romm_accounts a JOIN users u ON u.id = a.user_id')
  const byLogin = new Map((accs as any[]).map(a => [String(a.romm_username).toLowerCase(), { id: Number(a.user_id), name: String(a.name) }]))
  res.json(hosts.map(s => {
    const who = byLogin.get(s.joueur.toLowerCase())
    return {
      key: `${s.device_id}:${s.req}`, device_id: s.device_id, device_name: devName.get(s.device_id) ?? s.machine,
      user_id: who?.id ?? null, player: who?.name ?? s.joueur, rom_id: s.rom_id, name: s.name, platform: s.platform,
      cover_path: s.cover_path, state: s.state, started_at: s.started_at,
    }
  }))
})

router.get('/requests/:req', (req, res) => {
  const r = getRequest(req.params.req)
  if (!r) return res.status(404).json({ error: 'demande inconnue ou trop ancienne' })
  res.json({
    req: r.req, device_id: r.device_id, rom_id: r.rom_id, mode: r.mode, state: r.state,
    name: r.name, platform: r.platform, cover_path: r.cover_path, message: r.message, minutes: r.minutes,
    updated_at: r.updated_at,
  })
})

export default router
