// Moteur de suggestions « Pour toi » (portage du prototype hub-reco-profils/reco.py).
//
// Module PUR : aucune base, aucun Jellyfin, aucun réseau en direct. Il reçoit
// l'historique canonique, les retours du profil, une fonction d'accès TMDB et un index
// de disponibilité, et renvoie les familles de suggestions. C'est ce qui permet de le
// faire tourner hors du Hub (scripts/reco-check.ts) pour le comparer au prototype.
//
// Écarts volontaires avec le prototype :
//  - famille `films` : bonus net au score quand le film est disponible dans Jellyfin ;
//  - retours du profil : « pas pour moi » exclu partout et compté comme un signal
//    négatif dans le profil de goût ; « déjà vu » exclu et compté comme un titre vu ;
//  - libellés retravaillés (tutoiement, accords).

export type HistKind = 'episode' | 'movie'
export interface HistItem {
  kind: HistKind
  tmdb_id: number
  season?: number | null
  episode?: number | null
  /** Date de visionnage, 'AAAA-MM-JJ' (le reste de la chaîne est ignoré). */
  date: string
}

export type MediaKind = 'tv' | 'movie'
export type Verdict = 'no' | 'seen'
export interface FeedbackItem {
  kind: MediaKind
  tmdb_id: number
  verdict: Verdict
  /** Date du retour, 'AAAA-MM-JJ'. Sert à la pondération par récence. */
  date?: string
}

/** Appel TMDB v3 : chemin (« /tv/123 ») + paramètres. Renvoie {} en cas d'échec, sans lever. */
export type TmdbFetch = (path: string, params: Record<string, string | number>) => Promise<any>

/** Index de disponibilité : identifiant TMDB vers identifiant Jellyfin. */
export interface Availability {
  tv: Map<number, string>
  movie: Map<number, string>
}

export interface RecoCard {
  tmdb_id: number
  kind: MediaKind
  title: string
  year: string
  poster: string | null
  backdrop: string | null
  genres: string[]
  vote: number
  overview: string
  why: string
  extra: string
  available: boolean
  jellyfin_id: string | null
  score: number
}

export type FamilyId = 'suite' | 'coupee' | 'series' | 'films' | 'seconde_chance'
export const FAMILIES: FamilyId[] = ['suite', 'coupee', 'series', 'films', 'seconde_chance']
export type RecoRows = Record<FamilyId, RecoCard[]>

export interface RecoStats {
  lectures: number
  series: number
  films: number
  retours: number
  categories: Record<string, number>
  genres_aimes: [string, number][]
}

export interface RecoResult {
  /** Jour de référence du calcul, 'AAAA-MM-JJ'. */
  date: string
  stats: RecoStats
  rows: RecoRows
}

export interface EngineInput {
  history: HistItem[]
  feedback?: FeedbackItem[]
  tmdb: TmdbFetch
  availability?: Availability
  /** Jour de référence 'AAAA-MM-JJ' (défaut : aujourd'hui, heure locale). */
  today?: string
  /** Requêtes TMDB simultanées (défaut 8). */
  concurrency?: number
  /** Suivi de progression (facultatif). */
  onProgress?: (step: string) => void
}

// Mêmes bases d'image que artwork.ts.
export const POSTER_BASE = 'https://image.tmdb.org/t/p/w500'
export const BACKDROP_BASE = 'https://image.tmdb.org/t/p/w780'

// ── Réglages du modèle (valeurs du prototype) ────────────────────────────────
const HALF_LIFE = 3.0 // années
const PRIOR = 3.0
const EXCLUDE_GENRES = new Set(['Kids', 'Familial', 'Animation', 'News', 'Talk'])
const TV_SOURCES = 70
const MOVIE_SOURCES = 40
const RECS_PER_SOURCE = 15
const TOP_CANDIDATES = 260
const EXTRA_MOVIES = 120
const MIN_VOTES_SIMILAR = 40
const MIN_VOTES_CHANCE = 100
// Ajouts du Hub.
const FILM_AVAILABLE_BONUS = 0.15
const FEEDBACK_NO_E = -0.5
const FEEDBACK_SEEN_E = 0.3
const CAPS: Record<FamilyId, number> = { suite: 20, coupee: 20, series: 40, films: 30, seconde_chance: 15 }

