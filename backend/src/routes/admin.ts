import { Router } from 'express'
import { readFileSync } from 'fs'
import { join } from 'path'
import { db } from '../db'
import { isConnected } from '../ws'
import { jf, jellyfinConfigured, jellyfinUrl } from '../jellyfin'
import { tmdbKeyInfo, checkTmdbKey, maskTmdbKey } from '../tmdbKey'
import { getRefreshHours } from '../iptvVodCache'
import { startCompute } from '../reco/service'
import { listModules, readModule, isModuleConfigured } from '../modules/registry'
import '../modules/audiobookshelf'

// Tableau de santé de la section Admin (monté derrière requireAdmin) : une ligne par
// service dont dépend le Hub, pour répondre d'un coup d'œil à « qu'est-ce qui tourne ? ».
const router = Router()

type State = 'ok' | 'warn' | 'ko' | 'off'
interface Service { key: string; label: string; state: State; detail: string; link?: string }

let BUILD = { version: '0.0.0', buildTime: '' }
try { BUILD = JSON.parse(readFileSync(join(__dirname, '..', 'build-info.json'), 'utf8')) } catch { /* dev (tsx) : pas de stamp */ }

// Un appareil non vu depuis ce délai est considéré comme inactif (proposé au nettoyage).
export const STALE_DEVICE_MS = 30 * 24 * 60 * 60 * 1000

// Les contrôles réseau (TMDB, Jellyfin) sont gardés 2 min : la page se rafraîchit seule.
const CHECK_TTL_MS = 2 * 60 * 1000
const checks = new Map<string, { at: number; value: unknown }>()
async function cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const hit = checks.get(key)
  if (hit && Date.now() - hit.at < CHECK_TTL_MS) return hit.value as T
  const value = await fn()
  checks.set(key, { at: Date.now(), value })
  return value
}

const count = async (sql: string): Promise<number> => {
  const { rows } = await db.execute(sql)
  return Number((rows[0] as any)?.n ?? 0)
}

async function jellyfinService(): Promise<Service> {
  const base = { key: 'jellyfin', label: 'Jellyfin (bibliothèque)', link: '/admin/credentials' }
  if (!jellyfinConfigured()) return { ...base, state: 'off', detail: 'Aucune clé : à saisir dans Identifiants' }
  const info = await cached('jellyfin', () => jf<any>('/System/Info', { timeoutMs: 4000 }).catch(() => null))
  return info
    ? { ...base, state: 'ok', detail: `${jellyfinUrl()} · version ${info.Version ?? '?'}` }
    : { ...base, state: 'ko', detail: `${jellyfinUrl()} ne répond pas` }
}

async function plexService(): Promise<Service> {
  const base = { key: 'plex', label: 'Compte Plex (Découvrir)', link: '/admin/credentials' }
  const { rows } = await db.execute('SELECT auth_token, parked_token, server_url FROM plex_config WHERE id = 1')
  const row = rows[0] as any
  if (!row?.auth_token && row?.parked_token) return { ...base, state: 'off', detail: 'Désactivé dans Identifiants (compte toujours lié)' }
  return row?.auth_token
    ? { ...base, state: 'ok', detail: `Connecté${row.server_url ? ' · ' + row.server_url : ''}` }
    : { ...base, state: 'off', detail: 'Non connecté : la recherche Découvrir est limitée' }
}

async function tmdbService(): Promise<Service> {
  const base = { key: 'tmdb', label: 'TMDB (« Pour toi », affiches)', link: '/admin/credentials' }
  const info = await tmdbKeyInfo()
  if (!info.key) return { ...base, state: 'ko', detail: 'Aucune clé : saisis-la dans Identifiants' }
  const from = info.source === 'credential' ? 'identifiant du Hub' : 'variable de la stack'
  const hint = `clé ${maskTmdbKey(info.key).key_kind} (${from})`
  const check = await cached('tmdb:' + maskTmdbKey(info.key).key_hint, () => checkTmdbKey(info.key))
  if (check === 'ok') return { ...base, state: 'ok', detail: hint }
  if (check === 'invalid') return { ...base, state: 'ko', detail: `${hint} refusée par TMDB` }
  return { ...base, state: 'warn', detail: `${hint} · TMDB injoignable` }
}

