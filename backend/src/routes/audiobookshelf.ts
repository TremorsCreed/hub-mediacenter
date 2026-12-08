import { Router } from 'express'
import { createHmac, timingSafeEqual } from 'crypto'
import { Readable } from 'stream'
import { db } from '../db'
import { absUrl, absAnyConfig, absConfigFor, absFetch, absJson, AbsError, type AbsConfig } from '../modules/audiobookshelf'
import { getStreamSecret } from '../modules/registry'
import { sendPlayCommand, isConnected } from '../ws'
import { ensureAwake } from '../wake'
import type { WsPlayCommand } from '../types'

const router = Router()

export async function initAudiobookshelf(): Promise<void> {
  // Progression par profil du Hub. Elle vit ici pour que chaque profil ait sa reprise,
  // même si le serveur Audiobookshelf n'est relié qu'avec un seul compte.
  await db.execute(`CREATE TABLE IF NOT EXISTS abs_progress (
    user_id INTEGER NOT NULL,
    item_id TEXT NOT NULL,
    current_s DOUBLE PRECISION NOT NULL DEFAULT 0,
    duration_s DOUBLE PRECISION NOT NULL DEFAULT 0,
    finished INTEGER NOT NULL DEFAULT 0,
    title TEXT,
    author TEXT,
    updated_at BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, item_id)
  )`)
}

const uid = (req: any): number | null => (req.userId as number | null) ?? null

// Toute route de navigation passe par là. Deux refus distincts, lisibles par l'écran :
// module non configuré, ou profil sans clé à lui.
type Cfg = AbsConfig
async function cfgOr409(req: any, res: any): Promise<Cfg | null> {
  if (!(await absUrl())) { res.status(409).json({ error: 'Le module Livres audio n\'est pas configuré.', code: 'not_configured' }); return null }
  const cfg = await absConfigFor(uid(req))
  if (!cfg) res.status(409).json({ error: 'Ce profil n\'est pas relié à Audiobookshelf. Un administrateur peut ajouter sa clé dans Admin > Profils.', code: 'not_linked' })
  return cfg
}
function fail(res: any, e: any) {
  const status = e instanceof AbsError ? (e.status === 401 || e.status === 403 ? 502 : e.status) : 500
  res.status(status >= 400 && status < 600 ? status : 500).json({ error: String(e?.message ?? e).slice(0, 200) })
}

// ── Adresses de flux signées ────────────────────────────────────────────────
// La balise audio du navigateur et VLC ne savent pas envoyer nos en-têtes : l'adresse
// porte donc une signature à durée limitée, valable pour un seul livre.
const LINK_TTL_MS = 24 * 60 * 60 * 1000
async function sign(itemId: string, userId: number, exp: number): Promise<string> {
  return createHmac('sha256', await getStreamSecret()).update(`${itemId}:${userId}:${exp}`).digest('hex').slice(0, 40)
}
// La signature porte le profil : le flux est lu avec SA clé, donc avec ses droits.
async function signedQuery(itemId: string, userId: number): Promise<string> {
  const exp = Date.now() + LINK_TTL_MS
  return `u=${userId}&exp=${exp}&sig=${await sign(itemId, userId, exp)}`
}
async function checkSig(itemId: string, q: any): Promise<number | null> {
  const exp = Number(q?.exp)
  const userId = Number(q?.u)
  const sig = String(q?.sig ?? '')
  if (!Number.isFinite(exp) || exp < Date.now() || !Number.isInteger(userId) || sig.length !== 40) return null
  const good = await sign(itemId, userId, exp)
  return timingSafeEqual(Buffer.from(sig), Buffer.from(good)) ? userId : null
}

// ── Lecture d'un livre côté Audiobookshelf (avec petit cache) ───────────────
interface Track { index: number; start_s: number; duration_s: number; title: string; contentUrl: string; mime: string; ext: string }
interface Book {
  id: string; title: string; author: string; narrator: string; description: string; year: string | null
  series: string | null; duration_s: number; tracks: Track[]; chapters: { start_s: number; end_s: number; title: string }[]
}
const bookCache = new Map<string, { at: number; book: Book }>()
const BOOK_TTL_MS = 10 * 60 * 1000

