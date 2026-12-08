// Import de l'historique Netflix d'un profil (CSV « Activité de visionnage » :
// colonnes Title, Date). Portage des scripts du prototype (hub-reco-profils :
// parse.py, tmdb.py, map_eps.py) :
//  1. découpe des titres Netflix (« Série: Saison 1: Titre de l'épisode ») ;
//  2. rapprochement TMDB (série ou film) ;
//  3. épisode exact par son titre, son numéro, un titre approchant, sinon le
//     premier épisode libre de la saison (visionnage linéaire).
// Le résultat alimente watch_history (source 'netflix', « Pour toi ») et, si le
// profil est lié à Trakt, son historique Trakt (seulement les lignes nouvelles,
// pour qu'un second import ne crée pas de doublons).

import { db } from '../db'
import { insertHistory, invalidate, type HistRow } from './service'
import { traktFetch, getTraktAccessToken } from '../routes/traktAuth'
import { isJwtKey, tmdbKey } from '../tmdbKey'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// ── Suivi des imports en cours (un par profil, en mémoire) ───────────────────
export interface ImportJob {
  status: 'running' | 'done' | 'error'
  phase: string
  done: number
  total: number
  started_at: number
  result?: ImportResult
  error?: string
}
export interface ImportResult {
  rows: number
  matched: number
  unmatched: number
  unmatched_titles: string[]
  movies: number
  episodes: number
  hub_added: number
  fresh_sample?: HistRow[]
  trakt?: { linked: boolean; added_movies: number; added_episodes: number; not_found: number; error?: string }
}
const jobs = new Map<number, ImportJob>()
export const netflixJob = (userId: number) => jobs.get(userId) ?? null

// ── 1. Lecture du CSV ────────────────────────────────────────────────────────
function parseCsv(text: string): string[][] {
  const out: string[][] = []
  let row: string[] = [], cell = '', q = false
  const s = text.replace(/^﻿/, '')
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++ } else q = false }
      else cell += c
    } else if (c === '"') q = true
    else if (c === ',') { row.push(cell); cell = '' }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++
      row.push(cell); cell = ''
      if (row.some(x => x !== '')) out.push(row)
      row = []
    } else cell += c
  }
  row.push(cell)
  if (row.some(x => x !== '')) out.push(row)
  return out
}

