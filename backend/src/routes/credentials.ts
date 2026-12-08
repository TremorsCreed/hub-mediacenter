import { Router } from 'express'
import { z } from 'zod'
import { db } from '../db'
import { getVodList, getLiveList, invalidate } from '../iptvVodCache'
import { checkTraktClientId } from '../traktKeys'
import { checkTmdbKey, invalidateTmdbKey, maskTmdbKey, tmdbKeyInfo } from '../tmdbKey'

const router = Router()

const CredentialSchema = z.object({
  name: z.string().min(1),
  type: z.enum(['xtream', 'spotify_app', 'trakt_app', 'tmdb']),
  data: z.record(z.unknown()).default({})
}).transform(c => {
  // Trim les champs string du data — les credentials copiés-collés ont souvent des
  // espaces parasites qui cassent les URLs stream (vu en prod sur Elon IPTV).
  const trimKeys: Record<string, string[]> = {
    xtream: ['server', 'user', 'pass', 'ext'],
    spotify_app: ['client_id', 'client_secret', 'redirect_uri'],
    trakt_app: ['client_id', 'client_secret'],
    tmdb: ['api_key'],
  }
  const keys = trimKeys[c.type]
  if (keys && c.data) {
    const trimmed: Record<string, unknown> = { ...c.data }
    for (const k of keys) {
      if (typeof trimmed[k] === 'string') trimmed[k] = (trimmed[k] as string).trim()
    }
    c.data = trimmed
  }
  return c
})

// App Trakt du Hub : Client ID vérifié auprès de Trakt avant d'être gardé.
async function traktAppError(data: Record<string, unknown>): Promise<string | null> {
  const id = String(data.client_id ?? '')
  if (id.length < 20) return 'Client ID requis (copié depuis la page de ton app Trakt). Le Client Secret est facultatif.'
  const check = await checkTraktClientId(id)
  if (check === 'invalid') return 'Trakt ne reconnaît pas ce Client ID. Vérifie-le sur app.trakt.tv/oauth/applications.'
  if (check === 'unreachable') return 'Trakt injoignable, réessaie dans un instant.'
  return null
}

// Clé TMDB : vérifiée auprès de TMDB avant d'être gardée. `current` est la clé déjà
// en base lors d'une modification : un champ laissé vide la conserve (l'interface ne
// la reçoit jamais, elle ne peut donc pas la renvoyer).
async function tmdbData(data: Record<string, unknown>, current = ''): Promise<{ data: { api_key: string } } | { error: string }> {
  const typed = typeof data.api_key === 'string' ? data.api_key.trim() : ''
  const key = typed || current
  if (!key) return { error: 'Clé TMDB requise (clé API v3 ou jeton v4, depuis themoviedb.org/settings/api).' }
  if (typed) {
    const check = await checkTmdbKey(typed)
    if (check === 'invalid') return { error: 'TMDB refuse cette clé. Vérifie-la sur themoviedb.org/settings/api.' }
    if (check === 'unreachable') return { error: 'TMDB injoignable, réessaie dans un instant.' }
  }
  return { data: { api_key: key } }
}

async function storedTmdbKey(id?: string | number): Promise<string> {
  const { rows } = id == null
    ? await db.execute("SELECT data FROM credentials WHERE type = 'tmdb' ORDER BY id LIMIT 1")
    : await db.execute({ sql: "SELECT data FROM credentials WHERE type = 'tmdb' AND id = ?", args: [id] })
  if (!rows.length) return ''
  try { return String(JSON.parse((rows[0] as any).data as string).api_key ?? '').trim() } catch { return '' }
}

// Une nouvelle clé change la donne pour tout ce qui a échoué avec l'ancienne : les
// affiches introuvables sont réessayées, un calcul « Pour toi » en erreur repart.
async function tmdbKeyChanged(): Promise<void> {
  invalidateTmdbKey()
  await db.execute('DELETE FROM artwork_cache WHERE found = 0').catch(() => {})
  await db.execute("UPDATE reco_results SET started_at = 0 WHERE status = 'error'").catch(() => {})
}

