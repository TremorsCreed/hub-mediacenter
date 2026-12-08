// Orchestration des suggestions « Pour toi » côté Hub : historique (base + Jellyfin),
// disponibilité Jellyfin, cache TMDB en base, calcul en tâche de fond, stockage du
// résultat et retours du profil. Le calcul lui-même vit dans engine.ts (module pur).

import { db } from '../db'
import { jf, jfUsers, jfUserIdForHubUser, jellyfinConfigured } from '../jellyfin'
import {
  computeReco, pickFeatured, localToday, FAMILIES,
  type Availability, type FamilyId, type FeedbackItem, type HistItem, type MediaKind, type RecoCard, type RecoResult, type Verdict,
} from './engine'
import { makeTmdbFetch, type TmdbCache } from './tmdbClient'
import { tmdbKey } from '../tmdbKey'

// Clé lue à chaque calcul (credential « tmdb », sinon environnement) : voir tmdbKey.ts.
export const tmdbReady = async (): Promise<boolean> => (await tmdbKey()).length > 0
export const TMDB_MISSING_MSG = "TMDB n'est pas configuré : saisis la clé TMDB dans Admin > Identifiants."

const HOUR = 60 * 60 * 1000
const STALE_MS = 24 * HOUR
const EMPTY_STALE_MS = HOUR
const ERROR_RETRY_MS = 15 * 60 * 1000
const CONCURRENCY = 6

export type RecoStatus = 'ready' | 'computing' | 'empty' | 'error'

// Données stockées : le résultat du moteur + les cartes retirées par un retour,
// gardées pour pouvoir les remettre en place si le retour est annulé.
interface HiddenEntry { family: FamilyId; index: number; card: RecoCard }
interface StoredData extends RecoResult { hidden?: HiddenEntry[] }

// ── Cache TMDB en base ───────────────────────────────────────────────────────
const dbCache: TmdbCache = {
  async get(key) {
    const { rows } = await db.execute({ sql: 'SELECT data, expires_at FROM tmdb_cache WHERE cache_key = ?', args: [key] })
    const r = rows[0]
    if (!r || Number(r.expires_at) < Date.now()) return undefined
    try { return JSON.parse(r.data) } catch { return undefined }
  },
  async set(key, value, ttlMs) {
    const now = Date.now()
    await db.execute({
      sql: `INSERT INTO tmdb_cache (cache_key, data, fetched_at, expires_at) VALUES (?, ?, ?, ?)
            ON CONFLICT (cache_key) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at, expires_at = excluded.expires_at`,
      args: [key, JSON.stringify(value), now, now + ttlMs],
    })
  },
}

// ── Historique ───────────────────────────────────────────────────────────────
export interface HistRow { kind: 'movie' | 'episode'; tmdb_id: number; season: number; episode: number; watched_at: number }

const histKey = (h: { kind: string; tmdb_id: number; season?: number | null; episode?: number | null }) =>
  `${h.kind}|${h.tmdb_id}|${h.kind === 'movie' ? 0 : h.season ?? 0}|${h.kind === 'movie' ? 0 : h.episode ?? 0}`

const msToDate = (ms: number) => new Date(ms).toISOString().slice(0, 10)

export function dateToMs(date: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date || '')
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : null
}

