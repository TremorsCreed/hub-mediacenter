// Client Jellyfin (remplace Plex depuis 2026-12, cf. note Obsidian
// « Jellyfin - Remplacement de Plex »).
//
// Rôle dans le Hub :
// - catalogue et « Reprendre » PAR UTILISATEUR Jellyfin (le profil Hub actif est
//   associé au compte Jellyfin du même nom ; Abel ne voit donc que ses médiathèques) ;
// - pilotage des TV : l'appli Jellyfin Android TV reçoit les ordres du serveur par
//   websocket (POST /Sessions/{id}/Playing, /Playing/{commande}). Piège : appli en
//   arrière-plan = session absente = 404. Le lanceur réveille donc l'appli avant.
//
// Compatibilité : côté Hub, la source garde l'identifiant historique `plex`
// (favoris, playlists, « vu », progression stockent app='plex' + ref_id). Un ref_id
// Jellyfin est un GUID de 32 caractères hexadécimaux, un ancien ratingKey Plex est
// numérique : les deux se distinguent sans ambiguïté (isJellyfinId).

import { db } from './db'

export const JF_PACKAGE = 'org.jellyfin.androidtv'

// Adresse et clé : d'abord celles saisies dans Admin > Identifiants (table
// jellyfin_config), sinon les variables de la stack (JELLYFIN_URL, JELLYFIN_API_KEY).
const ENV_URL = (process.env.JELLYFIN_URL || 'http://192.168.1.15:8096').replace(/\/+$/, '')
const ENV_KEY = process.env.JELLYFIN_API_KEY || ''
let JF_URL = ENV_URL
let JF_KEY = ENV_KEY
let jfSource: 'db' | 'env' | 'none' = ENV_KEY ? 'env' : 'none'

export function jellyfinConfigured(): boolean { return !!JF_KEY }
export function jellyfinUrl(): string { return JF_URL }

export const cleanJellyfinUrl = (u: string) => u.trim().replace(/\/+$/, '')

// (Re)charge la configuration active. Appelée au démarrage et après chaque changement.
export async function loadJellyfinConfig(): Promise<void> {
  let row: any = null
  try {
    const { rows } = await db.execute('SELECT url, api_key FROM jellyfin_config WHERE id = 1')
    row = rows[0]
  } catch {}
  const dbKey = String(row?.api_key || '')
  const dbUrl = cleanJellyfinUrl(String(row?.url || ''))
  if (dbKey) { JF_KEY = dbKey; JF_URL = dbUrl || ENV_URL; jfSource = 'db' }
  else { JF_KEY = ENV_KEY; JF_URL = ENV_URL; jfSource = ENV_KEY ? 'env' : 'none' }
  usersCache = null
}

// État affiché dans l'admin. La clé n'est jamais renvoyée, seulement ses 4 derniers caractères.
export function jellyfinConfigInfo() {
  return {
    url: JF_URL,
    has_key: !!JF_KEY,
    key_hint: JF_KEY ? JF_KEY.slice(-4) : '',
    source: jfSource,
    env_available: !!ENV_KEY,
  }
}

// Essaie une adresse et une clé sans rien enregistrer (valeurs vides = celles en service).
export async function testJellyfin(url?: string, key?: string): Promise<{ ok: boolean; message: string; version?: string; server_name?: string }> {
  const u = cleanJellyfinUrl(url || '') || JF_URL
  const k = (key || '').trim() || JF_KEY
  if (!/^https?:\/\//i.test(u)) return { ok: false, message: 'Adresse invalide : elle doit commencer par http:// ou https://' }
  if (!k) return { ok: false, message: 'Aucune clé à tester' }
  try {
    const r = await fetch(`${u}/System/Info`, {
      headers: { Authorization: `MediaBrowser Token="${k}"`, Accept: 'application/json' },
      signal: AbortSignal.timeout(6000) as any,
    })
    if (r.status === 401 || r.status === 403) return { ok: false, message: 'Clé refusée par Jellyfin' }
    if (!r.ok) return { ok: false, message: `Jellyfin répond ${r.status}` }
    const info = await r.json() as any
    if (!info?.Version) return { ok: false, message: 'Ce serveur ne ressemble pas à un Jellyfin' }
    return { ok: true, message: `${info.ServerName || 'Jellyfin'}, version ${info.Version}`, version: info.Version, server_name: info.ServerName }
  } catch {
    return { ok: false, message: `${u} ne répond pas` }
  }
}

export function isJellyfinId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{32}$/i.test(id)
}

