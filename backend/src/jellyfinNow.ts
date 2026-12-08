import { db } from './db'
import { jf, jellyfinConfigured, JfSession, JF_PACKAGE, ticksToMs } from './jellyfin'
import { mediaStates, lastCatalog, persistProgress, MediaState } from './ws'

// « Lecture en cours » pour Jellyfin. L'appli Jellyfin Android TV ne publie rien
// d'exploitable dans sa MediaSession (état 0, position 0, pas de titre) : l'agent du
// Hub ne voit donc aucune lecture et la barre affichait « Rien en lecture » pendant un
// film. Le serveur Jellyfin, lui, sait ce que joue chaque appareil : on lit ses
// sessions et on alimente mediaStates comme le ferait l'agent. Cela rattrape aussi
// playback_state, remis à « stopped » chaque fois que l'agent se reconnecte
// (redéploiement du Hub) et les lectures lancées à la télécommande, hors Hub.

const TICK_MS = 5000
// Appareils dont l'état affiché vient de cette boucle (et non de l'agent).
const fed = new Map<string, string>()   // device_id -> item Jellyfin
let devicesCache: { at: number; rows: { id: string; ip: string }[] } = { at: 0, rows: [] }
let running = false

async function devicesWithIp(): Promise<{ id: string; ip: string }[]> {
  if (Date.now() - devicesCache.at < 60_000) return devicesCache.rows
  const { rows } = await db.execute("SELECT id, ip FROM devices WHERE ip IS NOT NULL AND ip <> ''")
  devicesCache = { at: Date.now(), rows: rows.map((r: any) => ({ id: String(r.id), ip: String(r.ip) })) }
  return devicesCache.rows
}

const sessionIp = (s: JfSession) => (s.RemoteEndPoint || '').replace(/^::ffff:/, '').split(':')[0]

async function clear(deviceId: string): Promise<void> {
  fed.delete(deviceId)
  const cur = mediaStates.get(deviceId)
  if (cur?.package === JF_PACKAGE) mediaStates.delete(deviceId)
  const lc = lastCatalog.get(deviceId)
  if (lc?.catalog_id?.startsWith('plex:')) lastCatalog.delete(deviceId)
  await db.execute({
    sql: "UPDATE playback_state SET status = 'stopped' WHERE device_id = ? AND app = 'plex' AND status <> 'stopped'",
    args: [deviceId],
  })
}

async function tick(): Promise<void> {
  if (!jellyfinConfigured()) return
  const devices = await devicesWithIp()
  if (!devices.length) return
  let sessions: JfSession[]
  try { sessions = await jf<JfSession[]>('/Sessions?activeWithinSeconds=120', { timeoutMs: 4000 }) ?? [] }
  catch { return }   // serveur injoignable : on garde l'affichage tel quel

  for (const d of devices) {
    const playing = sessions
      .filter(s => sessionIp(s) === d.ip && s.NowPlayingItem?.Id)
      .sort((a, b) => Date.parse(b.LastActivityDate || '') - Date.parse(a.LastActivityDate || ''))[0]
    if (!playing) {
      if (fed.has(d.id)) await clear(d.id)
      continue
    }
    const cur = mediaStates.get(d.id)
    // Une autre appli joue vraiment sur l'appareil (vue par l'agent à l'instant) : elle prime.
    if (cur && cur.package !== JF_PACKAGE && cur.state === 'playing' && Date.now() - cur.updated_at < 15_000) continue

    const item = playing.NowPlayingItem!
    const title = item.SeriesName ? `${item.SeriesName} · ${item.Name ?? ''}` : (item.Name ?? 'Jellyfin')
    const status = playing.PlayState?.IsPaused ? 'paused' : 'playing'
    const catalogId = `plex:${item.Id}`
    const thumb = `/api/jellyfin/image?path=${encodeURIComponent(`/Items/${item.Id}/Images/Primary`)}`
    const state: MediaState = {
      state: status,
      app: 'jellyfin',
      title,
      position: ticksToMs(playing.PlayState?.PositionTicks),
      duration: ticksToMs(item.RunTimeTicks),
      seekable: playing.PlayState?.CanSeek !== false,
      package: JF_PACKAGE,
      volume: cur?.volume,
      muted: cur?.muted,
      updated_at: Date.now(),
    }
    mediaStates.set(d.id, state)
    // Le lancement par le Hub a déjà posé l'affiche : on ne la remplace pas.
    const lc = lastCatalog.get(d.id)
    if (lc?.catalog_id !== catalogId) lastCatalog.set(d.id, { catalog_id: catalogId, title, thumb })
    fed.set(d.id, item.Id)

    const { rows } = await db.execute({ sql: 'SELECT status, catalog_id FROM playback_state WHERE device_id = ?', args: [d.id] })
    const ps = rows[0] as any | undefined
    if (ps && ps.catalog_id !== catalogId) {
      await db.execute({
        sql: "UPDATE playback_state SET status = ?, catalog_id = ?, title = ?, app = 'plex', thumb = ?, started_at = ? WHERE device_id = ?",
        args: [status, catalogId, title, thumb, Date.now(), d.id],
      })
    } else if (ps && ps.status !== status) {
      await db.execute({ sql: 'UPDATE playback_state SET status = ? WHERE device_id = ?', args: [status, d.id] })
    }
    void persistProgress(d.id, state)
  }
}

export function startJellyfinNow(): void {
  setInterval(() => {
    if (running) return
    running = true
    tick().catch(e => console.warn('[jellyfin-now]', (e as Error).message)).finally(() => { running = false })
  }, TICK_MS)
  console.log('[jellyfin-now] suivi des lectures Jellyfin démarré (5 s)')
}