// Insertion par lots, sans doublon. mode 'jellyfin' : une ligne déjà venue de Jellyfin
// prend la date la plus récente ; une ligne d'une autre source n'est jamais modifiée.
export async function insertHistory(userId: number, source: string, items: HistRow[], mode: 'ignore' | 'jellyfin' = 'ignore'): Promise<number> {
  const uniq = new Map<string, HistRow>()
  for (const it of items) {
    const k = histKey(it)
    const prev = uniq.get(k)
    if (!prev || it.watched_at > prev.watched_at) uniq.set(k, it)
  }
  const all = [...uniq.values()]
  const conflict = mode === 'jellyfin'
    ? `ON CONFLICT (user_id, kind, tmdb_id, season, episode) DO UPDATE SET watched_at = GREATEST(watch_history.watched_at, excluded.watched_at) WHERE watch_history.source = 'jellyfin'`
    : 'ON CONFLICT (user_id, kind, tmdb_id, season, episode) DO NOTHING'
  let affected = 0
  for (let i = 0; i < all.length; i += 500) {
    const chunk = all.slice(i, i + 500)
    const args: any[] = []
    for (const it of chunk) {
      const movie = it.kind === 'movie'
      args.push(userId, it.kind, it.tmdb_id, movie ? 0 : it.season, movie ? 0 : it.episode, it.watched_at, source)
    }
    const r = await db.execute({
      sql: `INSERT INTO watch_history (user_id, kind, tmdb_id, season, episode, watched_at, source)
            VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')} ${conflict}`,
      args,
    })
    affected += r.rowsAffected
  }
  return affected
}

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase()

// Compte Jellyfin du MÊME nom que le profil, sans repli sur l'administrateur : on ne
// mélange pas l'historique de quelqu'un d'autre au profil.
async function jfExactUserId(hubUserId: number): Promise<string | null> {
  const { rows } = await db.execute({ sql: 'SELECT name FROM users WHERE id = ?', args: [hubUserId] })
  const name = rows[0]?.name as string | undefined
  if (!name) return null
  const hit = (await jfUsers()).find(u => norm(u.Name) === norm(name))
  return hit?.Id ?? null
}

const tmdbOf = (it: any): number | null => {
  const t = Number(it?.ProviderIds?.Tmdb)
  return Number.isInteger(t) && t > 0 ? t : null
}

async function jfIndex(jfUserId: string, type: 'Series' | 'Movie'): Promise<any[]> {
  const d = await jf<any>(`/Users/${jfUserId}/Items?Recursive=true&IncludeItemTypes=${type}&Fields=ProviderIds&EnableImages=false&EnableUserData=false&Limit=100000`, { timeoutMs: 60000 })
  return d?.Items ?? []
}

// Éléments vus du compte Jellyfin (épisodes et films), au format de l'historique.
async function jellyfinWatched(jfUserId: string, seriesItems: any[]): Promise<HistRow[]> {
  const seriesTmdb = new Map<string, number>()
  for (const s of seriesItems) { const t = tmdbOf(s); if (t) seriesTmdb.set(s.Id, t) }
  const today = Date.now()
  const out: HistRow[] = []
  for (const type of ['Episode', 'Movie'] as const) {
    const d = await jf<any>(`/Users/${jfUserId}/Items?Recursive=true&IncludeItemTypes=${type}&IsPlayed=true&Fields=ProviderIds&EnableImages=false&Limit=100000`, { timeoutMs: 60000 })
    for (const it of d?.Items ?? []) {
      const last = Date.parse(it?.UserData?.LastPlayedDate || '')
      const day = dateToMs(msToDate(Number.isFinite(last) ? last : today))!
      if (type === 'Movie') {
        const t = tmdbOf(it)
        if (t) out.push({ kind: 'movie', tmdb_id: t, season: 0, episode: 0, watched_at: day })
      } else {
        const t = seriesTmdb.get(it.SeriesId)
        if (t && it.ParentIndexNumber && it.IndexNumber) {
          out.push({ kind: 'episode', tmdb_id: t, season: Number(it.ParentIndexNumber), episode: Number(it.IndexNumber), watched_at: day })
        }
      }
    }
  }
  return out
}

interface Prepared { history: HistItem[]; availability: Availability; jellyfinRows: number }