const authHeader = () => ({ Authorization: `MediaBrowser Token="${JF_KEY}"` })

export class JellyfinError extends Error {
  constructor(public status: number, msg: string) { super(msg) }
}

// Appel JSON à l'API Jellyfin. 204 → null.
export async function jf<T = any>(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
  if (!JF_KEY) throw new JellyfinError(503, 'clé Jellyfin absente')
  const { timeoutMs = 10000, ...rest } = init
  const r = await fetch(`${JF_URL}${path}`, {
    ...rest,
    headers: { ...authHeader(), Accept: 'application/json', ...(rest.headers || {}) },
    signal: AbortSignal.timeout(timeoutMs) as any,
  })
  if (!r.ok) throw new JellyfinError(r.status, `jellyfin ${rest.method || 'GET'} ${path.split('?')[0]} → ${r.status}`)
  if (r.status === 204) return null as T
  const txt = await r.text()
  return (txt ? JSON.parse(txt) : null) as T
}

// Image brute (proxy /api/jellyfin/image).
export async function jfImage(path: string): Promise<Response> {
  return fetch(`${JF_URL}${path}`, { headers: authHeader(), signal: AbortSignal.timeout(15000) as any })
}

// ── Utilisateurs ──────────────────────────────────────────────────────────────

interface JfUser { Id: string; Name: string; Policy?: { IsAdministrator?: boolean } }
let usersCache: { at: number; users: JfUser[] } | null = null

export async function jfUsers(): Promise<JfUser[]> {
  if (usersCache && Date.now() - usersCache.at < 5 * 60 * 1000) return usersCache.users
  const users = await jf<JfUser[]>('/Users')
  usersCache = { at: Date.now(), users }
  return users
}

const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase()

// Compte Jellyfin du profil Hub actif : même nom (sans casse ni accents), sinon le
// compte administrateur (profil « Admin » du Hub, ou appel sans profil).
export async function jfUserIdForHubUser(hubUserId: number | null | undefined): Promise<string> {
  const users = await jfUsers()
  if (hubUserId != null) {
    const { rows } = await db.execute({ sql: 'SELECT name FROM users WHERE id = ?', args: [hubUserId] })
    const name = (rows[0] as any)?.name as string | undefined
    if (name) {
      const hit = users.find(u => norm(u.Name) === norm(name))
      if (hit) return hit.Id
    }
  }
  const adminName = process.env.JELLYFIN_ADMIN_USER
  const admin = (adminName && users.find(u => norm(u.Name) === norm(adminName)))
    || users.find(u => u.Policy?.IsAdministrator) || users[0]
  if (!admin) throw new JellyfinError(503, 'aucun utilisateur Jellyfin')
  return admin.Id
}

// Compte Jellyfin de chaque profil Hub, pour l'admin : `matched` = un compte porte le
// même nom ; sinon le profil se rabat sur le compte administrateur (`name`).
export async function jfAccountMap(): Promise<{ user_id: number; name: string | null; matched: boolean }[]> {
  const users = await jfUsers()
  const adminName = process.env.JELLYFIN_ADMIN_USER
  const fallback = (adminName && users.find(u => norm(u.Name) === norm(adminName)))
    || users.find(u => u.Policy?.IsAdministrator) || users[0]
  const { rows } = await db.execute('SELECT id, name FROM users')
  return rows.map((r: any) => {
    const hit = users.find(u => norm(u.Name) === norm(String(r.name)))
    return { user_id: Number(r.id), name: (hit ?? fallback)?.Name ?? null, matched: !!hit }
  })
}

