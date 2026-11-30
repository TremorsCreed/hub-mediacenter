// Résolution de jaquette de repli. Beaucoup de médias arrivent sans image : une
// MediaSession Android n'expose souvent qu'un content:// injoignable depuis le Hub
// (Crunchyroll), et une lecture démarrée hors du Hub n'a aucun poster associé. Plutôt
// qu'un rectangle noir, on retrouve l'affiche à partir du seul titre.
//
// Trois niveaux, du plus fiable au plus générique :
//   1. déduction directe (miniature YouTube dérivable de l'identifiant vidéo) ;
//   2. recherche TMDB (films/séries/animes), si une clé API est configurée ;
//   3. vignette générée localement (dégradé déterministe + titre), jamais de trou.
//
// Tout passe par un cache en base : TMDB est lent à l'échelle d'un rendu de dashboard,
// et surtout on mémorise les échecs pour ne pas retaper l'API à chaque affichage.
import { db } from './db'

// Clé v3 (query ?api_key=) ou jeton v4 (JWT, en Authorization: Bearer), sous l'un ou
// l'autre nom de variable : on accepte ce que TMDB donne sans se poser la question.
const TMDB_KEY = (process.env.TMDB_API_KEY || process.env.TMDB_API_TOKEN || '').trim()
const TMDB_IS_JWT = TMDB_KEY.startsWith('eyJ')
export const tmdbConfigured = (): boolean => TMDB_KEY.length > 0

const POSTER_BASE = 'https://image.tmdb.org/t/p/w500'
const BACKDROP_BASE = 'https://image.tmdb.org/t/p/w780'

// Un succès est quasi immuable (une affiche ne change pas) ; un échec se retente au bout
// de quelques jours, le temps qu'un titre mal orthographié entre dans TMDB.
const TTL_HIT_MS = 30 * 24 * 60 * 60 * 1000
const TTL_MISS_MS = 3 * 24 * 60 * 60 * 1000

export interface Artwork {
  poster?: string
  backdrop?: string
  source: 'youtube' | 'tmdb' | 'none'
  tmdb_id?: number
}

// ── Normalisation du titre ───────────────────────────────────────────────────
// Les titres qui arrivent ici sont sales : préfixe de langue IPTV (« FR - »), suffixe
// d'épisode (« · S1E4 »), année entre parenthèses, extension de fichier. On les nettoie
// avant d'interroger TMDB, sinon la recherche ne trouve rien.
export function cleanTitle(raw: string): string {
  let t = (raw || '').trim()
  t = t.replace(/\.[a-z0-9]{2,4}$/i, '')                       // extension de fichier
  t = t.replace(/^\s*(?:[A-Z]{2,3}|VF|VOSTFR|MULTI)\s*[-:|]\s*/i, '') // préfixe de langue IPTV
  t = t.replace(/\s*[·\-|]\s*S\d{1,2}\s*E\d{1,3}.*$/i, '')     // « · S1E4 … »
  t = t.replace(/\s*S\d{1,2}\s*E\d{1,3}.*$/i, '')              // « S01E04 … »
  t = t.replace(/\s*\((?:19|20)\d{2}\)\s*$/, '')               // « (2024) » final
  t = t.replace(/\s*[\[(](?:1080p|720p|4k|hd|fhd|uhd|vf|vostfr|multi)[\])].*$/i, '')
  t = t.replace(/\s{2,}/g, ' ').trim()
  return t
}

// Clé de cache : titre nettoyé, sans accents ni ponctuation. Deux écritures du même
// titre (« Pokemon » / « Pokémon ») partagent ainsi la même entrée.
function searchKey(title: string, kindHint: string): string {
  const base = cleanTitle(title)
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
  return `${kindHint}|${base}`
}