// Date Netflix selon la langue du compte : 12/7/26 (M/J/AA) ou 07/12/2026 (J/M/AAAA).
// L'ordre se déduit de l'ensemble du fichier (un jour > 12 tranche).
function dateParser(raw: string[]): (d: string) => string | null {
  let dmy = false, mdy = false
  for (const d of raw) {
    const p = d.split(/[/.-]/).map(Number)
    if (p.length !== 3) continue
    if (p[0] > 12) dmy = true
    if (p[1] > 12) mdy = true
  }
  const dayFirst = dmy && !mdy
  return (d: string) => {
    if (/^\d{4}-\d{2}-\d{2}/.test(d)) return d.slice(0, 10)
    const p = d.split(/[/.-]/).map(Number)
    if (p.length !== 3 || p.some(n => !Number.isFinite(n))) return null
    let [a, b, y] = p
    if (y < 100) y += 2000
    const [m, day] = dayFirst ? [b, a] : [a, b]
    if (m < 1 || m > 12 || day < 1 || day > 31) return null
    return `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  }
}

interface Item { kind: 'movie' | 'tv' | 'unsure'; show: string; season: string; ep: string; date: string; raw: string }

const SEP = /(?<! ): /
const SEASON = /^(Saison|Season|Partie|Part|Volume|Livre|Book|Chapitre|Série|Tome|Collection|Mini-série|Série limitée|Limited Series)\b/i
const EPWORD = /^(Épisode|Episode|Pilote|Pilot|Chapitre|Chapter|Partie|Part)\b/i

export function parseNetflix(text: string): { items: Item[]; dropped: number } {
  const rows = parseCsv(text)
  if (!rows.length) throw new Error('Fichier vide.')
  const head = rows[0].map(h => h.trim().toLowerCase())
  const ti = head.indexOf('title'), di = head.indexOf('date')
  if (ti < 0 || di < 0) throw new Error("Ce n'est pas un export Netflix : colonnes « Title » et « Date » attendues.")
  const body = rows.slice(1)
  const toDate = dateParser(body.map(r => r[di] ?? ''))
  const clean: [string, string][] = []
  let dropped = 0
  for (const r of body) {
    const t = (r[ti] ?? '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim()
    const d = toDate((r[di] ?? '').trim())
    if (!t || t.startsWith(':') || !d) { dropped++; continue }
    clean.push([t, d])
  }
  const prefixTitles = new Map<string, Set<string>>()
  for (const [t] of clean) {
    const p = t.split(SEP)
    if (p.length > 1) { if (!prefixTitles.has(p[0])) prefixTitles.set(p[0], new Set()); prefixTitles.get(p[0])!.add(t) }
  }
  const items: Item[] = clean.map(([t, d]) => {
    const p = t.split(SEP)
    if (p.length > 1) {
      if (SEASON.test(p[1])) return { kind: 'tv', show: p[0].trim(), season: p[1].split(' : ')[0], ep: p.slice(2).join(': ') || p[1], date: d, raw: t }
      if ((prefixTitles.get(p[0])?.size ?? 0) >= 2 || EPWORD.test(p[1])) return { kind: 'tv', show: p[0].trim(), season: '', ep: p.slice(1).join(': '), date: d, raw: t }
      return { kind: 'unsure', show: p[0].trim(), season: '', ep: p.slice(1).join(': '), date: d, raw: t }
    }
    return { kind: 'movie', show: t, season: '', ep: '', date: d, raw: t }
  })
  return { items, dropped }
}

// ── 2. TMDB ──────────────────────────────────────────────────────────────────
const norm = (s: string | null | undefined) =>
  (s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

async function tmdb(path: string, params: Record<string, string> = {}): Promise<any> {
  const url = new URL(`https://api.themoviedb.org/3${path}`)
  url.searchParams.set('language', 'fr-FR')
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
  const TMDB_KEY = await tmdbKey()
  const jwt = isJwtKey(TMDB_KEY)
  if (!jwt) url.searchParams.set('api_key', TMDB_KEY)
  for (let a = 0; a < 4; a++) {
    try {
      const r = await fetch(url, { headers: jwt ? { Authorization: `Bearer ${TMDB_KEY}` } : {}, signal: AbortSignal.timeout(20000) as any })
      if (r.status === 429) { await sleep(1500 * (a + 1)); continue }
      if (!r.ok) return {}
      return await r.json()
    } catch { await sleep(1000 * (a + 1)) }
  }
  return {}
}

// Exécute fn sur chaque élément, `n` à la fois, en comptant l'avancement.
async function pool<T, R>(list: T[], n: number, fn: (x: T) => Promise<R>, tick?: () => void): Promise<R[]> {
  const out: R[] = new Array(list.length)
  let i = 0
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => {
    while (i < list.length) { const k = i++; out[k] = await fn(list[k]); tick?.() }
  }))
  return out
}

type Match = { kind: 'tv' | 'movie'; id: number; exact: boolean } | null

// Choix du titre TMDB. Nom identique (titre ou titre original) : parmi les homonymes
// déjà sortis au premier visionnage, le plus connu (nombre de votes TMDB).
// Sinon, un nom approchant n'est retenu que s'il ressemble vraiment au titre Netflix
// (« Love » ne doit pas devenir « The Love Boat ») et qu'il était sorti à cette date.
async function search(kind: 'tv' | 'movie', title: string, firstWatch: string): Promise<Match> {
  const res: any[] = (await tmdb(`/search/${kind}`, { query: title, include_adult: 'false' })).results || []
  const n = norm(title)
  const keys = kind === 'tv' ? ['name', 'original_name'] : ['title', 'original_title']
  const dateOf = (r: any) => String((kind === 'tv' ? r.first_air_date : r.release_date) || '')
  const limit = firstWatch ? addDays(firstWatch, 365) : '9999' // marge : dates de sortie locales tardives
  const released = (r: any) => !dateOf(r) || dateOf(r) <= limit
  const exact = res.filter(r => keys.some(k => norm(r[k]) === n))
  if (exact.length) {
    const ok = exact.filter(released).sort((a, b) => (b.vote_count ?? 0) - (a.vote_count ?? 0))
    return { kind, id: (ok[0] ?? exact[0]).id, exact: true }
  }
  let best: any = null, score = 0
  for (const r of res.slice(0, 5)) {
    if (!released(r)) continue
    const sc = Math.max(...keys.map(k => similarity(n, norm(r[k]))))
    if (sc > score) { score = sc; best = r }
  }
  return best && score >= 0.75 ? { kind, id: best.id, exact: false } : null
}