// ── Sessions (pilotage des TV) ────────────────────────────────────────────────

export interface JfSession {
  Id: string
  UserId?: string
  UserName?: string
  Client?: string
  DeviceName?: string
  RemoteEndPoint?: string
  SupportsRemoteControl?: boolean
  SupportsMediaControl?: boolean
  LastActivityDate?: string
  NowPlayingItem?: { Id: string; Name?: string; Type?: string; RunTimeTicks?: number; SeriesName?: string }
  PlayState?: { PositionTicks?: number; IsPaused?: boolean; CanSeek?: boolean }
}

// Session pilotable de l'appareil d'IP donnée (la plus récente s'il y en a plusieurs).
// RemoteEndPoint vaut l'IP LAN du client (le serveur est sur le même réseau).
export async function jfSessionForIp(ip: string): Promise<JfSession | null> {
  const sessions = await jf<JfSession[]>('/Sessions?activeWithinSeconds=900', { timeoutMs: 5000 })
  const mine = (sessions || []).filter(s =>
    (s.RemoteEndPoint || '').replace(/^::ffff:/, '').split(':')[0] === ip && (s.SupportsMediaControl || s.SupportsRemoteControl))
  if (!mine.length) return null
  mine.sort((a, b) => Date.parse(b.LastActivityDate || '') - Date.parse(a.LastActivityDate || ''))
  return mine[0]
}

// Ordre de lecture (PlayNow). Renvoie le code HTTP (204 attendu, 404 = session partie).
export async function jfPlayOnSession(sessionId: string, itemIds: string[], startMs = 0): Promise<number> {
  const qs = new URLSearchParams({ playCommand: 'PlayNow', itemIds: itemIds.join(',') })
  if (startMs > 0) qs.set('startPositionTicks', String(Math.round(startMs) * 10000))
  const r = await fetch(`${JF_URL}/Sessions/${sessionId}/Playing?${qs}`, {
    method: 'POST', headers: authHeader(), signal: AbortSignal.timeout(8000) as any,
  })
  return r.status
}

// Commandes de lecture : Pause, Unpause, PlayPause, Stop, Seek, NextTrack, PreviousTrack.
export async function jfPlaystate(sessionId: string, command: string, seekMs?: number): Promise<boolean> {
  const qs = seekMs != null ? `?seekPositionTicks=${Math.round(seekMs) * 10000}` : ''
  const r = await fetch(`${JF_URL}/Sessions/${sessionId}/Playing/${command}${qs}`, {
    method: 'POST', headers: authHeader(), signal: AbortSignal.timeout(6000) as any,
  })
  return r.ok
}

// ── Éléments ──────────────────────────────────────────────────────────────────

export const ticksToMs = (t: unknown) => (typeof t === 'number' && t > 0 ? Math.round(t / 10000) : 0)

// Chemin d'image relatif (servi par /api/jellyfin/image). On garde des chemins
// commençant par /Items/ : c'est ce qui les distingue des anciens chemins Plex
// (/library/...) partout où le front choisit le bon proxy.
export function jfPrimary(it: any): string | undefined {
  if (it?.ImageTags?.Primary) return `/Items/${it.Id}/Images/Primary`
  if (it?.SeriesId && it?.SeriesPrimaryImageTag) return `/Items/${it.SeriesId}/Images/Primary`
  if (it?.AlbumId && it?.AlbumPrimaryImageTag) return `/Items/${it.AlbumId}/Images/Primary`
  return undefined
}
export function jfSeriesPoster(it: any): string | undefined {
  if (it?.SeriesId && it?.SeriesPrimaryImageTag) return `/Items/${it.SeriesId}/Images/Primary`
  return jfPrimary(it)
}
export function jfBackdrop(it: any): string | undefined {
  if (it?.BackdropImageTags?.length) return `/Items/${it.Id}/Images/Backdrop`
  if (it?.ParentBackdropItemId && it?.ParentBackdropImageTags?.length) return `/Items/${it.ParentBackdropItemId}/Images/Backdrop`
  return undefined
}

