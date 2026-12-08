import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'crypto'
import type { Request, Response, NextFunction } from 'express'

// ── Hash de PIN (scrypt, format "salt:hash" en hex) ──────────────────────────
export function hashPin(pin: string): string {
  const salt = randomBytes(16)
  const hash = scryptSync(pin, salt, 32)
  return `${salt.toString('hex')}:${hash.toString('hex')}`
}

export function verifyPin(pin: string, stored: string | null | undefined): boolean {
  if (!stored || !stored.includes(':')) return false
  const [saltHex, hashHex] = stored.split(':')
  try {
    const salt = Buffer.from(saltHex, 'hex')
    const expected = Buffer.from(hashHex, 'hex')
    const actual = scryptSync(pin, salt, expected.length)
    return timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

// ── Tokens admin de session ──────────────────────────────────────────────────
// Gardés en mémoire pour une vérification synchrone, et doublés en base (table
// admin_sessions, empreinte SHA-256 seulement) pour survivre à un redéploiement.
const ADMIN_TOKEN_TTL_MS = 8 * 60 * 60 * 1000 // 8h
const adminTokens = new Map<string, number>() // empreinte du token -> expiration

const tokenHash = (token: string): string => createHash('sha256').update(token).digest('hex')

// Persistance branchée par index.ts une fois la base prête (auth.ts ne dépend pas de db.ts).
interface AdminSessionStore {
  save(hash: string, expiresAt: number): Promise<void>
  remove(hash: string): Promise<void>
}
let sessionStore: AdminSessionStore | null = null

export function restoreAdminSessions(rows: { token_hash: string; expires_at: number }[], store: AdminSessionStore): void {
  sessionStore = store
  const now = Date.now()
  for (const r of rows) if (Number(r.expires_at) > now) adminTokens.set(String(r.token_hash), Number(r.expires_at))
}

export function issueAdminToken(): string {
  const token = randomBytes(24).toString('hex')
  const hash = tokenHash(token)
  const exp = Date.now() + ADMIN_TOKEN_TTL_MS
  adminTokens.set(hash, exp)
  sessionStore?.save(hash, exp).catch(() => {})
  return token
}

export function isValidAdminToken(token: string | undefined): boolean {
  if (!token) return false
  const hash = tokenHash(token)
  const exp = adminTokens.get(hash)
  if (!exp) return false
  if (Date.now() > exp) {
    adminTokens.delete(hash)
    sessionStore?.remove(hash).catch(() => {})
    return false
  }
  return true
}

export function revokeAdminToken(token: string | undefined): void {
  if (!token) return
  const hash = tokenHash(token)
  adminTokens.delete(hash)
  sessionStore?.remove(hash).catch(() => {})
}

// ── Frein sur les essais de PIN ──────────────────────────────────────────────
// Par client : 5 échecs, puis blocage de 1 min, doublé à chaque nouvel échec (15 min max).
// Global : 20 échecs en 10 min bloquent tout le monde 5 min, pour qu'un client qui
// change d'adresse ne puisse pas balayer les 10 000 PIN à 4 chiffres.
const PIN_FREE_TRIES = 5
const PIN_LOCK_BASE_MS = 60_000
const PIN_LOCK_MAX_MS = 15 * 60_000
const PIN_FORGET_MS = 30 * 60_000
const PIN_GLOBAL_MAX = 20
const PIN_GLOBAL_WINDOW_MS = 10 * 60_000
const PIN_GLOBAL_LOCK_MS = 5 * 60_000
const pinFails = new Map<string, { fails: number; until: number; last: number }>()
let globalFails: number[] = []
let globalUntil = 0

export function pinClientKey(req: Request): string {
  return `${req.socket.remoteAddress ?? '?'}|${req.header('x-real-ip') ?? ''}`
}

// Secondes à attendre avant le prochain essai (0 = essai autorisé).
export function pinRetryAfter(key: string, now = Date.now()): number {
  const until = Math.max(globalUntil, pinFails.get(key)?.until ?? 0)
  return until > now ? Math.ceil((until - now) / 1000) : 0
}

export function recordPinFailure(key: string, now = Date.now()): void {
  for (const [k, v] of pinFails) if (now - v.last > PIN_FORGET_MS) pinFails.delete(k)
  const e = pinFails.get(key) ?? { fails: 0, until: 0, last: now }
  e.fails += 1
  e.last = now
  if (e.fails >= PIN_FREE_TRIES) e.until = now + Math.min(PIN_LOCK_BASE_MS * 2 ** (e.fails - PIN_FREE_TRIES), PIN_LOCK_MAX_MS)
  pinFails.set(key, e)
  globalFails = globalFails.filter(t => now - t < PIN_GLOBAL_WINDOW_MS)
  globalFails.push(now)
  if (globalFails.length >= PIN_GLOBAL_MAX) { globalUntil = now + PIN_GLOBAL_LOCK_MS; globalFails = [] }
}

export function recordPinSuccess(key: string): void {
  pinFails.delete(key)
}

// ── Middlewares ──────────────────────────────────────────────────────────────
// Attache l'id du profil courant (sélection façon Netflix, pas d'auth forte).
export function attachUser(req: Request, _res: Response, next: NextFunction): void {
  const raw = req.header('X-User-Id')
  const id = raw ? parseInt(raw, 10) : NaN
  ;(req as any).userId = Number.isFinite(id) ? id : null
  next()
}

// Exige un token admin valide (émis après vérification du PIN).
export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const token = req.header('X-Admin-Token') ?? undefined
  if (!isValidAdminToken(token)) {
    res.status(403).json({ error: 'admin_required' })
    return
  }
  next()
}