async function linkedAppService(key: string, label: string, type: string, table: string): Promise<Service> {
  const base = { key, label, link: '/admin/credentials' }
  const hasApp = await count(`SELECT COUNT(*) AS n FROM credentials WHERE type = '${type}'`)
  if (!hasApp) return { ...base, state: 'off', detail: 'Application non configurée' }
  const linked = await count(`SELECT COUNT(*) AS n FROM ${table}`)
  return { ...base, state: linked ? 'ok' : 'warn', detail: linked ? `${linked} profil${linked > 1 ? 's' : ''} lié${linked > 1 ? 's' : ''}` : 'Aucun profil lié' }
}

async function iptvService(): Promise<Service> {
  const base = { key: 'iptv', label: 'IPTV', link: '/admin/credentials' }
  const active = await count("SELECT COUNT(*) AS n FROM credentials WHERE type = 'xtream'")
  const disabled = await count("SELECT COUNT(*) AS n FROM credentials WHERE type = 'xtream_disabled'")
  if (!active) return { ...base, state: disabled ? 'warn' : 'off', detail: disabled ? 'Toutes les sources sont désactivées' : 'Aucune source' }
  const { rows } = await db.execute('SELECT MAX(loaded_at) AS t FROM iptv_list_cache')
  const last = Number((rows[0] as any)?.t ?? 0)
  const hours = getRefreshHours()
  const age = last ? Date.now() - last : Infinity
  const parts = [`${active} source${active > 1 ? 's' : ''} active${active > 1 ? 's' : ''}`]
  if (disabled) parts.push(`${disabled} désactivée${disabled > 1 ? 's' : ''}`)
  parts.push(`mise à jour toutes les ${hours} h`)
  // Deux cycles manqués : le fournisseur ne répond sans doute plus.
  return { ...base, state: age > 2 * hours * 3600_000 ? 'warn' : 'ok', detail: parts.join(' · '), ...(last ? { at: last } : {}) } as Service
}

async function llmService(): Promise<Service> {
  const base = { key: 'llm', label: 'IA du companion', link: '/admin/llm' }
  const { rows } = await db.execute('SELECT active_provider, fallback_provider FROM llm_settings WHERE id = 1').catch(() => ({ rows: [] as any[] }))
  const active = (rows[0] as any)?.active_provider
  const fallback = (rows[0] as any)?.fallback_provider
  if (!active) return { ...base, state: 'off', detail: 'Aucun fournisseur actif' }
  const { rows: p } = await db.execute({ sql: 'SELECT model FROM llm_providers WHERE provider = ?', args: [active] })
  return { ...base, state: 'ok', detail: `${active}${(p[0] as any)?.model ? ' · ' + (p[0] as any).model : ''}${fallback ? ` · secours : ${fallback}` : ''}` }
}

// Une ligne de santé par module du registre qui sait se tester.
function moduleServices(safe: (p: Promise<Service>, key: string, label: string) => Promise<Service>): Promise<Service>[] {
  return listModules().filter(d => !d.legacy && d.test).map(def => safe((async (): Promise<Service> => {
    const base = { key: def.id, label: def.label, link: '/admin/modules' }
    const m = await readModule(def.id)
    if (!isModuleConfigured(def, m.config)) return { ...base, state: 'off', detail: 'Non configuré' }
    if (!m.enabled) return { ...base, state: 'off', detail: 'Éteint' }
    const t = await def.test!(m.config)
    return { ...base, state: t.ok ? 'ok' : 'ko', detail: t.detail }
  })(), def.id, def.label))
}

router.get('/health', async (_req, res) => {
  const safe = (p: Promise<Service>, key: string, label: string) =>
    p.catch((e): Service => ({ key, label, state: 'ko', detail: String(e?.message ?? e).slice(0, 120) }))
  const services = await Promise.all([
    safe(jellyfinService(), 'jellyfin', 'Jellyfin (bibliothèque)'),
    safe(iptvService(), 'iptv', 'IPTV'),
    safe(tmdbService(), 'tmdb', 'TMDB'),
    safe(linkedAppService('trakt', 'Trakt', 'trakt_app', 'trakt_accounts'), 'trakt', 'Trakt'),
    safe(linkedAppService('spotify', 'Spotify', 'spotify_app', 'spotify_accounts'), 'spotify', 'Spotify'),
    safe(plexService(), 'plex', 'Compte Plex (Découvrir)'),
    safe(llmService(), 'llm', 'IA du companion'),
    ...moduleServices(safe),
  ])

  const { rows: reco } = await db.execute(
    `SELECT u.id AS user_id, u.name, r.status, r.error, r.computed_at,
            (SELECT COUNT(*) FROM watch_history h WHERE h.user_id = u.id) AS lectures
     FROM users u LEFT JOIN reco_results r ON r.user_id = u.id ORDER BY u.name`)

  const { rows: devs } = await db.execute('SELECT id, last_seen FROM devices')
  const now = Date.now()
  const connected = devs.filter((d: any) => isConnected(String(d.id))).length
  const stale = devs.filter((d: any) => !isConnected(String(d.id)) && now - Number(d.last_seen ?? 0) > STALE_DEVICE_MS).length

  res.json({
    build: BUILD,
    now,
    services,
    reco: reco.map((r: any) => ({
      user_id: Number(r.user_id), name: r.name, status: r.status ?? null, error: r.error ?? null,
      computed_at: r.computed_at ? Number(r.computed_at) : null, lectures: Number(r.lectures ?? 0),
    })),
    devices: { total: devs.length, connected, stale },
  })
})