export async function jfItem(userId: string, id: string, fields = 'Overview,Genres,People,Studios,Taglines,ProviderIds,ProductionLocations'): Promise<any> {
  return jf(`/Users/${userId}/Items/${id}?Fields=${fields}`)
}

// Position/durée de plusieurs éléments pour un utilisateur (un seul appel).
export async function jfProgress(userId: string, ids: string[]): Promise<Record<string, { viewOffset: number; duration: number }>> {
  const out: Record<string, { viewOffset: number; duration: number }> = {}
  const uniq = [...new Set(ids.filter(isJellyfinId))]
  if (!uniq.length) return out
  try {
    const d = await jf<any>(`/Users/${userId}/Items?Ids=${uniq.join(',')}&EnableImages=false`, { timeoutMs: 5000 })
    for (const it of d?.Items ?? []) {
      out[it.Id] = { viewOffset: ticksToMs(it.UserData?.PlaybackPositionTicks), duration: ticksToMs(it.RunTimeTicks) }
    }
  } catch { /* best-effort */ }
  return out
}

// ── Anciens identifiants Plex (favoris, playlists, « Reprendre » d'avant la bascule) ──
// On lit l'élément sur le serveur Plex (encore allumé quelques semaines), puis on le
// retrouve dans Jellyfin : par titre + identifiants externes (TMDB/IMDB/TVDB), ou par
// série + saison + épisode. Résultat mis en cache en mémoire.
const legacyCache = new Map<string, string | null>()

function plexGuids(m: any): { tmdb?: string; imdb?: string; tvdb?: string } {
  const out: { tmdb?: string; imdb?: string; tvdb?: string } = {}
  for (const g of m?.Guid ?? []) {
    const id = String(g.id || '')
    const mm = id.match(/^(tmdb|imdb|tvdb):\/\/(.+)$/)
    if (mm) (out as any)[mm[1]] = mm[2]
  }
  return out
}

function providerMatch(it: any, ids: { tmdb?: string; imdb?: string; tvdb?: string }): boolean {
  const p = it?.ProviderIds || {}
  return !!((ids.tmdb && p.Tmdb === ids.tmdb) || (ids.imdb && p.Imdb === ids.imdb) || (ids.tvdb && p.Tvdb === ids.tvdb))
}

// Index « identifiant externe → élément » de tout un type (le filtre AnyProviderIdEquals
// de l'API est ignoré par ce serveur). Utile quand le titre diffère (titre français
// dans Jellyfin, anglais dans Plex). Construit à la demande, gardé 1 h.
const providerIndex = new Map<string, { at: number; map: Map<string, string> }>()
async function byProviderId(userId: string, type: 'Movie' | 'Series', ids: { tmdb?: string; imdb?: string; tvdb?: string }): Promise<string | null> {
  const key = `${userId}:${type}`
  let idx = providerIndex.get(key)
  if (!idx || Date.now() - idx.at > 60 * 60 * 1000) {
    const d = await jf<any>(`/Users/${userId}/Items?Recursive=true&IncludeItemTypes=${type}&Fields=ProviderIds&EnableImages=false&EnableUserData=false`, { timeoutMs: 60000 })
    const map = new Map<string, string>()
    for (const it of d?.Items ?? []) {
      const p = it.ProviderIds || {}
      if (p.Tmdb) map.set(`tmdb:${p.Tmdb}`, it.Id)
      if (p.Imdb) map.set(`imdb:${p.Imdb}`, it.Id)
      if (p.Tvdb) map.set(`tvdb:${p.Tvdb}`, it.Id)
    }
    idx = { at: Date.now(), map }
    providerIndex.set(key, idx)
  }
  return (ids.tmdb && idx.map.get(`tmdb:${ids.tmdb}`)) || (ids.imdb && idx.map.get(`imdb:${ids.imdb}`))
    || (ids.tvdb && idx.map.get(`tvdb:${ids.tvdb}`)) || null
}

