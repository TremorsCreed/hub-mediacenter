import { db } from './db'
import { traktFetch } from './routes/traktAuth'
import { jf, jellyfinConfigured, type JfSession } from './jellyfin'

// ── Scrobbling Trakt ─────────────────────────────────────────────────────────
// On interroge périodiquement les sessions du serveur (source de vérité) et on pousse
// start/pause/stop vers Trakt pour le profil qui regarde. 100% backend, aucun
// changement agent. Gaté : no-op si le profil n'a pas lié de compte Trakt (un compte
// Trakt par profil du Hub, table trakt_accounts).
// - Jellyfin (depuis 2026-12) : le profil = celui qui porte le même nom que le compte
//   Jellyfin connecté sur la session (David, Jess...), quel que soit l'appareil.
// - Plex (gardé tant que le serveur Plex vit) : profil = dernier lanceur sur l'appareil.
// IPTV non couvert ici (pas d'ID fiable) — à ajouter plus tard via recherche par titre.

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

interface ActiveScrobble { ratingKey: string; action: 'start' | 'pause'; progress: number; userId: number; meta: any }
const active = new Map<string, ActiveScrobble>() // clé = device_id

async function plexConfig(): Promise<{ auth_token: string; server_url: string } | null> {
  const { rows } = await db.execute('SELECT auth_token, server_url FROM plex_config WHERE id = 1')
  const c = rows[0] as any
  return c?.auth_token && c?.server_url ? c : null
}

async function deviceForIp(ip: string): Promise<string | null> {
  const { rows } = await db.execute({ sql: 'SELECT id FROM devices WHERE ip = ?', args: [ip] })
  return (rows[0] as any)?.id ?? null
}

// Profil qui regarde sur ce device : le plus récent à avoir lancé une lecture (historique).
async function userForDevice(deviceId: string): Promise<number | null> {
  const { rows } = await db.execute({
    sql: 'SELECT user_id FROM playback_history WHERE device_id = ? AND user_id IS NOT NULL ORDER BY started_at DESC LIMIT 1',
    args: [deviceId],
  })
  const u = (rows[0] as any)?.user_id
  return u != null ? Number(u) : null
}

async function hasTrakt(userId: number): Promise<boolean> {
  const { rows } = await db.execute({ sql: 'SELECT 1 FROM trakt_accounts WHERE user_id = ?', args: [userId] })
  return rows.length > 0
}

async function getPlexMeta(rk: string): Promise<any | null> {
  const cfg = await plexConfig()
  if (!cfg) return null
  try {
    const r = await fetch(`${cfg.server_url}/library/metadata/${rk}?X-Plex-Token=${cfg.auth_token}`,
      { headers: { Accept: 'application/json', 'User-Agent': UA }, signal: AbortSignal.timeout(5000) as any })
    if (!r.ok) return null
    const d: any = await r.json()
    return d?.MediaContainer?.Metadata?.[0] ?? null
  } catch { return null }
}

// Extrait les IDs externes (imdb/tmdb/tvdb) des Guid Plex.
function guids(m: any): Record<string, any> {
  const out: Record<string, any> = {}
  for (const g of m?.Guid ?? []) {
    const s = String(g.id || '')
    if (s.startsWith('imdb://')) out.imdb = s.slice(7)
    else if (s.startsWith('tmdb://')) out.tmdb = Number(s.slice(7))
    else if (s.startsWith('tvdb://')) out.tvdb = Number(s.slice(7))
  }
  return out
}

// Construit le corps de scrobble Trakt depuis la métadonnée Plex.
function traktBody(m: any, progress: number): any {
  const ids = guids(m)
  if (m.type === 'episode') {
    if (Object.keys(ids).length) return { episode: { ids }, progress }
    return { show: { title: m.grandparentTitle }, episode: { season: m.parentIndex, number: m.index }, progress }
  }
  if (ids.imdb || ids.tmdb) return { movie: { ids }, progress }
  return { movie: { title: m.title, year: m.year }, progress }
}

