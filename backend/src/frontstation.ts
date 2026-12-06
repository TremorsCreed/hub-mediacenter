// État des parties lancées par FrontStation (Shield, PC) : en mémoire, comme mediaStates.
// - `sessions` : la partie courante par appareil (alimente le bandeau « lecture en cours »)
// - `requests` : historique des demandes de lancement (`req`) pour que l'interface
//   affiche « Lancement… », « En jeu » ou l'erreur.
import dgram from 'node:dgram'

export type GameState = 'sent' | 'starting' | 'playing' | 'ended' | 'error'

export interface GameSession {
  device_id: string
  req: string
  state: 'starting' | 'playing'
  joueur: string
  rom_id: number | null
  name: string
  platform: string
  cover_path: string
  host: boolean
  machine: string
  os: string
  ra_cmd_port: number
  started_at: number
  updated_at: number
}

export interface GameRequest {
  req: string
  device_id: string
  profile_id: number | null
  rom_id: number
  mode: 'solo' | 'host'
  state: GameState
  name: string
  platform: string
  cover_path: string
  message: string
  minutes: number | null
  created_at: number
  updated_at: number
}

const sessions = new Map<string, GameSession>()
const requests = new Map<string, GameRequest>()

const REQ_TTL_MS = 24 * 3600 * 1000
const REQ_MAX = 300
// Une demande restée sans nouvelle de FrontStation est déclarée en échec.
const NO_ANSWER_MS = 90 * 1000
// Une partie sans nouvelle depuis longtemps (FrontStation tuée, appareil éteint) est oubliée,
// sinon le bandeau resterait bloqué sur « En jeu ».
const STALE_SESSION_MS = 12 * 3600 * 1000

function prune(): void {
  const now = Date.now()
  for (const [k, r] of requests) {
    if (now - r.updated_at > REQ_TTL_MS) requests.delete(k)
  }
  if (requests.size > REQ_MAX) {
    const old = [...requests.values()].sort((a, b) => a.updated_at - b.updated_at).slice(0, requests.size - REQ_MAX)
    for (const r of old) requests.delete(r.req)
  }
}

export function getSession(deviceId: string): GameSession | null {
  const s = sessions.get(deviceId)
  if (!s) return null
  if (Date.now() - s.updated_at > STALE_SESSION_MS) { sessions.delete(deviceId); return null }
  return s
}

export function getAllSessions(): GameSession[] {
  return [...sessions.keys()].map(getSession).filter((s): s is GameSession => !!s)
}

export function getRequest(req: string): GameRequest | null {
  const r = requests.get(req)
  if (!r) return null
  // Lancement sans réponse : on tranche à la lecture plutôt que de garder « Lancement… » à vie.
  if (r.state === 'sent' && Date.now() - r.created_at > NO_ANSWER_MS) {
    r.state = 'error'
    r.message = 'FrontStation n\'a pas répondu (est-elle installée et ouverte sur cet appareil ?)'
    r.updated_at = Date.now()
    const s = sessions.get(r.device_id)
    if (s && s.req === r.req && s.state === 'starting') sessions.delete(r.device_id)
  }
  return r
}

// Enregistre une demande de lancement et pose une partie provisoire (« Lancement… »)
// pour que le bandeau réagisse tout de suite, avant le premier message de FrontStation.
export function registerRequest(r: Omit<GameRequest, 'state' | 'message' | 'minutes' | 'created_at' | 'updated_at'>, joueur: string): GameRequest {
  prune()
  const now = Date.now()
  const full: GameRequest = { ...r, state: 'sent', message: '', minutes: null, created_at: now, updated_at: now }
  requests.set(r.req, full)
  sessions.set(r.device_id, {
    device_id: r.device_id, req: r.req, state: 'starting', joueur, rom_id: r.rom_id, name: r.name,
    platform: r.platform, cover_path: r.cover_path, host: r.mode === 'host', machine: '', os: '',
    ra_cmd_port: 55355, started_at: now, updated_at: now,
  })
  return full
}

export function failRequest(req: string, message: string): void {
  const r = requests.get(req)
  if (!r) return
  r.state = 'error'; r.message = message; r.updated_at = Date.now()
  const s = sessions.get(r.device_id)
  if (s && s.req === req) sessions.delete(r.device_id)
}

export interface SessionUpdate {
  state: 'starting' | 'playing' | 'ended' | 'error'
  req: string
  joueur: string
  rom_id: number | null
  name: string
  platform: string
  cover_path: string
  server: string
  machine: string
  os: string
  host: boolean
  message: string
  minutes: number | null
  ra_cmd_port: number
}

