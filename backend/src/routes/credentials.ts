import { Router } from 'express'
import { z } from 'zod'
import { db } from '../db'
import { getVodList, getLiveList, invalidate } from '../iptvVodCache'
import { checkTraktClientId } from '../traktKeys'

const router = Router()

const CredentialSchema = z.object({
  name: z.string().min(1),
  type: z.enum(['xtream', 'spotify_app', 'trakt_app']),
  data: z.record(z.unknown()).default({})
}).transform(c => {
  // Trim les champs string du data — les credentials copiés-collés ont souvent des
  // espaces parasites qui cassent les URLs stream (vu en prod sur Elon IPTV).
  const trimKeys: Record<string, string[]> = {
    xtream: ['server', 'user', 'pass', 'ext'],
    spotify_app: ['client_id', 'client_secret', 'redirect_uri'],
    trakt_app: ['client_id', 'client_secret'],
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
  const id = String(data.client_id ?? ''), secret = String(data.client_secret ?? '')
  if (id.length < 20 || secret.length < 20) return 'Client ID et Client Secret requis (copiés depuis la page de ton app Trakt).'
  const check = await checkTraktClientId(id)
  if (check === 'invalid') return 'Trakt ne reconnaît pas ce Client ID. Vérifie-le sur app.trakt.tv/oauth/applications.'
  if (check === 'unreachable') return 'Trakt injoignable, réessaie dans un instant.'
  return null
}

router.get('/', async (_req, res) => {
  const { rows } = await db.execute('SELECT id, name, type, data, created_at, updated_at FROM credentials ORDER BY name')
  res.json(rows.map((r: any) => ({ ...r, data: JSON.parse(r.data as string) })))
})

router.post('/', async (req, res) => {
  const parsed = CredentialSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() })
  if (parsed.data.type === 'trakt_app') {
    const err = await traktAppError(parsed.data.data)
    if (err) return res.status(400).json({ error: err })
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
  res.json({ ok: true, id })
})

router.put('/:id', async (req, res) => {
  const parsed = CredentialSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() })
  if (parsed.data.type === 'trakt_app') {
    const err = await traktAppError(parsed.data.data)
    if (err) return res.status(400).json({ error: err })
  }
  await db.execute({
    sql: 'UPDATE credentials SET name = ?, type = ?, data = ?, updated_at = ? WHERE id = ?',
    args: [parsed.data.name, parsed.data.type, JSON.stringify(parsed.data.data), Date.now(), req.params.id]
  })
  const id = Number(req.params.id)
  invalidate(id)
  if (parsed.data.type === 'xtream') {
    getVodList(id).catch(() => {})
    getLiveList(id).catch(() => {})
  }
  res.json({ ok: true })
})

router.delete('/:id', async (req, res) => {
  const id = Number(req.params.id)
  await db.execute({ sql: 'UPDATE device_config SET xtream_credential_id = NULL WHERE xtream_credential_id = ?', args: [req.params.id] })
  await db.execute({ sql: 'DELETE FROM credentials WHERE id = ?', args: [req.params.id] })
  invalidate(id)
  res.json({ ok: true })
})

export default router