function addDays(d: string, days: number): string {
  const t = Date.parse(`${d}T00:00:00Z`)
  return Number.isFinite(t) ? new Date(t + days * 86400000).toISOString().slice(0, 10) : '9999'
}

export async function resolve(it: Item, firstWatch = ''): Promise<Match> {
  if (it.kind === 'tv') return search('tv', it.show, firstWatch)
  if (it.kind === 'movie') {
    const m = await search('movie', it.show, firstWatch)
    if (m?.exact) return m
    const t = await search('tv', it.show, firstWatch)
    return t?.exact ? t : m
  }
  const t = await search('tv', it.show, firstWatch)
  if (t?.exact) return t
  let m: Match = null
  for (const q of [it.raw.replace(/: /g, ' : '), it.show]) { m = await search('movie', q, firstWatch); if (m?.exact) return m }
  return t ?? m
}

// ── 3. Épisodes ──────────────────────────────────────────────────────────────
function similarity(a: string, b: string): number {
  // Ratio type difflib : 2 * plus longue sous-suite commune / longueurs.
  if (!a || !b) return 0
  const m = a.length, n = b.length
  let prev = new Array(n + 1).fill(0)
  for (let i = 1; i <= m; i++) {
    const cur = new Array(n + 1).fill(0)
    for (let j = 1; j <= n; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1])
    prev = cur
  }
  return (2 * prev[n]) / (m + n)
}
const snum = (s: string) => { const m = /(\d+)/.exec(s || ''); return m ? Number(m[1]) : null }

type Seasons = Map<number, [number, string][]>

async function seasonsOf(id: number, cited: Set<number>): Promise<Seasons> {
  const d = await tmdb(`/tv/${id}`)
  let nums: number[] = (d.seasons || []).map((s: any) => s.season_number).filter((n: number) => n > 0)
  if (nums.length > 25) nums = nums.filter(n => cited.has(n)) // séries fleuves : saisons citées seulement
  const out: Seasons = new Map()
  for (const n of nums) {
    const s = await tmdb(`/tv/${id}/season/${n}`)
    out.set(n, (s.episodes || []).map((e: any) => [e.episode_number, norm(e.name)] as [number, string]))
  }
  return out
}

function mapEpisodes(id: number, list: Item[], S: Seasons): HistRow[] {
  const used = new Set<string>()
  const key = (s: number, e: number) => `${s}:${e}`
  const out: HistRow[] = []
  const at = (d: string) => Date.parse(`${d}T20:00:00Z`)
  const pending: [Item, number | null][] = []
  for (const it of [...list].sort((a, b) => a.date.localeCompare(b.date))) {
    const sn = it.season ? snum(it.season) : null
    const en = norm(it.ep)
    let hit: [number, number] | null = null
    const cand = [...(sn != null && S.has(sn) ? [sn] : []), ...[...S.keys()].filter(n => n !== sn)]
    for (const n of cand) {
      const f = S.get(n)!.find(([num, name]) => name && name === en && !used.has(key(n, num)))
      if (f) { hit = [n, f[0]]; break }
    }
    if (!hit) {
      const m = /^(?:episode|chapitre|chapter|partie|part) (\d+)$/.exec(en)
      const s = sn ?? 1
      if (m && S.get(s)?.some(([num]) => num === Number(m[1])) && !used.has(key(s, Number(m[1])))) hit = [s, Number(m[1])]
    }
    if (!hit && sn != null && S.has(sn)) {
      let best = 0, num: number | null = null
      for (const [k, name] of S.get(sn)!) {
        if (!name || used.has(key(sn, k))) continue
        const r = similarity(en, name)
        if (r > best) { best = r; num = k }
      }
      if (best >= 0.82 && num != null) hit = [sn, num]
    }
    if (hit) { used.add(key(...hit)); out.push({ kind: 'episode', tmdb_id: id, season: hit[0], episode: hit[1], watched_at: at(it.date) }) }
    else pending.push([it, sn])
  }
  for (const [it, sn] of pending) {
    const order = [...(sn != null && S.has(sn) ? [sn] : []), ...[...S.keys()].sort((a, b) => a - b).filter(n => n !== sn)]
    for (const n of order) {
      const free = S.get(n)!.find(([num]) => !used.has(key(n, num)))
      if (free) { used.add(key(n, free[0])); out.push({ kind: 'episode', tmdb_id: id, season: n, episode: free[0], watched_at: at(it.date) }); break }
    }
  }
  return out
}