// ── Dates en numéros de jour (UTC, sans fuseau) ──────────────────────────────
function dayNum(s: string | null | undefined): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || '')
  if (!m) return NaN
  return Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000)
}
const yearOfDay = (d: number) => new Date(d * 86400000).getUTCFullYear()

export function localToday(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

// Exécution parallèle bornée, ordre des résultats conservé.
async function pmap<T, R>(xs: T[], f: (x: T) => Promise<R>, limit: number): Promise<R[]> {
  const out = new Array<R>(xs.length)
  let i = 0
  const worker = async () => {
    while (i < xs.length) {
      const k = i++
      out[k] = await f(xs[k])
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, xs.length)) }, worker))
  return out
}

// ── Fiche TMDB réduite ───────────────────────────────────────────────────────
interface Season { n: number; eps: number; air: string | null }
interface Meta {
  id: number
  kind: MediaKind
  title: string
  poster: string | null
  backdrop: string | null
  genres: string[]
  lang: string | null
  keywords: string[]
  vote: number
  votes: number
  overview: string
  year: string
  type: string | null
  seasons: Season[]
}

async function details(tmdb: TmdbFetch, kind: MediaKind, id: number): Promise<Meta | null> {
  let d: any
  try { d = await tmdb(`/${kind}/${id}`, { append_to_response: 'keywords' }) } catch { d = {} }
  if (!d || !d.id) return null
  const kw = d.keywords || {}
  const m: Meta = {
    id,
    kind,
    title: d.name || d.title || '',
    poster: d.poster_path || null,
    backdrop: d.backdrop_path || null,
    genres: (d.genres || []).map((g: any) => String(g.name)),
    lang: d.original_language ?? null,
    keywords: (kw.results || kw.keywords || []).map((k: any) => String(k.name)),
    vote: Number(d.vote_average) || 0,
    votes: Number(d.vote_count) || 0,
    overview: String(d.overview || '').slice(0, 300),
    year: String(d.first_air_date || d.release_date || '').slice(0, 4),
    type: kind === 'tv' ? (d.type ?? null) : 'Film',
    seasons: [],
  }
  if (kind === 'tv') {
    m.seasons = (d.seasons || [])
      .filter((s: any) => s.season_number > 0 && s.episode_count)
      .map((s: any) => ({ n: Number(s.season_number), eps: Number(s.episode_count), air: s.air_date || null }))
  }
  return m
}

// ── Libellés ─────────────────────────────────────────────────────────────────
// [3] → « 3 », [3, 4] → « 3 et 4 », [5, 6, 7] → « 5 à 7 », [2, 4, 5] → « 2, 4 et 5 ».
function seasonList(ns: number[]): string {
  const xs = [...ns].sort((a, b) => a - b)
  if (xs.length === 1) return String(xs[0])
  if (xs.length === 2) return `${xs[0]} et ${xs[1]}`
  const consecutive = xs.every((x, i) => i === 0 || x === xs[i - 1] + 1)
  if (consecutive) return `${xs[0]} à ${xs[xs.length - 1]}`
  return `${xs.slice(0, -1).join(', ')} et ${xs[xs.length - 1]}`
}
const newSeasonsLabel = (ns: number[]) => (ns.length === 1 ? `Saison ${ns[0]} sortie` : `Saisons ${seasonList(ns)} sorties`)
const remainingLabel = (ns: number[]) => (ns.length === 1 ? `Il reste la saison ${ns[0]}` : `Il reste les saisons ${seasonList(ns)}`)

// ── Moteur ───────────────────────────────────────────────────────────────────
interface Seen {
  m: Meta
  e: number
  w: number
  cat: string
  n: number
  last: number
  new: number[]
  older: number[]
  max_seen: number
}

