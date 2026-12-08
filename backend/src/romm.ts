// Client RomM (bibliothèque de jeux) : jeton par profil + appairage par code.
// Le jeton d'un profil n'est JAMAIS renvoyé au frontend ni écrit dans les logs.
import { db } from './db'
import { rommUrl } from './modules/romm'
const CLIENT_VERSION = '1.0.0'
// Scopes lecture seule : le Hub parcourt le catalogue, FrontStation gère les sauvegardes.
const SCOPES = ['me.read', 'roms.read', 'platforms.read', 'collections.read', 'assets.read']

export class RommError extends Error {
  constructor(public code: 'module_off' | 'not_linked' | 'token_expired' | 'romm_unreachable' | 'romm_http', public status: number, message?: string) {
    super(message ?? code)
  }
}

// ── Jeton du profil ──────────────────────────────────────────────────────────
interface Account { user_id: number; romm_username: string; access_token: string; expires_at: number | null }

export async function getAccount(userId: number): Promise<Account | null> {
  const { rows } = await db.execute({ sql: 'SELECT user_id, romm_username, access_token, expires_at FROM romm_accounts WHERE user_id = ?', args: [userId] })
  if (!rows.length) return null
  const r = rows[0] as any
  return { user_id: r.user_id, romm_username: r.romm_username, access_token: r.access_token, expires_at: r.expires_at != null ? Number(r.expires_at) : null }
}

// Vue publique d'un compte (sans jeton).
export async function accountInfo(userId: number): Promise<{ linked: boolean; username?: string; expires_at?: number | null; expired?: boolean }> {
  const a = await getAccount(userId)
  if (!a) return { linked: false }
  return { linked: true, username: a.romm_username, expires_at: a.expires_at, expired: a.expires_at != null && a.expires_at < Date.now() }
}

export async function unlinkAccount(userId: number): Promise<void> {
  await db.execute({ sql: 'DELETE FROM romm_accounts WHERE user_id = ?', args: [userId] })
}

// expires_at RomM : ISO 8601, ou epoch (secondes ou ms) selon la version.
function parseExpiry(v: unknown): number | null {
  if (v == null || v === '') return null
  if (typeof v === 'number') return v < 1e12 ? Math.round(v * 1000) : Math.round(v)
  const t = Date.parse(String(v))
  return Number.isFinite(t) ? t : null
}

// Adresse du serveur donnée dans Admin > Modules ; sans elle (ou module éteint), rien ne part.
export async function rommBase(): Promise<string> {
  const url = await rommUrl()
  if (!url) throw new RommError('module_off', 409, 'Le module RomM est éteint ou sans adresse (Admin > Modules)')
  return url
}

