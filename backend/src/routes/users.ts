import { Router } from 'express'
import { z } from 'zod'
import { db } from '../db'
import { hashPin, verifyPin, issueAdminToken, requireAdmin, revokeAdminToken, pinClientKey, pinRetryAfter, recordPinFailure, recordPinSuccess } from '../auth'

const router = Router()

// Parse tolérant (dashboard_prefs peut être vide/corrompu → null plutôt que crash)
function safeParse(s: string): unknown { try { return JSON.parse(s) } catch { return null } }

// Liste des profils (public — sert à l'écran « Qui regarde ? »).
// N'expose jamais le pin_hash, juste un booléen has_pin.
router.get('/', async (_req, res) => {
  const { rows } = await db.execute(
    "SELECT id, name, avatar_color, is_admin, (pin_hash IS NOT NULL) as has_pin, (nfc_token IS NOT NULL) as has_nfc, COALESCE(preferred_lang, 'FR') as preferred_lang, default_device_id, default_player, COALESCE(autoplay_next, 1) as autoplay_next, default_playlist_id, dashboard_prefs, created_at, (SELECT romm_username FROM romm_accounts WHERE romm_accounts.user_id = users.id) as romm_username FROM users ORDER BY is_admin DESC, name"
  )
  res.json(rows.map((r: any) => ({
    id: r.id,
    name: r.name,
    avatar_color: r.avatar_color,
    is_admin: !!r.is_admin,
    has_pin: !!r.has_pin,
    has_nfc: !!r.has_nfc,
    preferred_lang: r.preferred_lang,
    default_device_id: r.default_device_id ?? null,
    default_player: r.default_player ?? null,
    default_playlist_id: r.default_playlist_id ?? null,
    autoplay_next: !!r.autoplay_next,
    dashboard_prefs: r.dashboard_prefs ? safeParse(r.dashboard_prefs) : null,
    romm_username: r.romm_username ?? null,
    created_at: r.created_at,
  })))
})

// Vérifie un PIN admin → émet un token de session (la « barrière » de la section Admin).
const VerifyPinSchema = z.object({ pin: z.string().min(1).max(64) })

// Frein commun aux deux routes de PIN : refuse l'essai pendant un blocage (429 +
// Retry-After), compte l'échec sinon. Renvoie false quand la réponse est déjà partie.
function pinGate(req: any, res: any): string | null {
  const key = pinClientKey(req)
  const wait = pinRetryAfter(key)
  if (wait > 0) {
    res.set('Retry-After', String(wait))
    res.status(429).json({ error: `Trop d'essais. Réessaie dans ${wait >= 60 ? Math.ceil(wait / 60) + ' min' : wait + ' s'}.`, retry_after: wait })
    return null
  }
  return key
}

router.post('/verify-pin', async (req, res) => {
  const parsed = VerifyPinSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'pin requis' })
  const key = pinGate(req, res)
  if (!key) return

  const { rows } = await db.execute('SELECT id, name, pin_hash FROM users WHERE is_admin = 1')
  const match = rows.find((r: any) => verifyPin(parsed.data.pin, r.pin_hash as string))
  if (!match) { recordPinFailure(key); return res.status(401).json({ error: 'PIN incorrect' }) }
  recordPinSuccess(key)

  res.json({ ok: true, token: issueAdminToken(), admin: { id: (match as any).id, name: (match as any).name } })
})

// Valide le token admin courant (AdminGate l'appelle à l'entrée de la section :
// un token mort — ex. backend redéployé, tokens en mémoire — déclenche le 403
// admin_required que le frontend intercepte pour redemander le PIN).
router.get('/admin/ping', requireAdmin, (_req, res) => res.json({ ok: true }))

// Verrouille la section Admin : le token est révoqué côté serveur, pas seulement oublié du navigateur.
router.post('/admin/logout', (req, res) => {
  revokeAdminToken(req.header('X-Admin-Token') ?? undefined)
  res.json({ ok: true })
})

// Vérifie le PIN admin SANS émettre de token (déverrouillage parental d'une
// catégorie : on ne veut pas donner les droits admin au client pour autant).
router.post('/check-pin', async (req, res) => {
  const parsed = VerifyPinSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'pin requis' })
  const key = pinGate(req, res)
  if (!key) return
  const { rows } = await db.execute('SELECT pin_hash FROM users WHERE is_admin = 1')
  const ok = rows.some((r: any) => verifyPin(parsed.data.pin, r.pin_hash as string))
  if (!ok) { recordPinFailure(key); return res.status(401).json({ error: 'PIN incorrect' }) }
  recordPinSuccess(key)
  res.json({ ok: true })
})