function names(v: any): string {
  if (Array.isArray(v)) return v.map(x => (typeof x === 'string' ? x : x?.name)).filter(Boolean).join(', ')
  return typeof v === 'string' ? v : ''
}

function summarize(li: any) {
  const md = li?.media?.metadata ?? {}
  return {
    id: String(li.id),
    title: String(md.title ?? li.title ?? 'Sans titre'),
    author: String(md.authorName ?? names(md.authors) ?? ''),
    series: (md.seriesName ?? names(md.series)) || null,
    duration_s: Number(li?.media?.duration ?? 0),
  }
}

async function loadBook(cfg: AbsConfig, id: string): Promise<Book> {
  const ck = `${cfg.api_key}:${id}`
  const hit = bookCache.get(ck)
  if (hit && Date.now() - hit.at < BOOK_TTL_MS) return hit.book
  const li = await absJson<any>(cfg, `/api/items/${encodeURIComponent(id)}?expanded=1`)
  const md = li?.media?.metadata ?? {}
  const rawTracks: any[] = li?.media?.tracks ?? []
  const tracks: Track[] = rawTracks.map((t, i) => ({
    index: i,
    start_s: Number(t.startOffset ?? 0),
    duration_s: Number(t.duration ?? 0),
    title: String(t.title ?? `Piste ${i + 1}`),
    contentUrl: String(t.contentUrl ?? ''),
    mime: String(t.mimeType ?? 'audio/mpeg'),
    ext: String(t.metadata?.ext ?? '').replace(/^\./, '').toLowerCase() || 'mp3',
  })).filter(t => t.contentUrl)
  const book: Book = {
    ...summarize(li),
    narrator: String(md.narratorName ?? names(md.narrators) ?? ''),
    description: String(md.description ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
    // Audiobookshelf range parfois une date complète dans l'année de parution.
    year: md.publishedYear ? (String(md.publishedYear).match(/\d{4}/)?.[0] ?? null) : null,
    duration_s: Number(li?.media?.duration ?? tracks.reduce((s, t) => s + t.duration_s, 0)),
    tracks,
    chapters: (li?.media?.chapters ?? []).map((c: any) => ({ start_s: Number(c.start ?? 0), end_s: Number(c.end ?? 0), title: String(c.title ?? '') })),
  }
  bookCache.set(ck, { at: Date.now(), book })
  return book
}

// ── Progression ─────────────────────────────────────────────────────────────
// Chaque profil relié parle à Audiobookshelf avec sa clé : sa progression y est poussée
// et rapatriée. La table abs_progress en garde une copie pour les listes du Hub.
async function upsertProgress(userId: number, itemId: string, p: { current_s: number; duration_s: number; finished: boolean; title?: string; author?: string; at?: number }) {
  await db.execute({
    sql: `INSERT INTO abs_progress (user_id, item_id, current_s, duration_s, finished, title, author, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (user_id, item_id) DO UPDATE SET current_s = excluded.current_s, duration_s = excluded.duration_s,
            finished = excluded.finished, title = COALESCE(excluded.title, abs_progress.title),
            author = COALESCE(excluded.author, abs_progress.author), updated_at = excluded.updated_at`,
    args: [userId, itemId, p.current_s, p.duration_s, p.finished ? 1 : 0, p.title ?? null, p.author ?? null, p.at ?? Date.now()],
  })
}

// Rapatrie ce qui a été écouté ailleurs (app officielle) pour le profil relié au compte.
async function pullFromAbs(cfg: Cfg, userId: number): Promise<void> {
  const me = await absJson<any>(cfg, '/api/me')
  const { rows } = await db.execute({ sql: 'SELECT item_id, updated_at FROM abs_progress WHERE user_id = ?', args: [userId] })
  const known = new Map(rows.map((r: any) => [String(r.item_id), Number(r.updated_at)]))
  for (const mp of (me.mediaProgress ?? []) as any[]) {
    if (!mp.libraryItemId || mp.episodeId) continue
    const at = Number(mp.lastUpdate ?? 0)
    if (at <= (known.get(String(mp.libraryItemId)) ?? 0)) continue
    await upsertProgress(userId, String(mp.libraryItemId), { current_s: Number(mp.currentTime ?? 0), duration_s: Number(mp.duration ?? 0), finished: !!mp.isFinished, at })
  }
}

async function progressMap(userId: number | null): Promise<Record<string, { current_s: number; duration_s: number; finished: boolean; updated_at: number }>> {
  if (userId == null) return {}
  const { rows } = await db.execute({ sql: 'SELECT item_id, current_s, duration_s, finished, updated_at FROM abs_progress WHERE user_id = ?', args: [userId] })
  const out: Record<string, any> = {}
  for (const r of rows as any[]) out[String(r.item_id)] = { current_s: Number(r.current_s), duration_s: Number(r.duration_s), finished: Number(r.finished) === 1, updated_at: Number(r.updated_at) }
  return out
}

// ── Routes de navigation ────────────────────────────────────────────────────

router.get('/libraries', async (req, res) => {
  const cfg = await cfgOr409(req, res); if (!cfg) return
  try {
    const r = await absJson<any>(cfg, '/api/libraries')
    res.json((r.libraries ?? []).filter((l: any) => l.mediaType === 'book').map((l: any) => ({ id: String(l.id), name: String(l.name) })))
  } catch (e) { fail(res, e) }
})

// GET /items?library=&q=&page= : livres d'une bibliothèque, ou résultat d'une recherche.
router.get('/items', async (req, res) => {
  const cfg = await cfgOr409(req, res); if (!cfg) return
  const library = String(req.query.library ?? '')
  if (!library) return res.status(400).json({ error: 'Bibliothèque manquante.' })
  const q = String(req.query.q ?? '').trim()
  const page = Math.max(0, parseInt(String(req.query.page ?? '0'), 10) || 0)
  const limit = 60
  try {
    await pullFromAbs(cfg, uid(req) ?? -1).catch(() => {})
    const progress = await progressMap(uid(req))
    let items: any[]; let total: number
    if (q) {
      const r = await absJson<any>(cfg, `/api/libraries/${encodeURIComponent(library)}/search?q=${encodeURIComponent(q)}&limit=40`)
      items = (r.book ?? []).map((b: any) => b.libraryItem).filter(Boolean)
      total = items.length
    } else {
      const r = await absJson<any>(cfg, `/api/libraries/${encodeURIComponent(library)}/items?limit=${limit}&page=${page}&sort=media.metadata.title&minified=1`)
      items = r.results ?? []
      total = Number(r.total ?? items.length)
    }
    res.json({ total, page, limit, items: items.map(li => { const s = summarize(li); return { ...s, progress: progress[s.id] ?? null } }) })
  } catch (e) { fail(res, e) }
})

// GET /continue : livres commencés et non finis du profil, le plus récent d'abord.
router.get('/continue', async (req, res) => {
  const cfg = await cfgOr409(req, res); if (!cfg) return
  const userId = uid(req)
  if (userId == null) return res.json([])
  try {
    await pullFromAbs(cfg, userId).catch(() => {})
    const { rows } = await db.execute({
      sql: `SELECT item_id, current_s, duration_s, title, author, updated_at FROM abs_progress
            WHERE user_id = ? AND finished = 0 AND current_s > 30 ORDER BY updated_at DESC LIMIT 12`,
      args: [userId],
    })
    const out = []
    for (const r of rows as any[]) {
      let title = r.title as string | null; let author = r.author as string | null
      if (!title) { try { const b = await loadBook(cfg, String(r.item_id)); title = b.title; author = b.author } catch { continue } }
      out.push({ id: String(r.item_id), title, author: author ?? '', duration_s: Number(r.duration_s), series: null, progress: { current_s: Number(r.current_s), duration_s: Number(r.duration_s), finished: false, updated_at: Number(r.updated_at) } })
    }
    res.json(out)
  } catch (e) { fail(res, e) }
})

// GET /items/:id : fiche complète, pistes avec adresses signées, progression du profil.
router.get('/items/:id', async (req, res) => {
  const cfg = await cfgOr409(req, res); if (!cfg) return
  try {
    const book = await loadBook(cfg, req.params.id)
    const qs = await signedQuery(book.id, uid(req)!)
    const progress = (await progressMap(uid(req)))[book.id] ?? null
    res.json({
      ...book,
      tracks: book.tracks.map(t => ({ index: t.index, start_s: t.start_s, duration_s: t.duration_s, title: t.title, url: `/api/audiobookshelf/stream/${encodeURIComponent(book.id)}/${t.index}?${qs}` })),
      progress,
    })
  } catch (e) { fail(res, e) }
})

// GET /cover/:id : couverture relayée (le navigateur n'a pas le jeton).
router.get('/cover/:id', async (req, res) => {
  const cfg = await absAnyConfig()
  if (!cfg) return res.status(404).end()
  try {
    const r = await absFetch(cfg, `/api/items/${encodeURIComponent(req.params.id)}/cover?width=400&format=jpeg`)
    if (!r.ok || !r.body) return res.status(404).end()
    res.setHeader('Content-Type', r.headers.get('content-type') ?? 'image/jpeg')
    res.setHeader('Cache-Control', 'public, max-age=86400')
    Readable.fromWeb(r.body as any).pipe(res)
  } catch { res.status(404).end() }
})

// GET /stream/:id/:index : piste audio relayée, avec avance rapide (en-tête Range).
router.get('/stream/:id/:index', async (req, res) => {
  const owner = await checkSig(req.params.id, req.query)
  if (owner == null) return res.status(403).json({ error: 'Lien expiré.' })
  const cfg = await absConfigFor(owner)
  if (!cfg) return res.status(409).end()
  try {
    const book = await loadBook(cfg, req.params.id)
    const track = book.tracks[parseInt(req.params.index, 10)]
    if (!track) return res.status(404).end()
    const headers: Record<string, string> = {}
    if (req.headers.range) headers.Range = String(req.headers.range)
    const r = await absFetch(cfg, track.contentUrl, { headers, timeoutMs: 12 * 60 * 60 * 1000 })
    if (!r.ok || !r.body) return res.status(r.status === 416 ? 416 : 502).end()
    res.status(r.status)
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
      const v = r.headers.get(h); if (v) res.setHeader(h, v)
    }
    if (!r.headers.get('accept-ranges')) res.setHeader('Accept-Ranges', 'bytes')
    const body = Readable.fromWeb(r.body as any)
    res.on('close', () => body.destroy())
    body.on('error', () => res.destroy())
    body.pipe(res)
  } catch (e) { if (!res.headersSent) fail(res, e); else res.destroy() }
})

