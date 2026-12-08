import { db } from './db'

// Clé TMDB du Hub (« Pour toi », affiches de repli, import Netflix).
// Source : credential « tmdb » (Admin > Credentials), sinon l'environnement
// TMDB_API_KEY / TMDB_API_TOKEN de la stack.
// Clé v3 (paramètre api_key) ou jeton v4 (JWT, en Authorization: Bearer) : on accepte
// ce que TMDB donne sans se poser la question.

export type TmdbKeySource = 'credential' | 'env' | 'none'
export interface TmdbKeyInfo { key: string; source: TmdbKeySource }

const ENV_KEY = (process.env.TMDB_API_KEY || process.env.TMDB_API_TOKEN || '').trim()

// Les affiches appellent la clé à chaque résolution : on garde la lecture en mémoire
// quelques secondes. Une saisie dans l'interface vide ce cache (invalidateTmdbKey),
// la clé est donc relue sans redémarrer le backend.
const CACHE_MS = 30_000
let cached: { info: TmdbKeyInfo; at: number } | null = null

export function invalidateTmdbKey(): void { cached = null }

export const isJwtKey = (key: string): boolean => key.startsWith('eyJ')

export async function tmdbKeyInfo(): Promise<TmdbKeyInfo> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.info
  let info: TmdbKeyInfo = ENV_KEY ? { key: ENV_KEY, source: 'env' } : { key: '', source: 'none' }
  try {
    const { rows } = await db.execute("SELECT data FROM credentials WHERE type = 'tmdb' ORDER BY id LIMIT 1")
    if (rows.length) {
      const data = JSON.parse((rows[0] as any).data as string)
      const key = typeof data.api_key === 'string' ? data.api_key.trim() : ''
      if (key) info = { key, source: 'credential' }
    }
  } catch { /* base indisponible : on garde la clé d'environnement, sans la mémoriser */
    return info
  }
  cached = { info, at: Date.now() }
  return info
}

export async function tmdbKey(): Promise<string> {
  return (await tmdbKeyInfo()).key
}

// Ce que l'interface a le droit de voir d'une clé : son type et ses 4 derniers
// caractères, jamais la clé elle-même.
export function maskTmdbKey(key: string): { has_key: boolean; key_kind: 'v3' | 'v4' | null; key_hint: string } {
  const k = (key || '').trim()
  if (!k) return { has_key: false, key_kind: null, key_hint: '' }
  return { has_key: true, key_kind: isJwtKey(k) ? 'v4' : 'v3', key_hint: k.slice(-4) }
}

// Vérifie une clé auprès de TMDB : /configuration répond 200 avec une clé v3 comme
// avec un jeton v4, 401 sinon.
export async function checkTmdbKey(key: string): Promise<'ok' | 'invalid' | 'unreachable'> {
  const k = (key || '').trim()
  if (!k) return 'invalid'
  const jwt = isJwtKey(k)
  const url = new URL('https://api.themoviedb.org/3/configuration')
  if (!jwt) url.searchParams.set('api_key', k)
  try {
    const r = await fetch(url.toString(), {
      headers: jwt ? { Authorization: `Bearer ${k}`, Accept: 'application/json' } : { Accept: 'application/json' },
      signal: AbortSignal.timeout(10000) as any,
    })
    if (r.ok) return 'ok'
    return r.status === 401 || r.status === 403 ? 'invalid' : 'unreachable'
  } catch { return 'unreachable' }
}