// Champs secrets par type : jamais renvoyés à l'interface (remplacés par has_<champ>),
// et conservés tels quels quand une modification les laisse vides.
const SECRET_FIELDS: Record<string, string[]> = {
  xtream: ['pass'],
  spotify_app: ['client_secret'],
  trakt_app: ['client_secret'],
}
const ALL_SECRETS = ['pass', 'client_secret']

function maskSecrets(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...data }
  for (const k of ALL_SECRETS) {
    if (k in out) { out[`has_${k}`] = !!out[k]; delete out[k] }
  }
  return out
}

// Reprend en base les secrets laissés vides par le formulaire.
async function keepStoredSecrets(id: string, type: string, data: Record<string, unknown>): Promise<void> {
  const fields = SECRET_FIELDS[type]
  if (!fields) return
  const { rows } = await db.execute({ sql: 'SELECT data FROM credentials WHERE id = ?', args: [id] })
  let stored: Record<string, unknown> = {}
  try { stored = JSON.parse((rows[0] as any)?.data as string) || {} } catch {}
  for (const k of fields) {
    if (!data[k] && stored[k]) data[k] = stored[k]
    delete data[`has_${k}`]
  }
}

router.get('/', async (_req, res) => {
  const { rows } = await db.execute('SELECT id, name, type, data, created_at, updated_at FROM credentials ORDER BY name')
  res.json(rows.map((r: any) => {
    const data = JSON.parse(r.data as string)
    // La clé TMDB ne repart jamais vers l'interface : seulement son type et sa fin.
    // Une source IPTV désactivée est présentée comme une source xtream avec enabled = false.
    const disabled = r.type === 'xtream_disabled'
    return { ...r, type: disabled ? 'xtream' : r.type, enabled: !disabled, data: r.type === 'tmdb' ? maskTmdbKey(String(data.api_key ?? '')) : maskSecrets(data) }
  }))
})

// État de la clé TMDB réellement utilisée par le Hub (credential, sinon environnement).
router.get('/tmdb/status', async (_req, res) => {
  const info = await tmdbKeyInfo()
  res.json({ source: info.source, ...maskTmdbKey(info.key) })
})

// Teste une clé TMDB : celle du corps si elle est fournie (avant enregistrement),
// sinon celle que le Hub utilise déjà.
router.post('/tmdb/test', async (req, res) => {
  const typed = typeof req.body?.api_key === 'string' ? req.body.api_key.trim() : ''
  const info = typed ? { key: typed, source: 'typed' as const } : await tmdbKeyInfo()
  if (!info.key) return res.json({ ok: false, status: 'missing', source: info.source, message: 'Aucune clé TMDB : saisis-en une ici.' })
  const status = await checkTmdbKey(info.key)
  const message = status === 'ok' ? 'Clé valide : TMDB répond.'
    : status === 'invalid' ? 'TMDB refuse cette clé.'
    : 'TMDB injoignable, réessaie dans un instant.'
  res.json({ ok: status === 'ok', status, source: info.source, ...maskTmdbKey(info.key), message })
})