// ── 4. Trakt ─────────────────────────────────────────────────────────────────
async function pushTrakt(userId: number, rows: HistRow[]): Promise<NonNullable<ImportResult['trakt']>> {
  const res = { linked: true, added_movies: 0, added_episodes: 0, not_found: 0 } as NonNullable<ImportResult['trakt']>
  if (!(await getTraktAccessToken(userId))) return { linked: false, added_movies: 0, added_episodes: 0, not_found: 0 }
  const iso = (ms: number) => new Date(ms).toISOString()
  const batches: any[] = []
  const eps = rows.filter(r => r.kind === 'episode')
  for (let i = 0; i < eps.length; i += 200) {
    const shows = new Map<number, Map<number, any[]>>()
    for (const e of eps.slice(i, i + 200)) {
      if (!shows.has(e.tmdb_id)) shows.set(e.tmdb_id, new Map())
      const s = shows.get(e.tmdb_id)!
      if (!s.has(e.season)) s.set(e.season, [])
      s.get(e.season)!.push({ number: e.episode, watched_at: iso(e.watched_at) })
    }
    batches.push({ shows: [...shows].map(([id, s]) => ({ ids: { tmdb: id }, seasons: [...s].map(([number, episodes]) => ({ number, episodes })) })) })
  }
  const movies = rows.filter(r => r.kind === 'movie').map(m => ({ ids: { tmdb: m.tmdb_id }, watched_at: iso(m.watched_at) }))
  for (let i = 0; i < movies.length; i += 200) batches.push({ movies: movies.slice(i, i + 200) })
  for (const b of batches) {
    let r: Response | null = null
    for (let a = 0; a < 5; a++) {
      r = await traktFetch(userId, '/sync/history', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) })
      if (r.status !== 429) break
      await sleep((Number(r.headers.get('retry-after')) || 2) * 1000 + 500)
    }
    if (!r || !r.ok) { res.error = `Trakt a répondu ${r?.status ?? '?'}`; break }
    const d: any = await r.json()
    res.added_movies += d.added?.movies ?? 0
    res.added_episodes += d.added?.episodes ?? 0
    res.not_found += (d.not_found?.movies?.length ?? 0) + (d.not_found?.shows?.length ?? 0) + (d.not_found?.episodes?.length ?? 0)
    await sleep(1100)
  }
  return res
}

// ── Orchestration ────────────────────────────────────────────────────────────
// dryRun : tout le rapprochement, sans écrire en base ni envoyer à Trakt (contrôle).
export async function startNetflixImport(userId: number, csv: string, opts: { dryRun?: boolean } = {}): Promise<ImportJob> {
  if (jobs.get(userId)?.status === 'running') return jobs.get(userId)!
  if (!(await tmdbKey())) throw new Error("TMDB n'est pas configuré : saisis la clé TMDB dans Admin > Identifiants.")
  // Relu après l'attente : deux demandes simultanées ne lancent qu'un import.
  const cur = jobs.get(userId)
  if (cur?.status === 'running') return cur
  const { items, dropped } = parseNetflix(csv) // erreurs de format remontées tout de suite
  if (!items.length) throw new Error('Aucune lecture trouvée dans le fichier.')
  const job: ImportJob = { status: 'running', phase: 'Recherche des titres', done: 0, total: 0, started_at: Date.now() }
  jobs.set(userId, job)
  run(userId, items, dropped, job, !!opts.dryRun).catch(e => { job.status = 'error'; job.error = (e as Error).message })
  return job
}

