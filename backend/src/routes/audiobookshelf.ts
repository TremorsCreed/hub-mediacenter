import { haConfig, haEchoPlayers, haSay, HaError } from '../modules/homeassistant'
import { Router } from 'express'
import { createHmac, timingSafeEqual } from 'crypto'
import { Readable } from 'stream'
import { db } from '../db'
import { absUrl, absAnyConfig, absConfigFor, absFetch, absJson, AbsError, type AbsConfig } from '../modules/audiobookshelf'
import { getStreamSecret } from '../modules/registry'
import { sendPlayCommand, isConnected, addMediaListener, type MediaState } from '../ws'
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

// Numéro du tome dans sa série, quand Audiobookshelf le donne.
function seqOf(li: any): string | null {
  const md = li?.media?.metadata ?? {}
  const v = li?.sequence ?? md.series?.sequence ?? (Array.isArray(md.series) ? md.series[0]?.sequence : null)
  if (v != null && String(v).trim()) return String(v).trim()
  const m = /#\s*([\d.]+)\s*$/.exec(String(md.seriesName ?? ''))
  return m ? m[1] : null
}

function summarize(li: any) {
  const md = li?.media?.metadata ?? {}
  return {
    id: String(li.id),
    title: String(md.title ?? li.title ?? 'Sans titre'),
    author: String(md.authorName ?? names(md.authors) ?? ''),
    series: (md.seriesName ?? names(md.series)) || null,
    duration_s: Number(li?.media?.duration ?? 0),
    sequence: seqOf(li),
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

// Nom d'un fichier tel que le lecteur de l'appareil l'affiche. Le « 12/49 » sert aussi au
// Hub à savoir quel fichier joue quand l'appareil remonte sa position.
function trackLabel(book: Book, index: number): string {
  const t = book.tracks[index]
  const chap = book.chapters.find(c => Math.abs(c.start_s - t.start_s) < 2)?.title
  return `${book.title} · ${index + 1}/${book.tracks.length}${chap ? ` · ${chap}` : ''}`
}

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
    const at = Math.max(0, Math.floor(Number(req.query.at ?? 0)) || 0)
    const lines = ['#EXTM3U']
    for (const t of book.tracks.slice(from)) {
      lines.push(`#EXTINF:${Math.round(t.duration_s)},${trackLabel(book, t.index)}`)
      // Reprise à la seconde dans le premier fichier (option comprise par VLC, PC et Android).
      if (t.index === from && at > 0) lines.push(`#EXTVLCOPT:start-time=${at}`)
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
// POST /items/:id/echo { entity_id } : fait dire à un Echo « demande à <skill> de lire <titre> ».
// C'est la skill Alexa qui lit ensuite le livre ; le Hub ne fait que passer la demande
// par Home Assistant, et ne sait donc pas si l'Echo a compris.
router.post('/items/:id/echo', async (req, res) => {
  const cfg = await cfgOr409(req, res); if (!cfg) return
  const ha = await haConfig()
  if (!ha) return res.status(409).json({ error: 'Le module Home Assistant est éteint ou incomplet (Admin > Modules).' })
  const entity = String(req.body?.entity_id ?? '')
  try {
    const player = (await haEchoPlayers(ha)).find(p => p.entity_id === entity)
    if (!player) return res.status(404).json({ error: 'Echo inconnu de Home Assistant.' })
    if (!player.online) return res.status(503).json({ error: `${player.name} est hors ligne.` })
    const book = await loadBook(cfg, req.params.id)
    // Titre tel qu'on le dirait : sans parenthèses, sous-titre ni ponctuation.
    const spoken = book.title.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').split(/ [-:–] /)[0].replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim()
    // La skill a un compte par personne : on lui dit pour qui (prénom du profil du Hub).
    // Un prénom qu'elle ne connaît pas ne gêne pas, elle demandera sur l'enceinte.
    let who = ''
    if (uid(req) != null) {
      const { rows } = await db.execute({ sql: 'SELECT name FROM users WHERE id = ?', args: [uid(req)] })
      who = String((rows[0] as any)?.name ?? '').replace(/[^\p{L}' -]+/gu, ' ').trim()
    }
    const phrase = `demande à ${ha.skill_name} de lire ${spoken || book.title}${who ? ` pour ${who}` : ''}`
    await haSay(ha, entity, phrase)
    console.log(`[abs] « ${phrase} » envoyé à ${player.name}`)
    res.json({ ok: true, device: player.name, phrase })
  } catch (e) {
    if (e instanceof HaError) return res.status(e.status).json({ error: e.message })
    fail(res, e)
  }
})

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
      : `${base}/api/audiobookshelf/playlist/${encodeURIComponent(book.id)}.m3u?${qs}&from=${idx}&at=${Math.floor(within)}`

    await ensureAwake(deviceId)
    if (!isConnected(deviceId)) return res.status(503).json({ error: 'Cet appareil ne répond pas.' })
    // L'agent actuel ouvre un flux par sa voie « iptv » (lecteur externe + reprise).
    const cmd: WsPlayCommand = {
      type: 'play', catalog_id: `abs:${book.id}`, app: 'iptv', title: book.title,
      stream_url, iptv_type: 'vod', iptv_container: single ? book.tracks[0].ext : 'm3u',
      // Liste de lecture : la reprise est écrite dans la liste elle-même (start-time).
      player: 'vlc', resume_ms: single ? Math.round(within * 1000) : 0, requester: 'manual',
      audio: true,
    }
    if (!sendPlayCommand(deviceId, cmd)) return res.status(503).json({ error: 'Cet appareil ne répond pas.' })
    sessions.set(deviceId, { bookId: book.id, userId: uid(req)!, title: book.title, author: book.author, tracks: book.tracks.map(t => ({ start_s: t.start_s, duration_s: t.duration_s })), total: book.duration_s, idx, lastSave: 0, startedAt: Date.now() })
    await db.execute({
      sql: `INSERT INTO playback_history (device_id, catalog_id, app, title, started_at, requester, user_id) VALUES (?, ?, 'audiobookshelf', ?, ?, 'manual', ?)`,
      args: [deviceId, `abs:${book.id}`, book.title, Date.now(), uid(req)],
    }).catch(() => {})
    res.json({ ok: true, title: book.title, device_id: deviceId, resumed_at_s: pos, tracks: book.tracks.length })
  } catch (e) { fail(res, e) }
})

// ── Suivi d'un livre lu sur un appareil ─────────────────────────────────────
// L'agent remonte la position DANS le fichier en cours. Le Hub retrouve le fichier (par
// le « 12/49 » du titre, sinon par sa durée), en déduit la position dans le livre, et
// l'enregistre pour le profil qui a lancé l'écoute.
interface Session { bookId: string; userId: number; title: string; author: string; tracks: { start_s: number; duration_s: number }[]; total: number; idx: number; lastSave: number; startedAt: number }
const sessions = new Map<string, Session>()
const SESSION_SAVE_MS = 15000

async function saveSession(s: Session, global: number): Promise<void> {
  const finished = global >= s.total - 20
  await upsertProgress(s.userId, s.bookId, { current_s: Math.min(global, s.total), duration_s: s.total, finished, title: s.title, author: s.author })
  const cfg = await absConfigFor(s.userId)
  if (cfg) await absFetch(cfg, `/api/me/progress/${encodeURIComponent(s.bookId)}`, { method: 'PATCH', body: { currentTime: global, duration: s.total, progress: Math.min(1, global / s.total), isFinished: finished } }).catch(() => {})
}

addMediaListener((deviceId: string, m: MediaState | null): boolean => {
  const s = sessions.get(deviceId)
  if (!s) return false
  if (!m) { sessions.delete(deviceId); return true }
  const title = m.title ?? ''
  // Un autre média a pris la place sur l'appareil : le livre n'est plus suivi.
  const num = /(\d+)\/(\d+)/.exec(title)
  const ours = title.includes(s.title) || (num && Number(num[2]) === s.tracks.length)
  if (title && !ours && Date.now() - s.startedAt > 20000) { sessions.delete(deviceId); return false }
  if (num && Number(num[2]) === s.tracks.length) s.idx = Math.min(s.tracks.length - 1, Math.max(0, Number(num[1]) - 1))
  else if (m.duration > 0 && s.tracks.length > 1) {
    // Pas de numéro dans le titre : on cherche, à partir du fichier courant, celui qui a cette durée.
    const d = m.duration / 1000
    const j = s.tracks.findIndex((t, i) => i >= s.idx && Math.abs(t.duration_s - d) < 2)
    if (j >= 0) s.idx = j
  }
  if (m.state !== 'playing' && m.state !== 'paused') return true
  const global = s.tracks[s.idx].start_s + m.position / 1000
  const due = Date.now() - s.lastSave > SESSION_SAVE_MS || m.state === 'paused'
  if (due && global > 1 && Date.now() - s.lastSave > 3000) { s.lastSave = Date.now(); void saveSession(s, global).catch(() => {}) }
  return true
})

// ── Séries et collections ───────────────────────────────────────────────────
// Audiobookshelf renvoie les livres avec chaque série ou collection : on garde le tout
// quelques minutes pour ouvrir un groupe sans rappeler le serveur.
interface Group { id: string; name: string; description: string; books: ReturnType<typeof summarize>[] }
const groupCache = new Map<string, { at: number; groups: Group[] }>()
const GROUP_TTL_MS = 5 * 60 * 1000

// Rang d'un tome : son numéro (0 compris, pour un prologue), les livres sans numéro à la fin.
const seqNum = (v: string | null | undefined): number => { const n = parseFloat(v ?? ''); return Number.isFinite(n) ? n : 9999 }

type GroupKind = 'series' | 'collections' | 'playlists'
const kindOf = (v: string): GroupKind | null => (v === 'series' || v === 'collections' || v === 'playlists' ? v : null)

// Les listes de lecture ne passent pas par le cache : elles changent ici et dans l'app officielle.
async function loadGroups(cfg: Cfg, library: string, kind: GroupKind): Promise<Group[]> {
  const ck = `${cfg.api_key}:${library}:${kind}`
  const hit = kind === 'playlists' ? undefined : groupCache.get(ck)
  if (hit && Date.now() - hit.at < GROUP_TTL_MS) return hit.groups
  const groups: Group[] = []
  for (let page = 0; page < 20; page++) {
    const r = await absJson<any>(cfg, `/api/libraries/${encodeURIComponent(library)}/${kind}?limit=100&page=${page}${kind === 'series' ? '&sort=name' : ''}`)
    const results: any[] = r.results ?? []
    for (const g of results) {
      // Une liste de lecture range ses livres dans `items` (les épisodes de podcast sont ignorés).
      const raw: any[] = kind === 'playlists' ? (g.items ?? []).filter((it: any) => it.libraryItem && !it.episodeId).map((it: any) => it.libraryItem) : (g.books ?? [])
      const books = raw.map((li: any) => summarize(li))
      if (kind === 'series') books.sort((a: any, b: any) => seqNum(a.sequence) - seqNum(b.sequence) || a.title.localeCompare(b.title))
      groups.push({ id: String(g.id), name: String(g.name ?? 'Sans nom'), description: String(g.description ?? '').replace(/<[^>]+>/g, ' ').trim(), books })
    }
    if (results.length < 100 || groups.length >= Number(r.total ?? 0)) break
  }
  if (kind !== 'playlists') groupCache.set(ck, { at: Date.now(), groups })
  return groups
}

// GET /groups/:kind?library= : séries ou collections, avec nombre de livres et couverture.
router.get('/groups/:kind', async (req, res) => {
  const cfg = await cfgOr409(req, res); if (!cfg) return
  const kind = kindOf(req.params.kind)
  const library = String(req.query.library ?? '')
  if (!kind || !library) return res.status(400).json({ error: 'Demande incomplète.' })
  try {
    const groups = await loadGroups(cfg, library, kind)
    res.json(groups.filter(g => g.books.length > 0).map(g => ({ id: g.id, name: g.name, count: g.books.length, cover_id: g.books[0].id, duration_s: g.books.reduce((t, b) => t + b.duration_s, 0), ...(kind === 'playlists' ? { book_ids: g.books.map(b => b.id) } : {}) })))
  } catch (e) { fail(res, e) }
})

// GET /groups/:kind/:id?library= : les livres d'une série (dans l'ordre des tomes) ou d'une collection.
router.get('/groups/:kind/:id', async (req, res) => {
  const cfg = await cfgOr409(req, res); if (!cfg) return
  const kind = kindOf(req.params.kind)
  const library = String(req.query.library ?? '')
  if (!kind || !library) return res.status(400).json({ error: 'Demande incomplète.' })
  try {
    const g = (await loadGroups(cfg, library, kind)).find(x => x.id === req.params.id)
    if (!g) return res.status(404).json({ error: 'Introuvable.' })
    const progress = await progressMap(uid(req))
    res.json({ id: g.id, name: g.name, description: g.description, books: g.books.map(b => ({ ...b, progress: progress[b.id] ?? null })) })
  } catch (e) { fail(res, e) }
})

// ── Listes de lecture ────────────────────────────────────────────────────────
// Celles du compte Audiobookshelf relié au profil. Le Hub n'en garde aucune copie :
// chaque changement est écrit là-bas, l'app officielle voit donc la même chose.

// POST /playlists { library, name, item_id } : crée une liste avec son premier livre.
router.post('/playlists', async (req, res) => {
  const cfg = await cfgOr409(req, res); if (!cfg) return
  const library = String(req.body?.library ?? ''), item = String(req.body?.item_id ?? '')
  const name = String(req.body?.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
  if (!library || !item || !name) return res.status(400).json({ error: 'Il faut un nom et un livre.' })
  try {
    const pl = await absJson<any>(cfg, '/api/playlists', { method: 'POST', body: { libraryId: library, name, items: [{ libraryItemId: item }] } })
    res.json({ ok: true, id: String(pl.id ?? '') })
  } catch (e) { fail(res, e) }
})

// POST /playlists/:id/items { item_id } : ajoute un livre à une liste.
router.post('/playlists/:id/items', async (req, res) => {
  const cfg = await cfgOr409(req, res); if (!cfg) return
  const item = String(req.body?.item_id ?? '')
  if (!item) return res.status(400).json({ error: 'Livre manquant.' })
  try {
    await absJson(cfg, `/api/playlists/${encodeURIComponent(req.params.id)}/item`, { method: 'POST', body: { libraryItemId: item } })
    res.json({ ok: true })
  } catch (e) { fail(res, e) }
})

// DELETE /playlists/:id/items/:itemId : retire un livre. Audiobookshelf supprime une liste devenue vide.
router.delete('/playlists/:id/items/:itemId', async (req, res) => {
  const cfg = await cfgOr409(req, res); if (!cfg) return
  try {
    await absJson(cfg, `/api/playlists/${encodeURIComponent(req.params.id)}/item/${encodeURIComponent(req.params.itemId)}`, { method: 'DELETE' })
    res.json({ ok: true })
  } catch (e) { fail(res, e) }
})

export default router
