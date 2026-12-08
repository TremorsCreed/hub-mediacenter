// Client TMDB du moteur « Pour toi ». Sans dépendance à la base : le cache est
// injecté (table tmdb_cache côté Hub, fichier ou mémoire côté script de contrôle).
//
// Clé v3 (paramètre api_key) ou jeton v4 (JWT, en Authorization: Bearer), comme
// artwork.ts. Les erreurs ne remontent jamais : un appel raté renvoie {} et le moteur
// fait sans ce titre, comme le prototype.

import type { TmdbFetch } from './engine'

export interface TmdbCache {
  get(key: string): Promise<any | undefined>
  /** ttlMs : durée de vie souhaitée pour cette entrée. */
  set(key: string, value: any, ttlMs: number): Promise<void>
}

const DAY = 24 * 60 * 60 * 1000
// Fiches : 14 jours. Recommandations : 3 jours (elles bougent plus vite).
export const TTL_DETAILS_MS = 14 * DAY
export const TTL_RECS_MS = 3 * DAY

export const ttlFor = (path: string) => (path.endsWith('/recommendations') ? TTL_RECS_MS : TTL_DETAILS_MS)

// Clé de cache : chemin + paramètres triés, même forme que le prototype
// (« /tv/1399?append_to_response=keywords »).
export function cacheKey(path: string, params: Record<string, string | number>): string {
  const qs = new URLSearchParams(Object.keys(params).sort().map(k => [k, String(params[k])] as [string, string]))
  return `${path}?${qs.toString()}`
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// Réduit une réponse aux seuls champs lus par le moteur : le cache en base reste petit
// (une fiche de série complète pèse plusieurs dizaines de Ko).
export function slimTmdb(path: string, d: any): any {
  if (!d || typeof d !== 'object') return {}
  if (path.endsWith('/recommendations')) {
    return { results: (d.results || []).map((r: any) => ({ id: r?.id })) }
  }
  const kw = d.keywords || {}
  return {
    id: d.id, name: d.name, title: d.title, poster_path: d.poster_path, backdrop_path: d.backdrop_path,
    genres: (d.genres || []).map((g: any) => ({ name: g?.name })),
    original_language: d.original_language,
    keywords: { results: (kw.results || kw.keywords || []).map((k: any) => ({ name: k?.name })) },
    vote_average: d.vote_average, vote_count: d.vote_count, overview: d.overview,
    first_air_date: d.first_air_date, release_date: d.release_date, type: d.type, status: d.status,
    seasons: Array.isArray(d.seasons)
      ? d.seasons.map((s: any) => ({ season_number: s?.season_number, episode_count: s?.episode_count, air_date: s?.air_date }))
      : undefined,
  }
}

export function makeTmdbFetch(key: string, cache?: TmdbCache, opts: { language?: string; timeoutMs?: number } = {}): TmdbFetch & { stats: { hits: number; calls: number; errors: number } } {
  const k = key.trim()
  const isJwt = k.startsWith('eyJ')
  const language = opts.language ?? 'fr-FR'
  const timeoutMs = opts.timeoutMs ?? 20000
  const stats = { hits: 0, calls: 0, errors: 0 }
  // Mémo du calcul en cours : deux sources peuvent demander la même fiche.
  const inflight = new Map<string, Promise<any>>()

  const fetchOnce = async (path: string, params: Record<string, string | number>): Promise<any> => {
    const ck = cacheKey(path, params)
    if (cache) {
      try {
        const hit = await cache.get(ck)
        if (hit !== undefined) { stats.hits++; return hit }
      } catch { /* cache indisponible : on va chercher */ }
    }
    const url = new URL(`https://api.themoviedb.org/3${path}`)
    for (const [p, v] of Object.entries(params)) url.searchParams.set(p, String(v))
    url.searchParams.set('language', language)
    if (!isJwt) url.searchParams.set('api_key', k)
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (isJwt) headers.Authorization = `Bearer ${k}`
    for (let attempt = 0; attempt < 4; attempt++) {
      stats.calls++
      try {
        const r = await fetch(url.toString(), { headers, signal: AbortSignal.timeout(timeoutMs) as any })
        if (r.ok) {
          const d = slimTmdb(path, await r.json())
          if (cache) { try { await cache.set(ck, d, ttlFor(path)) } catch { /* idem */ } }
          return d
        }
        // Titre inexistant : on le mémorise vide pour ne pas le redemander à chaque calcul.
        if (r.status === 404) {
          if (cache) { try { await cache.set(ck, {}, ttlFor(path)) } catch { /* idem */ } }
          return {}
        }
        if (r.status === 401) { stats.errors++; return {} }
        if (r.status === 429) {
          const ra = Number(r.headers.get('retry-after'))
          await sleep((Number.isFinite(ra) && ra > 0 ? ra : 2) * 1000)
          continue
        }
      } catch { /* réseau, délai dépassé : on retente */ }
      await sleep(1000 * (1 + attempt))
    }
    stats.errors++
    return {}
  }

  const fn = ((path: string, params: Record<string, string | number>) => {
    const ck = cacheKey(path, params)
    let p = inflight.get(ck)
    if (!p) { p = fetchOnce(path, params); inflight.set(ck, p) }
    return p
  }) as TmdbFetch & { stats: typeof stats }
  fn.stats = stats
  return fn
}