// Adresse du Hub vue depuis un appareil du réseau. Derrière le frontend, l'en-tête
// Host arrive sans port : on remet alors celui du backend.
function hubBase(req: any): string {
  let host = (process.env.PUBLIC_URL || req.headers.host || 'localhost') as string
  if (!host.includes(':')) host = `${host}:${process.env.PORT || '8020'}`
  return `${req.protocol}://${host}`
}

// GET /playlist/:id.m3u?from= : liste de lecture d'un livre en plusieurs fichiers, pour la TV.
router.get('/playlist/:id.m3u', async (req, res) => {
  const owner = await checkSig(req.params.id, req.query)
  if (owner == null) return res.status(403).end()
  const cfg = await absConfigFor(owner)
  if (!cfg) return res.status(409).end()
  try {
    const book = await loadBook(cfg, req.params.id)
    const from = Math.max(0, parseInt(String(req.query.from ?? '0'), 10) || 0)
    const qs = `u=${owner}&exp=${encodeURIComponent(String(req.query.exp))}&sig=${encodeURIComponent(String(req.query.sig))}`
    const lines = ['#EXTM3U']
    for (const t of book.tracks.slice(from)) {
      // Titre affiché par le lecteur : le chapitre s'il existe, sinon « Livre, partie N ».
      const chap = book.chapters.find(c => Math.abs(c.start_s - t.start_s) < 2)?.title
      lines.push(`#EXTINF:${Math.round(t.duration_s)},${book.title} - ${chap || `partie ${t.index + 1}`}`)
      lines.push(`${hubBase(req)}/api/audiobookshelf/stream/${encodeURIComponent(book.id)}/${t.index}?${qs}`)
    }
    res.setHeader('Content-Type', 'audio/x-mpegurl')
    res.send(lines.join('\n') + '\n')
  } catch (e) { fail(res, e) }
})