// Applique un message de FrontStation. Retourne vrai à la première bascule en « playing »
// d'une partie (pour que l'appelant l'inscrive à l'historique).
export function applyUpdate(deviceId: string, u: SessionUpdate): { firstPlaying: boolean } {
  prune()
  const now = Date.now()
  const key = u.req || `manual-${deviceId}`
  const cur = sessions.get(deviceId)
  const sameGame = !!cur && cur.req === key
  let r = u.req ? requests.get(u.req) : undefined
  // Demande non créée par le Hub (lien lancé à la main, tests, Zaparoo plus tard) : on la suit aussi.
  if (u.req && !r) {
    r = {
      req: u.req, device_id: deviceId, profile_id: null, rom_id: u.rom_id ?? 0, mode: u.host ? 'host' : 'solo',
      state: 'sent', name: u.name, platform: u.platform, cover_path: u.cover_path, message: '', minutes: null,
      created_at: now, updated_at: now,
    }
    requests.set(u.req, r)
  }
  let firstPlaying = false

  if (u.state === 'ended' || u.state === 'error') {
    if (r) {
      r.state = u.state
      r.message = u.message
      r.minutes = u.minutes
      r.updated_at = now
      if (u.name) r.name = u.name
    }
    // Une fin tardive d'une ancienne partie ne doit pas effacer la partie en cours.
    if (sameGame) sessions.delete(deviceId)
    return { firstPlaying }
  }

  // starting / playing
  if (r) {
    if (r.state !== 'playing' && u.state === 'playing') firstPlaying = true
    r.state = u.state
    r.updated_at = now
    if (u.name) r.name = u.name
    if (u.platform) r.platform = u.platform
    if (u.cover_path) r.cover_path = u.cover_path
  } else if (!sameGame && u.state === 'playing') {
    firstPlaying = true
  } else if (sameGame && cur!.state !== 'playing' && u.state === 'playing') {
    firstPlaying = true
  }
  sessions.set(deviceId, {
    device_id: deviceId,
    req: key,
    state: u.state,
    joueur: u.joueur || cur?.joueur || '',
    rom_id: u.rom_id ?? cur?.rom_id ?? null,
    name: u.name || cur?.name || '',
    platform: u.platform || cur?.platform || '',
    cover_path: u.cover_path || cur?.cover_path || '',
    host: u.host,
    machine: u.machine || cur?.machine || '',
    os: u.os || cur?.os || '',
    ra_cmd_port: u.ra_cmd_port || cur?.ra_cmd_port || 55355,
    started_at: sameGame ? cur!.started_at : now,
    updated_at: now,
  })
  return { firstPlaying }
}

// Datagramme UDP « QUIT » vers la commande réseau de RetroArch (port 55355 par défaut).
// Pas de réponse attendue : RetroArch n'en renvoie pas pour QUIT.
export function sendQuit(ip: string, port = 55355): Promise<void> {
  return new Promise((resolve, reject) => {
    const type = ip.includes(':') ? 'udp6' : 'udp4'
    const sock = dgram.createSocket(type)
    let done = false
    const finish = (err?: Error) => {
      if (done) return
      done = true
      try { sock.close() } catch { /* déjà fermé */ }
      err ? reject(err) : resolve()
    }
    sock.once('error', e => finish(e))
    sock.send(Buffer.from('QUIT'), port, ip, e => finish(e ?? undefined))
    setTimeout(() => finish(new Error('délai dépassé')), 3000)
  })
}

// Quit via l'agent PC (WebSocket) : attend sa réponse `frontstation_quit_result`.
const quitWaiters = new Map<string, (r: { ok: boolean; detail: string }) => void>()

export function resolveQuit(requestId: string | null, r: { ok: boolean; detail: string }): void {
  if (!requestId) return
  const w = quitWaiters.get(requestId)
  if (w) { quitWaiters.delete(requestId); w(r) }
}

export function waitQuit(requestId: string, timeoutMs = 4000): Promise<{ ok: boolean; detail: string }> {
  return new Promise(resolve => {
    const t = setTimeout(() => { quitWaiters.delete(requestId); resolve({ ok: false, detail: "l'agent PC n'a pas répondu" }) }, timeoutMs)
    quitWaiters.set(requestId, r => { clearTimeout(t); resolve(r) })
  })
}