router.post('/', async (req, res) => {
  const parsed = CredentialSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() })
  if (parsed.data.type === 'trakt_app') {
    const err = await traktAppError(parsed.data.data)
    if (err) return res.status(400).json({ error: err })
  }
  if (parsed.data.type === 'tmdb') {
    // Une seule clé TMDB pour le Hub.
    const { rows } = await db.execute("SELECT id FROM credentials WHERE type = 'tmdb' LIMIT 1")
    if (rows.length) return res.status(400).json({ error: 'Une clé TMDB est déjà enregistrée : modifie-la plutôt que d\'en créer une autre.' })
    const r = await tmdbData(parsed.data.data)
    if ('error' in r) return res.status(400).json({ error: r.error })
    parsed.data.data = r.data
  }
  const now = Date.now()
  const r = await db.execute({
    sql: 'INSERT INTO credentials (name, type, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
    args: [parsed.data.name, parsed.data.type, JSON.stringify(parsed.data.data), now, now]
  })
  const id = Number((r.rows[0] as any).id)
  // Préchauffe le cache pour le nouveau credential en arrière-plan
  if (parsed.data.type === 'xtream') {
    getVodList(id).catch(() => {})
    getLiveList(id).catch(() => {})
  }
  if (parsed.data.type === 'tmdb') await tmdbKeyChanged()
  res.json({ ok: true, id })
})

router.put('/:id', async (req, res) => {
  const parsed = CredentialSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() })
  if (parsed.data.type === 'trakt_app') {
    const err = await traktAppError(parsed.data.data)
    if (err) return res.status(400).json({ error: err })
  }
  if (parsed.data.type === 'tmdb') {
    const r = await tmdbData(parsed.data.data, await storedTmdbKey(req.params.id))
    if ('error' in r) return res.status(400).json({ error: r.error })
    parsed.data.data = r.data
  }
  await keepStoredSecrets(req.params.id, parsed.data.type, parsed.data.data)
  // Une source IPTV désactivée (type xtream_disabled) le reste quand on la modifie.
  const { rows: curRows } = await db.execute({ sql: 'SELECT type FROM credentials WHERE id = ?', args: [req.params.id] })
  const disabled = (curRows[0] as any)?.type === 'xtream_disabled' && parsed.data.type === 'xtream'
  await db.execute({
    sql: 'UPDATE credentials SET name = ?, type = ?, data = ?, updated_at = ? WHERE id = ?',
    args: [parsed.data.name, disabled ? 'xtream_disabled' : parsed.data.type, JSON.stringify(parsed.data.data), Date.now(), req.params.id]
  })
  const id = Number(req.params.id)
  invalidate(id)
  if (parsed.data.type === 'xtream' && !disabled) {
    getVodList(id).catch(() => {})
    getLiveList(id).catch(() => {})
  }
  if (parsed.data.type === 'tmdb') await tmdbKeyChanged()
  res.json({ ok: true })
})

// Active ou désactive une source IPTV sans la supprimer. Désactivée, elle porte le type
// xtream_disabled : toutes les lectures du Hub filtrent sur type = 'xtream', donc elle
// sort du catalogue, de la lecture et de la config poussée aux appareils.
router.put('/:id/enabled', async (req, res) => {
  const parsed = z.object({ enabled: z.boolean() }).safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'enabled requis' })
  const id = Number(req.params.id)
  const { rows } = await db.execute({ sql: 'SELECT type FROM credentials WHERE id = ?', args: [id] })
  const type = (rows[0] as any)?.type
  if (type !== 'xtream' && type !== 'xtream_disabled') return res.status(400).json({ error: 'Seules les sources IPTV peuvent être désactivées.' })
  await db.execute({
    sql: 'UPDATE credentials SET type = ?, updated_at = ? WHERE id = ?',
    args: [parsed.data.enabled ? 'xtream' : 'xtream_disabled', Date.now(), id],
  })
  invalidate(id)
  if (parsed.data.enabled) { getVodList(id).catch(() => {}); getLiveList(id).catch(() => {}) }
  res.json({ ok: true, enabled: parsed.data.enabled })
})

router.delete('/:id', async (req, res) => {
  const id = Number(req.params.id)
  await db.execute({ sql: 'UPDATE device_config SET xtream_credential_id = NULL WHERE xtream_credential_id = ?', args: [req.params.id] })
  await db.execute({ sql: 'DELETE FROM credentials WHERE id = ?', args: [req.params.id] })
  invalidate(id)
  invalidateTmdbKey()
  res.json({ ok: true })
})

export default router