// ── Miniature YouTube ────────────────────────────────────────────────────────
// Déductible sans appel réseau dès qu'on connaît l'identifiant de la vidéo. L'agent ne
// remonte pas encore MEDIA_ID / MEDIA_URI, d'où le point d'accroche ici plutôt qu'une
// dépendance dure : le jour où ces champs arrivent, les cartes YouTube s'illustrent.
export function youtubeId(mediaId?: string | null, mediaUri?: string | null): string | null {
  for (const raw of [mediaUri, mediaId]) {
    if (!raw) continue
    const s = String(raw)
    const m = s.match(/(?:v=|\/vi?\/|youtu\.be\/|\/embed\/|\/shorts\/)([A-Za-z0-9_-]{11})/)
    if (m) return m[1]
    if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s
  }
  return null
}

// ── Recherche TMDB ───────────────────────────────────────────────────────────
async function tmdbSearch(query: string, kindHint: string): Promise<Artwork | null> {
  if (!TMDB_KEY) return null
  // search/multi couvre films, séries et animes d'un coup : on ne sait pas toujours à
  // quel type on a affaire (un titre de MediaSession ne le dit pas).
  const path = 'search/multi'
  const url = new URL(`https://api.themoviedb.org/3/${path}`)
  url.searchParams.set('query', query)
  url.searchParams.set('language', 'fr-FR')
  url.searchParams.set('include_adult', 'false')
  if (!TMDB_IS_JWT) url.searchParams.set('api_key', TMDB_KEY)
  try {
    const r = await fetch(url.toString(), {
      headers: TMDB_IS_JWT ? { Authorization: `Bearer ${TMDB_KEY}`, Accept: 'application/json' } : { Accept: 'application/json' },
      signal: AbortSignal.timeout(6000) as any,
    })
    if (!r.ok) return null
    const j: any = await r.json()
    const results: any[] = Array.isArray(j?.results) ? j.results : []
    // Un indice de type (série / film) venant de l'appelant départage les homonymes ;
    // sinon on prend le premier résultat illustré, TMDB trie déjà par popularité.
    const wanted = kindHint === 'series' ? 'tv' : kindHint === 'movie' ? 'movie' : null
    const usable = results.filter(x => x?.media_type !== 'person' && (x?.poster_path || x?.backdrop_path))
    const best = (wanted ? usable.find(x => x.media_type === wanted) : null) ?? usable[0]
    if (!best) return null
    return {
      poster: best.poster_path ? POSTER_BASE + best.poster_path : undefined,
      backdrop: best.backdrop_path ? BACKDROP_BASE + best.backdrop_path : undefined,
      source: 'tmdb',
      tmdb_id: typeof best.id === 'number' ? best.id : undefined,
    }
  } catch {
    return null
  }
}

// ── Point d'entrée ───────────────────────────────────────────────────────────
export interface ResolveInput {
  title?: string | null
  /** 'movie' | 'series' | '' — indice de type, affine le choix parmi les résultats TMDB. */
  kind?: string | null
  /** Application source : certaines (youtube, spotify) ne sont pas des œuvres TMDB. */
  app?: string | null
  media_id?: string | null
  media_uri?: string | null
}