async function rawFetch(path: string, init: { method?: string; token?: string; body?: unknown; timeoutMs?: number } = {}): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': `HubMediaCenter/${CLIENT_VERSION}` }
  if (init.token) headers.Authorization = `Bearer ${init.token}`
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'
  const base = await rommBase()
  try {
    return await fetch(`${base}${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(init.timeoutMs ?? 15000),
    } as any)
  } catch (e: any) {
    throw new RommError('romm_unreachable', 502, `RomM injoignable (${e?.name === 'TimeoutError' ? 'délai dépassé' : 'erreur réseau'})`)
  }
}

// GET JSON authentifié avec le jeton du profil.
export async function rommGet(userId: number, path: string): Promise<any> {
  const acc = await getAccount(userId)
  if (!acc) throw new RommError('not_linked', 409, 'Aucun compte RomM associé à ce profil')
  if (acc.expires_at != null && acc.expires_at < Date.now()) throw new RommError('token_expired', 401, 'Le jeton RomM de ce profil a expiré : réassocie le compte')
  const r = await rawFetch(path, { token: acc.access_token })
  if (r.status === 401 || r.status === 403) throw new RommError('token_expired', 401, 'RomM a refusé le jeton de ce profil : réassocie le compte')
  if (!r.ok) throw new RommError('romm_http', 502, `RomM a répondu HTTP ${r.status}`)
  return r.json()
}

// Octets d'une ressource (jaquette) : publique d'abord, jeton du profil en repli.
export async function rommFetchAsset(path: string, token?: string): Promise<{ buf: Buffer; contentType: string } | null> {
  try {
    const r = await rawFetch(path, { token, timeoutMs: 15000 })
    if (!r.ok) return null
    return { buf: Buffer.from(await r.arrayBuffer()), contentType: r.headers.get('content-type') ?? 'image/jpeg' }
  } catch { return null }
}

// ── Appairage par code ───────────────────────────────────────────────────────
export interface Pairing {
  id: string
  user_id: number
  status: 'pending' | 'ok' | 'expired' | 'denied' | 'error'
  user_code: string
  verification_url: string
  expires_at: number
  interval: number
  username?: string
  error?: string
}
const pairings = new Map<string, Pairing & { device_code: string; timer?: NodeJS.Timeout }>()

export function getPairing(id: string): Pairing | null {
  const p = pairings.get(id)
  if (!p) return null
  const { device_code: _d, timer: _t, ...pub } = p
  return pub
}

export function cancelPairingsOf(userId: number): void {
  for (const [id, p] of pairings) {
    if (p.user_id === userId) { if (p.timer) clearTimeout(p.timer); pairings.delete(id) }
  }
}

export async function startPairing(userId: number, userName: string): Promise<Pairing> {
  cancelPairingsOf(userId)
  const r = await rawFetch('/api/auth/device/init', {
    method: 'POST',
    body: {
      client_device_identifier: `hub-mediacenter-user-${userId}`,
      name: `Hub MediaCenter (${userName})`.slice(0, 255),
      client: 'Hub MediaCenter',
      platform: 'server',
      client_version: CLIENT_VERSION,
      requested_scopes: SCOPES,
    },
  })
  if (!r.ok) throw new RommError('romm_http', 502, `RomM a refusé la demande d'appairage (HTTP ${r.status})`)
  const j: any = await r.json()
  if (!j?.device_code || !j?.user_code) throw new RommError('romm_http', 502, 'Réponse d\'appairage RomM inattendue')

  const path = String(j.verification_path_complete ?? j.verification_uri_complete ?? '')
  const verification_url = /^https?:\/\//.test(path) ? path : `${await rommBase()}${path.startsWith('/') ? '' : '/'}${path}`
  const id = `${userId}-${Date.now().toString(36)}`
  const p: Pairing & { device_code: string; timer?: NodeJS.Timeout } = {
    id, user_id: userId, status: 'pending',
    user_code: String(j.user_code),
    verification_url,
    expires_at: Date.now() + (Number(j.expires_in) || 600) * 1000,
    interval: Math.max(2, Number(j.interval) || 5),
    device_code: String(j.device_code),
  }
  pairings.set(id, p)
  schedulePoll(p, p.interval)
  return getPairing(id)!
}

// Sonde RomM en arrière-plan jusqu'à validation/expiration : l'appairage aboutit même
// si l'onglet qui l'a lancé est fermé entre-temps.
function schedulePoll(p: Pairing & { device_code: string; timer?: NodeJS.Timeout }, delaySec: number): void {
  p.timer = setTimeout(() => { void pollOnce(p) }, delaySec * 1000)
}

async function pollOnce(p: Pairing & { device_code: string; timer?: NodeJS.Timeout }): Promise<void> {
  if (!pairings.has(p.id)) return
  if (Date.now() > p.expires_at + 5000) { p.status = 'expired'; scheduleCleanup(p); return }
  try {
    const r = await rawFetch('/api/auth/device/token', { method: 'POST', body: { device_code: p.device_code } })
    if (r.ok) {
      const tok: any = await r.json()
      const token = String(tok?.access_token ?? '')
      if (!token) { p.status = 'error'; p.error = 'Jeton absent de la réponse RomM'; scheduleCleanup(p); return }
      const me = await rawFetch('/api/users/me', { token })
      if (!me.ok) { p.status = 'error'; p.error = `Lecture du profil RomM impossible (HTTP ${me.status})`; scheduleCleanup(p); return }
      const mj: any = await me.json()
      const username = String(mj?.username ?? '')
      if (!username) { p.status = 'error'; p.error = 'Pseudo RomM introuvable'; scheduleCleanup(p); return }
      const now = Date.now()
      await db.execute({
        sql: `INSERT INTO romm_accounts (user_id, romm_username, access_token, expires_at, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(user_id) DO UPDATE SET romm_username = excluded.romm_username, access_token = excluded.access_token,
                expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
        args: [p.user_id, username, token, parseExpiry(tok?.expires_at), now, now],
      })
      p.status = 'ok'; p.username = username
      console.log(`[romm] profil #${p.user_id} associé au compte RomM « ${username} »`)
      scheduleCleanup(p)
      return
    }
    let detail = ''
    try { detail = String(((await r.json()) as any)?.detail ?? '') } catch { /* corps non JSON */ }
    if (detail === 'authorization_pending') { schedulePoll(p, p.interval); return }
    if (detail === 'slow_down') { p.interval += 5; schedulePoll(p, p.interval); return }
    if (detail === 'expired_token') { p.status = 'expired'; scheduleCleanup(p); return }
    if (detail === 'access_denied') { p.status = 'denied'; scheduleCleanup(p); return }
    p.status = 'error'; p.error = detail || `HTTP ${r.status}`; scheduleCleanup(p)
  } catch (e: any) {
    // RomM momentanément injoignable : on réessaie tant que le code n'a pas expiré.
    if (e instanceof RommError) { schedulePoll(p, p.interval); return }
    p.status = 'error'; p.error = 'Erreur interne pendant l\'appairage'; scheduleCleanup(p)
  }
}

// Garde le résultat 10 min (le temps que l'interface le lise), puis oublie.
function scheduleCleanup(p: { id: string; timer?: NodeJS.Timeout }): void {
  p.timer = setTimeout(() => pairings.delete(p.id), 10 * 60 * 1000)
}