async function scrobble(action: 'start' | 'pause' | 'stop', st: ActiveScrobble): Promise<void> {
  if (action === 'pause' && st.progress >= 80) return // voir jfScrobble
  try {
    const body = traktBody(st.meta, st.progress)
    const r = await traktFetch(st.userId, `/scrobble/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    const why = r.ok ? '' : ` ${(await r.text().catch(() => '')).slice(0, 300)}`
    console.log(`[trakt] scrobble ${action} rk=${st.ratingKey} ${st.progress}% user=${st.userId} -> ${r.status}${why}`)
  } catch (e: any) {
    console.error('[trakt] scrobble error:', e.message)
  }
}

async function poll(): Promise<void> {
  const cfg = await plexConfig()
  if (!cfg) return
  let sessions: any[] = []
  try {
    const r = await fetch(`${cfg.server_url}/status/sessions?X-Plex-Token=${cfg.auth_token}`,
      { headers: { Accept: 'application/json', 'User-Agent': UA }, signal: AbortSignal.timeout(5000) as any })
    if (!r.ok) return
    const j: any = await r.json()
    sessions = j?.MediaContainer?.Metadata ?? []
  } catch { return }

  const seen = new Set<string>()
  for (const s of sessions) {
    const ip = s.Player?.address as string | undefined
    if (!ip) continue
    const deviceId = await deviceForIp(ip)
    if (!deviceId) continue
    const userId = await userForDevice(deviceId)
    if (userId == null || !(await hasTrakt(userId))) continue
    const rk = s.ratingKey ? String(s.ratingKey) : ''
    if (!rk) continue
    seen.add(deviceId)

    const progress = Number(s.duration) > 0 ? Math.min(100, Math.round((Number(s.viewOffset || 0) / Number(s.duration)) * 100)) : 0
    const wantAction: 'start' | 'pause' = s.Player?.state === 'paused' ? 'pause' : 'start'

    const prev = active.get(deviceId)
    // Média changé sur ce device → on clôt l'ancien d'abord.
    if (prev && prev.ratingKey !== rk) { await scrobble('stop', prev); active.delete(deviceId) }

    const cur = active.get(deviceId)
    if (!cur || cur.ratingKey !== rk || cur.action !== wantAction) {
      const meta = await getPlexMeta(rk)
      if (!meta) continue
      const st: ActiveScrobble = { ratingKey: rk, action: wantAction, progress, userId, meta }
      await scrobble(wantAction, st)
      active.set(deviceId, st)
    } else {
      cur.progress = progress // tient la progression à jour pour le stop final
    }
  }

  // Sessions disparues depuis le dernier passage → stop (≥80% = vu côté Trakt).
  for (const [deviceId, st] of [...active]) {
    if (!seen.has(deviceId)) { await scrobble('stop', st); active.delete(deviceId) }
  }
}

// ── Jellyfin ──────────────────────────────────────────────────────────────────

interface JfScrobble { itemId: string; action: 'start' | 'pause'; progress: number; userId: number; body: any }
const jfActive = new Map<string, JfScrobble>() // clé = id de session Jellyfin

const nameKey = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase()

// Profil Hub du compte Jellyfin (même nom, sans casse ni accents).
async function hubUserForJfName(name: string | undefined): Promise<number | null> {
  if (!name) return null
  const { rows } = await db.execute('SELECT id, name FROM users')
  const hit = (rows as any[]).find(r => nameKey(String(r.name)) === nameKey(name))
  return hit ? Number(hit.id) : null
}

function jfIds(p: any): Record<string, any> {
  const out: Record<string, any> = {}
  if (p?.Imdb) out.imdb = String(p.Imdb)
  if (p?.Tmdb && /^\d+$/.test(String(p.Tmdb))) out.tmdb = Number(p.Tmdb)
  if (p?.Tvdb && /^\d+$/.test(String(p.Tvdb))) out.tvdb = Number(p.Tvdb)
  return out
}

// Corps Trakt depuis l'élément Jellyfin. Épisode : ids propres de l'épisode, sinon
// série (par ses ids, le titre Jellyfin étant souvent en français) + saison + numéro.
async function jfTraktBody(sess: JfSession, itemId: string): Promise<any | null> {
  const uid = sess.UserId
  if (!uid) return null
  const it = await jf<any>(`/Users/${uid}/Items/${itemId}?Fields=ProviderIds`)
  if (!it) return null
  if (it.Type === 'Episode') {
    const epIds = jfIds(it.ProviderIds)
    if (Object.keys(epIds).length) return { episode: { ids: epIds } }
    let showIds: Record<string, any> = {}
    if (it.SeriesId) {
      const show = await jf<any>(`/Users/${uid}/Items/${it.SeriesId}?Fields=ProviderIds`).catch(() => null)
      showIds = jfIds(show?.ProviderIds)
    }
    if (it.ParentIndexNumber == null || it.IndexNumber == null) return null
    return {
      show: Object.keys(showIds).length ? { ids: showIds } : { title: it.SeriesName },
      episode: { season: it.ParentIndexNumber, number: it.IndexNumber },
    }
  }
  if (it.Type === 'Movie') {
    const ids = jfIds(it.ProviderIds)
    return (ids.imdb || ids.tmdb) ? { movie: { ids } } : { movie: { title: it.OriginalTitle || it.Name, year: it.ProductionYear } }
  }
  return null // TV en direct, musique, bandes-annonces : rien à scrobbler
}

async function jfScrobble(action: 'start' | 'pause' | 'stop', st: JfScrobble): Promise<void> {
  // Trakt refuse une pause au-delà de 80 % (422 progress_too_high) : on ne l'envoie
  // pas, le stop final (>= 80 %) marquera l'élément comme vu.
  if (action === 'pause' && st.progress >= 80) return
  try {
    const r = await traktFetch(st.userId, `/scrobble/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...st.body, progress: st.progress }),
    })
    const why = r.ok ? '' : ` ${(await r.text().catch(() => '')).slice(0, 300)}`
    console.log(`[trakt] scrobble jellyfin ${action} item=${st.itemId} ${st.progress}% user=${st.userId} -> ${r.status}${why}`)
  } catch (e: any) {
    console.error('[trakt] scrobble jellyfin error:', e.message)
  }
}