export async function resolveArtwork(input: ResolveInput): Promise<Artwork> {
  const none: Artwork = { source: 'none' }
  const yt = youtubeId(input.media_id, input.media_uri)
  if (yt) return { poster: `https://i.ytimg.com/vi/${yt}/hqdefault.jpg`, backdrop: `https://i.ytimg.com/vi/${yt}/maxresdefault.jpg`, source: 'youtube' }

  const title = cleanTitle(input.title || '')
  if (!title || title.length < 2) return none
  // Un titre de vidéo YouTube ou de morceau Spotify n'est pas une œuvre du catalogue
  // TMDB : chercher quand même ramènerait un film sans rapport, pire qu'une vignette
  // générée. Pour ces sources on va directement au repli local.
  const app = (input.app || '').toLowerCase()
  if (app === 'youtube' || app === 'spotify') return none

  const kindHint = input.kind === 'series' || input.kind === 'show' || input.kind === 'tv' ? 'series'
    : input.kind === 'movie' || input.kind === 'vod' ? 'movie' : ''
  const key = searchKey(title, kindHint)
  const now = Date.now()

  try {
    const { rows } = await db.execute({
      sql: 'SELECT poster, backdrop, source, tmdb_id, found, checked_at FROM artwork_cache WHERE search_key = ?',
      args: [key],
    })
    const hit = rows[0] as any | undefined
    if (hit) {
      const age = now - Number(hit.checked_at || 0)
      const fresh = hit.found ? age < TTL_HIT_MS : age < TTL_MISS_MS
      if (fresh) {
        if (!hit.found) return none
        return { poster: hit.poster || undefined, backdrop: hit.backdrop || undefined, source: (hit.source as any) || 'tmdb', tmdb_id: hit.tmdb_id ?? undefined }
      }
    }
  } catch { /* le cache est un confort, pas une dépendance */ }

  // Sans clé API, on ne note rien en cache : le jour où TMDB_API_KEY est renseignée,
  // tous les titres doivent être réessayés, pas condamnés par un échec mis en cache.
  if (!TMDB_KEY) return none

  const found = await tmdbSearch(title, kindHint)
  try {
    await db.execute({
      sql: `INSERT INTO artwork_cache (search_key, query, poster, backdrop, source, tmdb_id, found, checked_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(search_key) DO UPDATE SET
              query = excluded.query, poster = excluded.poster, backdrop = excluded.backdrop,
              source = excluded.source, tmdb_id = excluded.tmdb_id,
              found = excluded.found, checked_at = excluded.checked_at`,
      args: [key, title, found?.poster ?? null, found?.backdrop ?? null, found?.source ?? 'none',
             found?.tmdb_id ?? null, found ? 1 : 0, now],
    })
  } catch { /* idem */ }
  return found ?? none
}

// ── Repli local : vignette générée ───────────────────────────────────────────
// Quand rien ne résout, on produit une image présentable plutôt qu'un carré gris :
// dégradé déterministe (même titre = toujours la même couleur, l'œil s'y repère) et
// titre lisible. En SVG : net à toute taille, quelques centaines d'octets, zéro
// dépendance d'encodage côté serveur.
function hashOf(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) }
  return Math.abs(h)
}

export function placeholderHue(title: string): number {
  return hashOf(title || 'hub') % 360
}

function escapeXml(s: string): string {
  return s.replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c] as string))
}

export function placeholderSvg(rawTitle: string, width = 500, height = 750): string {
  const title = cleanTitle(rawTitle || '') || 'Sans titre'
  const hue = placeholderHue(title)
  const h2 = (hue + 42) % 360
  // Le texte est coupé en lignes de ~16 caractères sur les espaces (pas de mesure de
  // fonte côté serveur) et plafonné à 3 lignes.
  const words = title.split(/\s+/)
  const lines: string[] = []
  let cur = ''
  for (const w of words) {
    if (!cur) { cur = w }
    else if ((cur + ' ' + w).length <= 16) { cur += ' ' + w }
    else { lines.push(cur); cur = w }
    if (lines.length === 3) break
  }
  if (cur && lines.length < 3) lines.push(cur)
  if (!lines.length) lines.push(title.slice(0, 16))
  const fs = Math.round(width / 11)
  const lh = Math.round(fs * 1.25)
  const y0 = Math.round(height / 2) - Math.round(((lines.length - 1) * lh) / 2)
  const tspans = lines.map((l, i) =>
    `<tspan x="50%" y="${y0 + i * lh}">${escapeXml(l.length > 18 ? l.slice(0, 17) + '…' : l)}</tspan>`).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="hsl(${hue} 55% 32%)"/>
      <stop offset="100%" stop-color="hsl(${h2} 48% 13%)"/>
    </linearGradient>
    <radialGradient id="v" cx="50%" cy="38%" r="75%">
      <stop offset="0%" stop-color="hsl(${hue} 70% 55%)" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="hsl(${hue} 70% 20%)" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="100%" height="100%" fill="url(#g)"/>
  <rect width="100%" height="100%" fill="url(#v)"/>
  <text font-family="Inter, Segoe UI, system-ui, sans-serif" font-size="${fs}" font-weight="700"
        fill="#ffffff" fill-opacity="0.92" text-anchor="middle" dominant-baseline="middle">${tspans}</text>
</svg>`
}