const keyOf = (kind: MediaKind, id: number) => `${kind}:${id}`
const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d

export async function computeReco(input: EngineInput): Promise<RecoResult> {
  const { tmdb } = input
  const today = input.today || localToday()
  const TODAY = dayNum(today)
  const conc = input.concurrency ?? 8
  const avail: Availability = input.availability ?? { tv: new Map(), movie: new Map() }
  const feedback = input.feedback ?? []
  const progress = input.onProgress ?? (() => {})
  const recency = (d: number) => 0.5 ** (((TODAY - d) / 365.25) / HALF_LIFE)

  // 1. Regroupement de l'historique (ordre de première apparition conservé).
  const byShow = new Map<number, HistItem[]>()
  const films = new Map<number, string>()
  let lectures = 0
  for (const h of input.history) {
    if (!Number.isFinite(dayNum(h.date))) continue
    if (h.kind === 'episode') {
      if (h.season == null || h.episode == null) continue
      lectures++
      const l = byShow.get(h.tmdb_id)
      if (l) l.push(h)
      else byShow.set(h.tmdb_id, [h])
    } else if (h.kind === 'movie') {
      lectures++
      const prev = films.get(h.tmdb_id) ?? '0000-00-00'
      films.set(h.tmdb_id, h.date.slice(0, 10) > prev ? h.date.slice(0, 10) : prev)
    }
  }

  // Fiches des titres vus et des titres ayant reçu un retour.
  const metaKeys: [MediaKind, number][] = []
  const metaSeen = new Set<string>()
  const addKey = (k: MediaKind, id: number) => {
    const s = keyOf(k, id)
    if (!metaSeen.has(s)) { metaSeen.add(s); metaKeys.push([k, id]) }
  }
  for (const id of byShow.keys()) addKey('tv', id)
  for (const id of films.keys()) addKey('movie', id)
  for (const f of feedback) addKey(f.kind, f.tmdb_id)
  progress(`fiches des titres vus (${metaKeys.length})`)
  const metaList = await pmap(metaKeys, ([k, id]) => details(tmdb, k, id), conc)
  const META = new Map<string, Meta>()
  metaKeys.forEach(([k, id], i) => { const m = metaList[i]; if (m) META.set(keyOf(k, id), m) })

  // 2. Engagement par titre.
  const seen: Seen[] = []
  for (const [sid, eps] of byShow) {
    const m = META.get(keyOf('tv', sid))
    if (!m) continue
    const dates = eps.map(e => dayNum(e.date)).sort((a, b) => a - b)
    const got = new Set(eps.map(e => `${e.season}|${e.episode}`))
    const gotSeasons = new Set(eps.map(e => Number(e.season)))
    const n = got.size
    const last = dates[dates.length - 1]
    const sizes = new Map<number, Season>()
    for (const s of m.seasons) sizes.set(s.n, s)
    const allSeasons = [...sizes.values()]
    const sum = (xs: Season[]) => xs.reduce((a, s) => a + s.eps, 0)
    const airedThen = sum(allSeasons.filter(s => s.air && dayNum(s.air) <= last)) || sum(allSeasons) || n
    const touched = sum([...gotSeasons].filter(s => sizes.has(s)).map(s => sizes.get(s)!)) || n
    const r = Math.min(1, n / airedThen)
    const rt = Math.min(1, n / touched)
    const days = new Set(dates).size
    let e: number, cat: string
    if (n <= 2) { e = -0.25; cat = 'essai' }
    else if (n <= 5 && r < 0.6) { e = -0.6; cat = 'lachee tot' }
    else if (r >= 0.85) { e = 1.0 + (n / days >= 4 && n >= 8 ? 0.3 : 0); cat = 'devoree' }
    else if (rt >= 0.9 && n >= 20) { e = 0.9; cat = 'coupee' } // saisons entamées finies, pas toute la série
    else if (r >= 0.4) { e = 0.4; cat = 'partielle' }
    else { e = -0.15; cat = 'entamee' }
    const maxSeen = Math.max(...gotSeasons)
    const fresh = allSeasons.filter(s => s.air && last < dayNum(s.air) && dayNum(s.air) <= TODAY && s.n > maxSeen).map(s => s.n)
    const older = allSeasons.filter(s => s.air && dayNum(s.air) <= last && s.n > maxSeen).map(s => s.n)
    seen.push({ m, e, w: recency(last), cat, n, last, new: fresh, older, max_seen: maxSeen })
  }
  for (const [fid, date] of films) {
    const m = META.get(keyOf('movie', fid))
    if (m) seen.push({ m, e: 0.3, w: recency(dayNum(date)), cat: 'film', n: 1, last: dayNum(date), new: [], older: [], max_seen: 0 })
  }

  // Retours du profil. « Pas pour moi » : signal négatif. « Déjà vu » : titre vu.
  const excluded = new Set<string>()
  const seenByKey = new Map<string, Seen>()
  for (const s of seen) seenByKey.set(keyOf(s.m.kind, s.m.id), s)
  for (const f of feedback) {
    const k = keyOf(f.kind, f.tmdb_id)
    excluded.add(k)
    const fd = Number.isFinite(dayNum(f.date)) ? dayNum(f.date) : TODAY
    const existing = seenByKey.get(k)
    if (f.verdict === 'no') {
      if (existing) { existing.e = Math.min(existing.e, FEEDBACK_NO_E); existing.cat = 'refus' }
      else {
        const m = META.get(k)
        if (m) { const s: Seen = { m, e: FEEDBACK_NO_E, w: recency(fd), cat: 'refus', n: 0, last: fd, new: [], older: [], max_seen: 0 }; seen.push(s); seenByKey.set(k, s) }
      }
    } else if (!existing) {
      const m = META.get(k)
      if (m) { const s: Seen = { m, e: FEEDBACK_SEEN_E, w: recency(fd), cat: 'vu declare', n: 0, last: fd, new: [], older: [], max_seen: 0 }; seen.push(s); seenByKey.set(k, s) }
    }
  }

  // 3. Profil de goût (moyenne lissée par un a priori).
  const num = new Map<string, number>()
  const den = new Map<string, number>()
  const feats = (m: Meta) => [
    ...m.genres.map(g => `g:${g}`), ...m.keywords.map(k => `k:${k}`), `l:${m.lang}`, `t:${m.type}`,
  ]
  for (const s of seen) {
    const wt = s.w * (s.m.kind === 'tv' ? 1 : 0.5)
    for (const f of feats(s.m)) {
      num.set(f, (num.get(f) ?? 0) + s.e * wt)
      den.set(f, (den.get(f) ?? 0) + wt)
    }
  }
  const AFF = new Map<string, number>()
  for (const [f, d] of den) AFF.set(f, (num.get(f) ?? 0) / (d + PRIOR))

  const contentScore = (m: Meta) => {
    const avg = (xs: string[]) => {
      const v = xs.filter(x => AFF.has(x)).map(x => AFF.get(x)!)
      return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0
    }
    const kws = m.keywords.filter(k => AFF.has(`k:${k}`)).map(k => AFF.get(`k:${k}`)!)
      .sort((a, b) => Math.abs(b) - Math.abs(a)).slice(0, 8)
    return 0.4 * avg(m.genres.map(g => `g:${g}`))
      + 0.4 * (kws.length ? kws.reduce((a, b) => a + b, 0) / kws.length : 0)
      + 0.1 * (AFF.get(`l:${m.lang}`) ?? 0)
      + 0.1 * (AFF.get(`t:${m.type}`) ?? 0)
  }

  // 4. Candidats : recommandations TMDB des titres les plus engageants.
  const seenIds = new Set<string>([...seen.map(s => keyOf(s.m.kind, s.m.id)), ...excluded])
  const pos = seen.filter(s => s.e > 0).sort((a, b) => b.e * b.w - a.e * a.w)
  const sources = [
    ...pos.filter(s => s.m.kind === 'tv').slice(0, TV_SOURCES),
    ...pos.filter(s => s.m.kind === 'movie').slice(0, MOVIE_SOURCES),
  ]
  progress(`recommandations TMDB (${sources.length} titres sources)`)
  const recLists = await pmap(sources, async s => {
    let d: any
    try { d = await tmdb(`/${s.m.kind}/${s.m.id}/recommendations`, { page: 1 }) } catch { d = {} }
    return ((d && d.results) || []).slice(0, RECS_PER_SOURCE) as any[]
  }, conc)
  const cand = new Map<string, { kind: MediaKind; id: number; pts: number; why: [number, string][] }>()
  sources.forEach((s, si) => {
    recLists[si].forEach((r, rank) => {
      if (!r || typeof r.id !== 'number') return
      const key = keyOf(s.m.kind, r.id)
      if (seenIds.has(key)) return
      let c = cand.get(key)
      if (!c) { c = { kind: s.m.kind, id: r.id, pts: 0, why: [] }; cand.set(key, c) }
      c.pts += s.e * s.w * (1 - rank / 30)
      c.why.push([s.e * s.w, s.m.title])
    })
  })
  const all = [...cand.entries()]
  const top = [...all].sort((a, b) => b[1].pts - a[1].pts).slice(0, TOP_CANDIDATES)
  const inTop = new Set(top.map(([k]) => k))
  top.push(...all.filter(([k, c]) => c.kind === 'movie' && !inTop.has(k)).sort((a, b) => b[1].pts - a[1].pts).slice(0, EXTRA_MOVIES))
  progress(`fiches des candidats (${top.length})`)
  const cmetaList = await pmap(top, ([, c]) => details(tmdb, c.kind, c.id), conc)
  const maxk: Record<MediaKind, number> = { tv: 1, movie: 1 }
  for (const k of ['tv', 'movie'] as MediaKind[]) {
    const v = top.filter(([, c]) => c.kind === k).map(([, c]) => c.pts)
    maxk[k] = v.length ? Math.max(...v) : 1
  }

  const card = (m: Meta, score: number, why: string, extra = ''): RecoCard => {
    const jf = avail[m.kind].get(m.id) ?? null
    return {
      tmdb_id: m.id, kind: m.kind, title: m.title, year: m.year,
      poster: m.poster ? POSTER_BASE + m.poster : null,
      backdrop: m.backdrop ? BACKDROP_BASE + m.backdrop : null,
      genres: m.genres.slice(0, 3), vote: round(m.vote, 1), overview: m.overview,
      why, extra, available: !!jf, jellyfin_id: jf, score: round(score, 3),
    }
  }
  const excludedGenre = (m: Meta) => m.genres.some(g => EXCLUDE_GENRES.has(g))

  const similar: Record<MediaKind, RecoCard[]> = { tv: [], movie: [] }
  top.forEach(([, c], i) => {
    const m = cmetaList[i]
    if (!m || !m.poster || excludedGenre(m) || m.votes < MIN_VOTES_SIMILAR) return
    const collab = Math.sqrt(c.pts / maxk[c.kind])
    const quality = Math.max(0, Math.min(1, (m.vote - 5.5) / 3))
    const cs = contentScore(m)
    let score = 0.45 * collab + 0.40 * Math.max(-1, Math.min(1, cs * 1.5)) + 0.15 * quality
    if (c.kind === 'movie' && avail.movie.has(m.id)) score += FILM_AVAILABLE_BONUS
    // Les deux titres qui pèsent le plus (à poids égal, ordre inverse du titre, comme le prototype).
    const why = [...c.why].sort((a, b) => (b[0] - a[0]) || (a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0)).slice(0, 2).map(x => x[1])
    similar[c.kind].push(card(m, score, `Parce que tu as aimé ${why.join(' et ')}`))
  })
  for (const k of ['tv', 'movie'] as MediaKind[]) similar[k].sort((a, b) => b.score - a.score)

  const notExcluded = (s: Seen) => !excluded.has(keyOf(s.m.kind, s.m.id))
  const suite = seen
    .filter(s => s.cat === 'devoree' && s.new.length && s.n >= 6 && notExcluded(s))
    .sort((a, b) => (b.e * b.w + Math.min(b.n, 60) / 120) - (a.e * a.w + Math.min(a.n, 60) / 120))
  const coupee = seen
    .filter(s => (s.cat === 'coupee' || s.cat === 'partielle') && s.older.length && s.n >= 20 && notExcluded(s)
      && s.n / (s.m.seasons.filter(x => x.n <= s.max_seen).reduce((a, x) => a + x.eps, 0) || 1) >= 0.85)
    .sort((a, b) => b.n * b.w - a.n * a.w)
  const chance = seen
    .filter(s => (s.cat === 'essai' || s.cat === 'lachee tot') && TODAY - s.last > 365 && s.m.poster
      && !excludedGenre(s.m) && s.m.votes >= MIN_VOTES_CHANCE && notExcluded(s))
    .map(s => ({ s, k: contentScore(s.m) + (s.m.vote - 6) / 10 }))
    .sort((a, b) => b.k - a.k)
    .map(x => x.s)

  const rows: RecoRows = {
    suite: suite.slice(0, CAPS.suite).map(s =>
      card(s.m, s.e * s.w, `Tu avais tout vu jusqu'à la saison ${s.max_seen}`, newSeasonsLabel(s.new))),
    coupee: coupee.slice(0, CAPS.coupee).map(s =>
      card(s.m, s.n * s.w, `Tu as vu ${s.n} épisodes, puis plus rien après la saison ${s.max_seen}`,
        remainingLabel([...s.older, ...s.new]))),
    series: similar.tv.slice(0, CAPS.series),
    films: similar.movie.slice(0, CAPS.films),
    seconde_chance: chance.slice(0, CAPS.seconde_chance).map(s =>
      card(s.m, contentScore(s.m), `Tu l'avais essayée en ${yearOfDay(s.last)} (${s.n} épisode${s.n > 1 ? 's' : ''}), elle colle à tes goûts`)),
  }

  const categories: Record<string, number> = {}
  for (const s of seen) categories[s.cat] = (categories[s.cat] ?? 0) + 1
  const genres = [...AFF.entries()]
    .filter(([f]) => f.startsWith('g:') && (den.get(f) ?? 0) >= 2)
    .sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([f, v]) => [f.slice(2), round(v, 2)] as [string, number])

  return {
    date: today,
    stats: { lectures, series: byShow.size, films: films.size, retours: feedback.length, categories, genres_aimes: genres },
    rows,
  }
}