async function pollJellyfin(): Promise<void> {
  if (!jellyfinConfigured()) return
  let sessions: JfSession[] = []
  try { sessions = await jf<JfSession[]>('/Sessions?activeWithinSeconds=300', { timeoutMs: 5000 }) ?? [] } catch { return }

  const seen = new Set<string>()
  for (const s of sessions) {
    const item = s.NowPlayingItem
    if (!item?.Id || !item.RunTimeTicks) continue
    if (item.Type !== 'Movie' && item.Type !== 'Episode') continue
    const userId = await hubUserForJfName(s.UserName)
    if (userId == null || !(await hasTrakt(userId))) continue
    seen.add(s.Id)

    const pos = Number(s.PlayState?.PositionTicks || 0)
    const progress = Math.min(100, Math.round((pos / Number(item.RunTimeTicks)) * 100))
    const wantAction: 'start' | 'pause' = s.PlayState?.IsPaused ? 'pause' : 'start'

    const prev = jfActive.get(s.Id)
    if (prev && prev.itemId !== item.Id) { await jfScrobble('stop', prev); jfActive.delete(s.Id) }

    const cur = jfActive.get(s.Id)
    if (!cur || cur.action !== wantAction) {
      const body = cur?.body ?? await jfTraktBody(s, item.Id).catch(() => null)
      if (!body) continue
      const st: JfScrobble = { itemId: item.Id, action: wantAction, progress, userId, body }
      await jfScrobble(wantAction, st)
      jfActive.set(s.Id, st)
    } else {
      cur.progress = progress
    }
  }

  // Lecture terminée ou session partie → stop (≥ 80 % = vu côté Trakt).
  for (const [sid, st] of [...jfActive]) {
    if (!seen.has(sid)) { await jfScrobble('stop', st); jfActive.delete(sid) }
  }
}

export function startScrobbler(): void {
  setInterval(() => {
    poll().catch(() => {})
    pollJellyfin().catch(() => {})
  }, 30_000)
  console.log('[trakt] scrobbler démarré (sessions Jellyfin et Plex, 30s)')
}