// Retire d'un coup les appareils inactifs (hors ligne et non vus depuis 30 jours).
router.delete('/devices/stale', async (_req, res) => {
  const { rows } = await db.execute('SELECT id, name, last_seen FROM devices')
  const now = Date.now()
  const stale = rows.filter((d: any) => !isConnected(String(d.id)) && now - Number(d.last_seen ?? 0) > STALE_DEVICE_MS)
  for (const d of stale) await db.execute({ sql: 'DELETE FROM devices WHERE id = ?', args: [(d as any).id] })
  res.json({ ok: true, removed: stale.map((d: any) => ({ id: d.id, name: d.name })) })
})

// ── Page Système : sauvegarde et maintenance ─────────────────────────────────

const SECRET_KEYS = new Set(['pass', 'password', 'client_secret', 'api_key', 'xtream_pass', 'pin_hash', 'auth_token', 'parked_token', 'access_token', 'refresh_token', 'nfc_token', 'stream_secret', 'token'])
// Retire les secrets d'une ligne (y compris dans une colonne JSON), en gardant la trace
// qu'il y en avait un : la sauvegarde sert à reconstruire la configuration, pas à
// transporter des mots de passe.
function scrub(v: any): any {
  if (Array.isArray(v)) return v.map(scrub)
  if (v && typeof v === 'object') {
    const out: Record<string, any> = {}
    for (const [k, val] of Object.entries(v)) {
      if (SECRET_KEYS.has(k)) { if (val) out[`has_${k}`] = true; continue }
      out[k] = scrub(val)
    }
    return out
  }
  if (typeof v === 'string' && /^[\[{]/.test(v)) { try { return scrub(JSON.parse(v)) } catch { return v } }
  return typeof v === 'bigint' ? Number(v) : v
}

const EXPORT_TABLES = ['module_config', 'module_profile_config', 'users', 'devices', 'device_config', 'credentials', 'iptv_category_prefs', 'app_settings', 'llm_providers', 'llm_settings', 'jellyfin_config', 'playlists', 'playlist_items', 'favorites']

// GET /export : configuration du Hub en JSON, sans aucun secret.
router.get('/export', async (_req, res) => {
  const tables: Record<string, any[]> = {}
  for (const t of EXPORT_TABLES) {
    try { tables[t] = (await db.execute(`SELECT * FROM ${t}`)).rows.map(scrub) } catch { tables[t] = [] }
  }
  const stamp = new Date().toISOString().slice(0, 10)
  res.setHeader('Content-Disposition', `attachment; filename="hub-mediacenter-${stamp}.json"`)
  res.json({ app: 'hub-mediacenter', exported_at: new Date().toISOString(), build: BUILD, note: 'Sans secrets : mots de passe, clés, jetons et PIN sont retirés.', tables })
})

// POST /maintenance/reco : relance le calcul « Pour toi » de tous les profils.
router.post('/maintenance/reco', async (_req, res) => {
  const { rows } = await db.execute('SELECT id FROM users')
  for (const r of rows) startCompute(Number((r as any).id))
  res.json({ ok: true, profiles: rows.length })
})

// POST /maintenance/artwork : vide le cache des affiches (elles sont redemandées à l'affichage).
router.post('/maintenance/artwork', async (_req, res) => {
  const { rows } = await db.execute('SELECT COUNT(*) AS n FROM artwork_cache')
  await db.execute('DELETE FROM artwork_cache')
  res.json({ ok: true, removed: Number((rows[0] as any)?.n ?? 0) })
})

export default router