// Historique du profil fusionné avec les vus Jellyfin (recopiés dans watch_history), et
// index de disponibilité. Jellyfin injoignable : on calcule quand même, sans lui.
async function prepare(userId: number): Promise<Prepared> {
  const { rows } = await db.execute({
    sql: 'SELECT kind, tmdb_id, season, episode, watched_at, source FROM watch_history WHERE user_id = ?',
    args: [userId],
  })
  const merged = new Map<string, HistRow & { source: string }>()
  for (const r of rows) {
    const h = { kind: r.kind, tmdb_id: Number(r.tmdb_id), season: Number(r.season), episode: Number(r.episode), watched_at: Number(r.watched_at), source: String(r.source) }
    merged.set(histKey(h), h)
  }

  const availability: Availability = { tv: new Map(), movie: new Map() }
  let jellyfinRows = 0
  if (jellyfinConfigured()) {
    try {
      // Disponibilité : ce que le profil voit dans la médiathèque du Hub (même
      // correspondance de compte que /api/jellyfin, donc avec repli administrateur).
      const libUser = await jfUserIdForHubUser(userId)
      const [series, movies] = await Promise.all([jfIndex(libUser, 'Series'), jfIndex(libUser, 'Movie')])
      for (const s of series) { const t = tmdbOf(s); if (t && !availability.tv.has(t)) availability.tv.set(t, s.Id) }
      for (const m of movies) { const t = tmdbOf(m); if (t && !availability.movie.has(t)) availability.movie.set(t, m.Id) }

      const exact = await jfExactUserId(userId)
      if (exact) {
        const seriesForUser = exact === libUser ? series : await jfIndex(exact, 'Series')
        const watched = await jellyfinWatched(exact, seriesForUser)
        jellyfinRows = watched.length
        for (const w of watched) {
          const k = histKey(w)
          const prev = merged.get(k)
          if (!prev) merged.set(k, { ...w, source: 'jellyfin' })
          else if (prev.source === 'jellyfin' && w.watched_at > prev.watched_at) prev.watched_at = w.watched_at
        }
        await insertHistory(userId, 'jellyfin', watched, 'jellyfin')
      }
    } catch (e) {
      console.warn(`[reco] Jellyfin indisponible pour le profil ${userId} : ${(e as Error).message}`)
    }
  }

  const history: HistItem[] = [...merged.values()].map(h => h.kind === 'movie'
    ? { kind: 'movie', tmdb_id: h.tmdb_id, date: msToDate(h.watched_at) }
    : { kind: 'episode', tmdb_id: h.tmdb_id, season: h.season, episode: h.episode, date: msToDate(h.watched_at) })
  return { history, availability, jellyfinRows }
}

async function loadFeedback(userId: number): Promise<FeedbackItem[]> {
  const { rows } = await db.execute({
    sql: 'SELECT kind, tmdb_id, verdict, created_at FROM reco_feedback WHERE user_id = ?',
    args: [userId],
  })
  return rows.map(r => ({ kind: r.kind as MediaKind, tmdb_id: Number(r.tmdb_id), verdict: r.verdict as Verdict, date: msToDate(Number(r.created_at) || Date.now()) }))
}

// ── Stockage du résultat ─────────────────────────────────────────────────────
interface ResultRow { data: StoredData | null; status: RecoStatus; error: string | null; computed_at: number; started_at: number }

async function readRow(userId: number): Promise<ResultRow | null> {
  const { rows } = await db.execute({
    sql: 'SELECT data, status, error, computed_at, started_at FROM reco_results WHERE user_id = ?',
    args: [userId],
  })
  const r = rows[0]
  if (!r) return null
  let data: StoredData | null = null
  try { data = r.data ? JSON.parse(r.data) : null } catch { data = null }
  return { data, status: r.status as RecoStatus, error: r.error ?? null, computed_at: Number(r.computed_at) || 0, started_at: Number(r.started_at) || 0 }
}

async function markComputing(userId: number): Promise<void> {
  await db.execute({
    sql: `INSERT INTO reco_results (user_id, status, started_at) VALUES (?, 'computing', ?)
          ON CONFLICT (user_id) DO UPDATE SET status = 'computing', error = NULL, started_at = excluded.started_at`,
    args: [userId, Date.now()],
  })
}