// ── Réglages perso (self-service, pas besoin d'être admin) ───────────────────
// Un profil peut modifier SES propres préférences : layout du dashboard + autoplay.
const PrefsSchema = z.object({
  dashboard_prefs: z.any().optional(),
  autoplay_next: z.boolean().optional(),
  default_playlist_id: z.number().nullable().optional(), // playlist cible par défaut (null = aucune)
})
router.put('/:id/prefs', async (req, res) => {
  const id = parseInt(req.params.id, 10)
  const userId = (req as any).userId as number | null
  if (userId == null || userId !== id) return res.status(403).json({ error: 'forbidden' })
  const parsed = PrefsSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() })

  if (parsed.data.dashboard_prefs !== undefined) {
    await db.execute({
      sql: 'UPDATE users SET dashboard_prefs = ? WHERE id = ?',
      args: [JSON.stringify(parsed.data.dashboard_prefs), id],
    })
  }
  if (parsed.data.autoplay_next !== undefined) {
    await db.execute({
      sql: 'UPDATE users SET autoplay_next = ? WHERE id = ?',
      args: [parsed.data.autoplay_next ? 1 : 0, id],
    })
  }
  if (parsed.data.default_playlist_id !== undefined) {
    await db.execute({
      sql: 'UPDATE users SET default_playlist_id = ? WHERE id = ?',
      args: [parsed.data.default_playlist_id, id],
    })
  }
  res.json({ ok: true })
})

// PIN : 4 à 8 chiffres, rien d'autre.
const PinSchema = z.string().regex(/^\d{4,8}$/, 'Le PIN doit faire de 4 à 8 chiffres')
const zodMessage = (e: z.ZodError) => e.issues[0]?.message || 'Données invalides'

// Ce qu'un profil possède en propre. `purge` : supprimé avec le profil. `detach` :
// gardé mais détaché (journal de lecture des appareils).
const OWNED: { table: string; column: string; label: string; mode: 'purge' | 'detach' }[] = [
  { table: 'favorites', column: 'user_id', label: 'favoris', mode: 'purge' },
  { table: 'abs_progress', column: 'user_id', label: 'livres audio en cours', mode: 'purge' },
  { table: 'module_profile_config', column: 'user_id', label: 'clés de modules', mode: 'purge' },
  { table: 'playlists', column: 'owner_user_id', label: 'playlists', mode: 'purge' },
  { table: 'watched', column: 'user_id', label: 'titres marqués vus', mode: 'purge' },
  { table: 'watch_history', column: 'user_id', label: 'lectures dans l\'historique', mode: 'purge' },
  { table: 'playback_progress', column: 'user_id', label: 'reprises en cours', mode: 'purge' },
  { table: 'current_picks', column: 'user_id', label: 'sélections en cours', mode: 'purge' },
  { table: 'epg_reminders', column: 'user_id', label: 'rappels TV', mode: 'purge' },
  { table: 'reco_feedback', column: 'user_id', label: 'retours sur « Pour toi »', mode: 'purge' },
  { table: 'reco_results', column: 'user_id', label: 'calcul « Pour toi »', mode: 'purge' },
  { table: 'companion_inbox', column: 'user_id', label: 'messages du companion', mode: 'purge' },
  { table: 'trakt_accounts', column: 'user_id', label: 'liaison Trakt', mode: 'purge' },
  { table: 'spotify_accounts', column: 'user_id', label: 'liaison Spotify', mode: 'purge' },
  { table: 'romm_accounts', column: 'user_id', label: 'liaison RomM', mode: 'purge' },
  { table: 'playback_history', column: 'user_id', label: 'lignes du journal de lecture', mode: 'detach' },
]

async function ownedCounts(id: number): Promise<{ label: string; n: number; mode: 'purge' | 'detach' }[]> {
  const out: { label: string; n: number; mode: 'purge' | 'detach' }[] = []
  for (const o of OWNED) {
    try {
      const { rows } = await db.execute({ sql: `SELECT COUNT(*) as n FROM ${o.table} WHERE ${o.column} = ?`, args: [id] })
      const n = Number((rows[0] as any)?.n ?? 0)
      if (n > 0) out.push({ label: o.label, n, mode: o.mode })
    } catch {}
  }
  return out
}

// GET /:id/footprint : ce que la suppression du profil emporterait (pour la confirmation).
router.get('/:id/footprint', requireAdmin, async (req, res) => {
  res.json(await ownedCounts(parseInt(req.params.id, 10)))
})

// ── Mutations : réservées à l'admin (token requis) ───────────────────────────
const CreateSchema = z.object({
  name: z.string().min(1).max(40),
  avatar_color: z.string().optional(),
  is_admin: z.boolean().optional(),
  pin: PinSchema.optional(),
  nfc_token: z.string().optional(),
  preferred_lang: z.string().optional(),
})
router.post('/', requireAdmin, async (req, res) => {
  const parsed = CreateSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: zodMessage(parsed.error) })
  const { name, avatar_color, is_admin, pin, nfc_token, preferred_lang } = parsed.data
  if (is_admin && !pin) return res.status(400).json({ error: 'Un profil admin nécessite un PIN' })

  try {
    const { rows } = await db.execute({
      sql: 'INSERT INTO users (name, avatar_color, is_admin, pin_hash, nfc_token, preferred_lang, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id',
      args: [name, avatar_color ?? '#f59e0b', is_admin ? 1 : 0, is_admin && pin ? hashPin(pin) : null, nfc_token?.trim() || null, (preferred_lang ?? 'FR').toUpperCase(), Date.now()]
    })
    res.json({ ok: true, id: (rows[0] as any).id })
  } catch (e: any) {
    if (String(e.message).includes('UNIQUE')) return res.status(409).json({ error: 'Cette carte NFC est déjà associée à un profil' })
    throw e
  }
})