async function run(userId: number, items: Item[], dropped: number, job: ImportJob, dryRun = false): Promise<void> {
  // Titres uniques à rapprocher.
  const keyOf = (i: Item) => `${i.kind}|${i.show}|${i.kind === 'unsure' ? i.raw : ''}`
  const uniq = new Map<string, Item>()
  const first = new Map<string, string>() // premier visionnage de chaque titre
  for (const i of items) {
    const k = keyOf(i)
    if (!uniq.has(k)) uniq.set(k, i)
    if (!first.has(k) || i.date < first.get(k)!) first.set(k, i.date)
  }
  const keys = [...uniq.keys()]
  job.total = keys.length
  const matches = await pool(keys, 8, k => resolve(uniq.get(k)!, first.get(k)), () => job.done++)
  const byKey = new Map(keys.map((k, i) => [k, matches[i]]))

  const rows: HistRow[] = []
  const shows = new Map<number, Item[]>()
  const unmatched = new Set<string>()
  let matched = 0
  for (const i of items) {
    const m = byKey.get(keyOf(i))
    if (!m) { unmatched.add(i.show); continue }
    matched++
    if (m.kind === 'movie') rows.push({ kind: 'movie', tmdb_id: m.id, season: 0, episode: 0, watched_at: Date.parse(`${i.date}T20:00:00Z`) })
    else { if (!shows.has(m.id)) shows.set(m.id, []); shows.get(m.id)!.push(i) }
  }

  job.phase = 'Rapprochement des épisodes'; job.done = 0; job.total = shows.size
  const showIds = [...shows.keys()]
  const eps = await pool(showIds, 6, async id => {
    const list = shows.get(id)!
    const cited = new Set(list.map(i => snum(i.season) ?? 1))
    return mapEpisodes(id, list, await seasonsOf(id, cited))
  }, () => job.done++)
  for (const e of eps) rows.push(...e)

  // Lignes déjà présentes : ni réinsérées, ni renvoyées à Trakt.
  job.phase = 'Enregistrement'; job.done = 0; job.total = 0
  const { rows: existing } = await db.execute({ sql: 'SELECT kind, tmdb_id, season, episode FROM watch_history WHERE user_id = ?', args: [userId] })
  const have = new Set(existing.map((r: any) => `${r.kind}|${r.tmdb_id}|${r.season}|${r.episode}`))
  const seen = new Set<string>()
  const fresh = rows.filter(r => {
    const k = `${r.kind}|${r.tmdb_id}|${r.season}|${r.episode}`
    if (have.has(k) || seen.has(k)) return false
    seen.add(k); return true
  })
  const hubAdded = dryRun ? fresh.length : await insertHistory(userId, 'netflix', rows)
  if (!dryRun) await invalidate(userId)

  let trakt: ImportResult['trakt']
  if (dryRun) {
    trakt = { linked: !!(await getTraktAccessToken(userId).catch(() => null)), added_movies: fresh.filter(r => r.kind === 'movie').length, added_episodes: fresh.filter(r => r.kind === 'episode').length, not_found: 0 }
  } else if (fresh.length) {
    job.phase = 'Envoi vers Trakt'
    try { trakt = await pushTrakt(userId, fresh) } catch (e) { trakt = { linked: true, added_movies: 0, added_episodes: 0, not_found: 0, error: (e as Error).message } }
  } else {
    trakt = { linked: !!(await getTraktAccessToken(userId).catch(() => null)), added_movies: 0, added_episodes: 0, not_found: 0 }
  }

  job.result = {
    rows: items.length + dropped,
    matched,
    unmatched: items.length - matched,
    unmatched_titles: [...unmatched].slice(0, 30),
    movies: rows.filter(r => r.kind === 'movie').length,
    episodes: rows.filter(r => r.kind === 'episode').length,
    hub_added: hubAdded,
    trakt,
    ...(dryRun ? { fresh_sample: fresh.slice(0, 80) } : {}),
  }
  job.status = 'done'; job.phase = 'Terminé'
  console.log(`[netflix] import profil ${userId} : ${matched}/${items.length} rapprochées, +${hubAdded} historique Hub, Trakt +${trakt?.added_episodes ?? 0} ép. +${trakt?.added_movies ?? 0} films`)
}