async function saveResult(userId: number, status: RecoStatus, data: StoredData | null, error: string | null): Promise<void> {
  const now = Date.now()
  if (status === 'error') {
    // On garde l'ancien résultat et sa date : il reste affichable.
    await db.execute({
      sql: `INSERT INTO reco_results (user_id, status, error, started_at) VALUES (?, 'error', ?, ?)
            ON CONFLICT (user_id) DO UPDATE SET status = 'error', error = excluded.error`,
      args: [userId, error, now],
    })
    return
  }
  await db.execute({
    sql: `INSERT INTO reco_results (user_id, data, status, error, computed_at, started_at) VALUES (?, ?, ?, NULL, ?, ?)
          ON CONFLICT (user_id) DO UPDATE SET data = excluded.data, status = excluded.status, error = NULL, computed_at = excluded.computed_at`,
    args: [userId, data ? JSON.stringify(data) : null, status, now, now],
  })
}

const cardKey = (c: { kind: string; tmdb_id: number }) => `${c.kind}:${c.tmdb_id}`

// ── Calcul en tâche de fond ──────────────────────────────────────────────────
// Un calcul à la fois pour tout le Hub (file d'attente), jamais dans une requête HTTP.
const pending = new Set<number>()
let queue: Promise<void> = Promise.resolve()

export const isComputing = (userId: number) => pending.has(userId)

export function startCompute(userId: number): boolean {
  if (pending.has(userId)) return false
  pending.add(userId)
  markComputing(userId).catch(() => {})
  queue = queue
    .then(() => runCompute(userId))
    .catch(e => console.error(`[reco] calcul du profil ${userId} : ${(e as Error).message}`))
    .finally(() => pending.delete(userId))
  return true
}

async function runCompute(userId: number): Promise<void> {
  const t0 = Date.now()
  try {
    const apiKey = await tmdbKey()
    if (!apiKey) throw new Error(TMDB_MISSING_MSG)
    const { history, availability, jellyfinRows } = await prepare(userId)
    if (!history.length) {
      await saveResult(userId, 'empty', null, null)
      console.log(`[reco] profil ${userId} : aucun historique`)
      return
    }
    await db.execute({ sql: 'DELETE FROM tmdb_cache WHERE expires_at < ?', args: [Date.now()] }).catch(() => {})
    const feedback = await loadFeedback(userId)
    const tmdb = makeTmdbFetch(apiKey, dbCache)
    const res = await computeReco({ history, feedback, tmdb, availability, concurrency: CONCURRENCY })

    // Retours arrivés pendant le calcul : on les applique avant d'enregistrer.
    const late = new Set((await loadFeedback(userId)).map(cardKey))
    for (const fam of FAMILIES) res.rows[fam] = res.rows[fam].filter(c => !late.has(cardKey(c)))

    await saveResult(userId, 'ready', { ...res, hidden: [] }, null)
    console.log(`[reco] profil ${userId} : ${history.length} lectures (dont ${jellyfinRows} vues Jellyfin), `
      + `${tmdb.stats.calls} appels TMDB, ${tmdb.stats.hits} en cache, ${tmdb.stats.errors} échecs, ${((Date.now() - t0) / 1000).toFixed(1)} s`)
  } catch (e) {
    const msg = (e as Error).message || 'erreur inconnue'
    console.error(`[reco] profil ${userId} : échec du calcul : ${msg}`)
    await saveResult(userId, 'error', null, msg).catch(() => {})
  }
}

// ── Lecture pour l'API ───────────────────────────────────────────────────────
export interface RecoResponse {
  status: RecoStatus
  computed_at: number | null
  error: string | null
  featured: ReturnType<typeof pickFeatured>
  rows: RecoResult['rows'] | null
  stats: RecoResult['stats'] | null
}

export async function getReco(userId: number): Promise<RecoResponse> {
  const row = await readRow(userId)
  const now = Date.now()
  if (!(await tmdbReady())) {
    return { status: 'error', error: TMDB_MISSING_MSG, computed_at: row?.computed_at || null, featured: [], rows: row?.data?.rows ?? null, stats: row?.data?.stats ?? null }
  }
  const running = isComputing(userId)
  if (!running) {
    const age = row?.computed_at ? now - row.computed_at : Infinity
    const stale = !row || age > (row.status === 'empty' ? EMPTY_STALE_MS : STALE_MS)
    const orphan = row?.status === 'computing' // calcul interrompu (redémarrage du backend)
    const recentError = row?.status === 'error' && now - row.started_at < ERROR_RETRY_MS
    if ((stale || orphan) && !recentError) startCompute(userId)
  }
  const status: RecoStatus = isComputing(userId) ? 'computing' : (row?.status ?? 'computing')
  const rows = row?.data?.rows ?? null
  return {
    status,
    computed_at: row?.computed_at || null,
    error: status === 'error' ? row?.error ?? null : null,
    featured: rows ? pickFeatured(rows, localToday()) : [],
    rows,
    stats: row?.data?.stats ?? null,
  }
}