const UpdateSchema = z.object({
  name: z.string().min(1).max(40).optional(),
  avatar_color: z.string().optional(),
  is_admin: z.boolean().optional(),
  pin: PinSchema.optional(),       // si fourni, (re)définit le PIN
  nfc_token: z.string().nullable().optional(),    // undefined = inchangé · null/'' = retire · valeur = associe
  preferred_lang: z.string().optional(),
  default_device_id: z.string().nullable().optional(),  // null/'' = aucun défaut
  default_player: z.string().nullable().optional(),     // null/'' = suit le réglage du device
  autoplay_next: z.boolean().optional(),                // autoplay de l'épisode suivant
})
router.put('/:id', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10)
  const parsed = UpdateSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: zodMessage(parsed.error) })

  const { rows: existRows } = await db.execute({ sql: 'SELECT * FROM users WHERE id = ?', args: [id] })
  if (!existRows.length) return res.status(404).json({ error: 'profil introuvable' })
  const cur = existRows[0] as any

  const willBeAdmin = parsed.data.is_admin ?? !!cur.is_admin
  // Empêche de rétrograder le dernier admin
  if (cur.is_admin && parsed.data.is_admin === false) {
    // Il doit rester un administrateur AVEC un PIN, sinon plus personne n'entre dans l'admin.
    const { rows: adm } = await db.execute({ sql: 'SELECT COUNT(*) as n FROM users WHERE is_admin = 1 AND pin_hash IS NOT NULL AND id <> ?', args: [id] })
    if (Number((adm[0] as any).n) < 1) return res.status(400).json({ error: 'Impossible : il ne resterait aucun administrateur avec un PIN' })
  }
  const newPinHash = parsed.data.pin ? hashPin(parsed.data.pin)
    : (willBeAdmin ? cur.pin_hash : null) // un profil redevenu membre perd son PIN

  // nfc_token : undefined = inchangé ; null ou '' = retire ; valeur = (ré)associe
  const newNfc = parsed.data.nfc_token === undefined
    ? cur.nfc_token
    : (parsed.data.nfc_token?.trim() || null)

  // Défauts par profil : undefined = inchangé ; null ou '' = retire ; valeur = définit
  const newDefaultDevice = parsed.data.default_device_id === undefined
    ? cur.default_device_id
    : (parsed.data.default_device_id?.trim() || null)
  const newDefaultPlayer = parsed.data.default_player === undefined
    ? cur.default_player
    : (parsed.data.default_player?.trim() || null)

  const newAutoplay = parsed.data.autoplay_next === undefined
    ? (cur.autoplay_next ?? 1)
    : (parsed.data.autoplay_next ? 1 : 0)

  try {
    await db.execute({
      sql: 'UPDATE users SET name = ?, avatar_color = ?, is_admin = ?, pin_hash = ?, nfc_token = ?, preferred_lang = ?, default_device_id = ?, default_player = ?, autoplay_next = ? WHERE id = ?',
      args: [
        parsed.data.name ?? cur.name,
        parsed.data.avatar_color ?? cur.avatar_color,
        willBeAdmin ? 1 : 0,
        newPinHash,
        newNfc,
        (parsed.data.preferred_lang ?? cur.preferred_lang ?? 'FR').toUpperCase(),
        newDefaultDevice,
        newDefaultPlayer,
        newAutoplay,
        id,
      ]
    })
    res.json({ ok: true })
  } catch (e: any) {
    if (String(e.message).includes('UNIQUE')) return res.status(409).json({ error: 'Cette carte NFC est déjà associée à un profil' })
    throw e
  }
})

router.delete('/:id', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10)
  const { rows } = await db.execute({ sql: 'SELECT is_admin FROM users WHERE id = ?', args: [id] })
  if (!rows.length) return res.status(404).json({ error: 'profil introuvable' })
  if ((rows[0] as any).is_admin) {
    // Il doit rester un administrateur AVEC un PIN, sinon plus personne n'entre dans l'admin.
    const { rows: adm } = await db.execute({ sql: 'SELECT COUNT(*) as n FROM users WHERE is_admin = 1 AND pin_hash IS NOT NULL AND id <> ?', args: [id] })
    if (Number((adm[0] as any).n) < 1) return res.status(400).json({ error: 'Impossible : il ne resterait aucun administrateur avec un PIN' })
  }
  // Le profil part avec ce qu'il possède ; le journal de lecture des appareils est gardé, détaché.
  for (const o of OWNED) {
    const sql = o.mode === 'purge'
      ? `DELETE FROM ${o.table} WHERE ${o.column} = ?`
      : `UPDATE ${o.table} SET ${o.column} = NULL WHERE ${o.column} = ?`
    await db.execute({ sql, args: [id] }).catch(() => {})
  }
  await db.execute({ sql: 'DELETE FROM users WHERE id = ?', args: [id] })
  res.json({ ok: true })
})

export default router