// ── Progression du profil ───────────────────────────────────────────────────

// PUT /progress/:id { current_s, duration_s, finished? } : enregistre, et pousse vers
// Audiobookshelf quand le profil est celui du compte relié.
router.put('/progress/:id', async (req, res) => {
  const cfg = await cfgOr409(req, res); if (!cfg) return
  const userId = uid(req)
  if (userId == null) return res.status(400).json({ error: 'Profil manquant.' })
  const current = Number(req.body?.current_s)
  const duration = Number(req.body?.duration_s)
  if (!Number.isFinite(current) || current < 0 || !Number.isFinite(duration) || duration <= 0) return res.status(400).json({ error: 'Position invalide.' })
  const finished = req.body?.finished === true || current >= duration - 20
  try {
    const cached = bookCache.get(`${cfg.api_key}:${req.params.id}`)?.book
    await upsertProgress(userId, req.params.id, { current_s: Math.min(current, duration), duration_s: duration, finished, title: cached?.title, author: cached?.author })
    let synced = false
    {
      try {
        const r = await absFetch(cfg, `/api/me/progress/${encodeURIComponent(req.params.id)}`, {
          method: 'PATCH',
          body: { currentTime: current, duration, progress: Math.min(1, current / duration), isFinished: finished },
        })
        synced = r.ok
      } catch { /* la progression reste dans le Hub */ }
    }
    res.json({ ok: true, finished, synced })
  } catch (e) { fail(res, e) }
})