async function findByTitle(userId: string, type: 'Movie' | 'Series', title: string, year: number | undefined,
  ids: { tmdb?: string; imdb?: string; tvdb?: string }): Promise<any | null> {
  const d = await jf<any>(`/Users/${userId}/Items?Recursive=true&IncludeItemTypes=${type}&SearchTerm=${encodeURIComponent(title)}&Fields=ProviderIds&Limit=30`)
  const items: any[] = d?.Items ?? []
  const hit = items.find(it => providerMatch(it, ids))
    ?? items.find(it => norm(it.Name) === norm(title) && (!year || !it.ProductionYear || Math.abs(it.ProductionYear - year) <= 1))
  if (hit) return hit
  const id = (ids.tmdb || ids.imdb || ids.tvdb) ? await byProviderId(userId, type, ids) : null
  return id ? { Id: id } : null
}

export async function mapLegacyPlexId(ratingKey: string, hubUserId: number | null): Promise<string | null> {
  if (legacyCache.has(ratingKey)) return legacyCache.get(ratingKey)!
  let result: string | null = null
  try {
    // Lecture seule des métadonnées : fonctionne aussi quand le compte Plex est en veille.
    const { rows } = await db.execute("SELECT COALESCE(NULLIF(auth_token, ''), parked_token) AS auth_token, server_url FROM plex_config WHERE id = 1")
    const cfg = rows[0] as any
    if (!cfg?.auth_token || !cfg?.server_url) return null
    const r = await fetch(`${cfg.server_url}/library/metadata/${ratingKey}?includeGuids=1&X-Plex-Token=${cfg.auth_token}`,
      { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) as any })
    if (!r.ok) return null
    const m = (await r.json() as any)?.MediaContainer?.Metadata?.[0]
    if (!m) return null
    const userId = await jfUserIdForHubUser(hubUserId)
    if (m.type === 'movie') {
      result = (await findByTitle(userId, 'Movie', m.title, m.year, plexGuids(m)))?.Id ?? null
    } else if (m.type === 'show') {
      result = (await findByTitle(userId, 'Series', m.title, m.year, plexGuids(m)))?.Id ?? null
    } else if (m.type === 'episode') {
      // Identifiants de la série (grand-parent) puis épisode par saison + numéro.
      let showIds: { tmdb?: string; imdb?: string; tvdb?: string } = {}
      try {
        const sr = await fetch(`${cfg.server_url}/library/metadata/${m.grandparentRatingKey}?includeGuids=1&X-Plex-Token=${cfg.auth_token}`,
          { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) as any })
        if (sr.ok) showIds = plexGuids((await sr.json() as any)?.MediaContainer?.Metadata?.[0])
      } catch { /* titre seul */ }
      const show = await findByTitle(userId, 'Series', m.grandparentTitle, undefined, showIds)
      if (show) {
        const eps = await jf<any>(`/Shows/${show.Id}/Episodes?userId=${userId}&season=${m.parentIndex}`)
        result = (eps?.Items ?? []).find((e: any) => e.IndexNumber === m.index)?.Id ?? null
      }
    }
  } catch (e) {
    console.warn(`[jellyfin] correspondance Plex ${ratingKey} impossible: ${(e as Error).message}`)
    return null
  }
  legacyCache.set(ratingKey, result)
  console.log(`[jellyfin] ancien Plex ${ratingKey} → ${result ?? 'introuvable'}`)
  return result
}