// ── Retours ──────────────────────────────────────────────────────────────────
export async function addFeedback(userId: number, kind: MediaKind, tmdbId: number, verdict: Verdict): Promise<number> {
  await db.execute({
    sql: `INSERT INTO reco_feedback (user_id, kind, tmdb_id, verdict, created_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (user_id, kind, tmdb_id) DO UPDATE SET verdict = excluded.verdict, created_at = excluded.created_at`,
    args: [userId, kind, tmdbId, verdict, Date.now()],
  })
  // Retrait immédiat du résultat stocké, sans recalcul.
  const row = await readRow(userId)
  if (!row?.data) return 0
  const data = row.data
  const key = `${kind}:${tmdbId}`
  data.hidden = data.hidden ?? []
  let removed = 0
  for (const fam of FAMILIES) {
    const list = data.rows[fam] ?? []
    for (let i = list.length - 1; i >= 0; i--) {
      if (cardKey(list[i]) !== key) continue
      data.hidden.push({ family: fam, index: i, card: list[i] })
      list.splice(i, 1)
      removed++
    }
  }
  if (removed) await writeData(userId, data)
  return removed
}

export async function removeFeedback(userId: number, kind: MediaKind, tmdbId: number): Promise<number> {
  await db.execute({
    sql: 'DELETE FROM reco_feedback WHERE user_id = ? AND kind = ? AND tmdb_id = ?',
    args: [userId, kind, tmdbId],
  })
  // Les cartes retirées par ce retour reprennent leur place.
  const row = await readRow(userId)
  if (!row?.data?.hidden?.length) return 0
  const data = row.data
  const key = `${kind}:${tmdbId}`
  const back = data.hidden!.filter(h => cardKey(h.card) === key).sort((a, b) => a.index - b.index)
  data.hidden = data.hidden!.filter(h => cardKey(h.card) !== key)
  for (const h of back) {
    const list = data.rows[h.family] ?? (data.rows[h.family] = [])
    if (list.some(c => cardKey(c) === key)) continue
    list.splice(Math.min(h.index, list.length), 0, h.card)
  }
  await writeData(userId, data)
  return back.length
}

async function writeData(userId: number, data: StoredData): Promise<void> {
  await db.execute({ sql: 'UPDATE reco_results SET data = ? WHERE user_id = ?', args: [JSON.stringify(data), userId] })
}

// Après un import d'historique : le prochain GET relance le calcul.
export async function invalidate(userId: number): Promise<void> {
  await db.execute({ sql: 'UPDATE reco_results SET computed_at = 0 WHERE user_id = ?', args: [userId] })
}

export async function historyStats(userId: number) {
  const { rows } = await db.execute({
    sql: `SELECT source, kind, COUNT(*) AS n, MAX(watched_at) AS last_at
          FROM watch_history WHERE user_id = ? GROUP BY source, kind ORDER BY source, kind`,
    args: [userId],
  })
  const sources: Record<string, { episodes: number; movies: number; last_at: number | null }> = {}
  let total = 0
  for (const r of rows) {
    const s = sources[r.source] ?? (sources[r.source] = { episodes: 0, movies: 0, last_at: null })
    const n = Number(r.n) || 0
    if (r.kind === 'movie') s.movies += n
    else s.episodes += n
    const last = Number(r.last_at) || 0
    if (last && (!s.last_at || last > s.last_at)) s.last_at = last
    total += n
  }
  return { total, sources }
}