// ── À la une ─────────────────────────────────────────────────────────────────
// Trois cartes : la meilleure de `suite`, de `series` et de `films`, en préférant ce
// qui est disponible. Rotation quotidienne déterministe parmi les 5 premières de chaque
// famille, pour que la une change chaque jour sans changer à chaque rechargement.
export interface FeaturedCard extends RecoCard { family: FamilyId }

function hashStr(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) }
  return h >>> 0
}

export function pickFeatured(rows: RecoRows, dayKey: string, count = 3): FeaturedCard[] {
  const out: FeaturedCard[] = []
  const taken = new Set<string>()
  const pick = (fam: FamilyId) => {
    const pool = (rows[fam] ?? []).filter(c => !taken.has(keyOf(c.kind, c.tmdb_id))).slice(0, 5)
    if (!pool.length) return
    const avail = pool.filter(c => c.available)
    const choice = avail.length ? avail : pool
    const c = choice[hashStr(`${dayKey}|${fam}`) % choice.length]
    taken.add(keyOf(c.kind, c.tmdb_id))
    out.push({ ...c, family: fam })
  }
  for (const fam of ['suite', 'series', 'films'] as FamilyId[]) pick(fam)
  // Famille vide : on complète avec les autres, dans l'ordre de confiance.
  for (const fam of ['coupee', 'series', 'films', 'seconde_chance', 'suite'] as FamilyId[]) {
    if (out.length >= count) break
    pick(fam)
  }
  return out.slice(0, count)
}