// ── Lancement sur un appareil ───────────────────────────────────────────────

// POST /items/:id/play { device_id, from_start? } : envoie le livre à l'agent de l'appareil,
// qui l'ouvre dans son lecteur de flux à la position du profil.
router.post('/items/:id/play', async (req, res) => {
  const cfg = await cfgOr409(req, res); if (!cfg) return
  const deviceId = String(req.body?.device_id ?? '')
  if (!deviceId) return res.status(400).json({ error: 'Choisis d\'abord un appareil.' })
  try {
    const book = await loadBook(cfg, req.params.id)
    if (!book.tracks.length) return res.status(404).json({ error: 'Ce livre n\'a aucune piste audio.' })
    const p = req.body?.from_start === true ? null : (await progressMap(uid(req)))[book.id]
    const pos = p && !p.finished ? p.current_s : 0
    // Piste qui contient la position, puis décalage à l'intérieur de cette piste.
    let idx = 0
    for (const t of book.tracks) if (pos >= t.start_s) idx = t.index
    const within = Math.max(0, pos - book.tracks[idx].start_s)
    const qs = await signedQuery(book.id, uid(req)!)
    const base = hubBase(req)
    const single = book.tracks.length === 1
    const stream_url = single
      ? `${base}/api/audiobookshelf/stream/${encodeURIComponent(book.id)}/0?${qs}`
      : `${base}/api/audiobookshelf/playlist/${encodeURIComponent(book.id)}.m3u?${qs}&from=${idx}`

    await ensureAwake(deviceId)
    if (!isConnected(deviceId)) return res.status(503).json({ error: 'Cet appareil ne répond pas.' })
    // L'agent actuel ouvre un flux par sa voie « iptv » (lecteur externe + reprise).
    const cmd: WsPlayCommand = {
      type: 'play', catalog_id: `abs:${book.id}`, app: 'iptv', title: book.title,
      stream_url, iptv_type: 'vod', iptv_container: single ? book.tracks[0].ext : 'm3u',
      player: 'vlc', resume_ms: Math.round(within * 1000), requester: 'manual',
    }
    if (!sendPlayCommand(deviceId, cmd)) return res.status(503).json({ error: 'Cet appareil ne répond pas.' })
    await db.execute({
      sql: `INSERT INTO playback_history (device_id, catalog_id, app, title, started_at, requester, user_id) VALUES (?, ?, 'audiobookshelf', ?, ?, 'manual', ?)`,
      args: [deviceId, `abs:${book.id}`, book.title, Date.now(), uid(req)],
    }).catch(() => {})
    res.json({ ok: true, title: book.title, device_id: deviceId, resumed_at_s: pos, tracks: book.tracks.length })
  } catch (e) { fail(res, e) }
})

export default router
