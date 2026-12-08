import { Router } from 'express'
import { sendControl, isConnected } from '../ws'
import { db } from '../db'
import { notifyOverlay, hideOverlay } from '../notify'
import { adb, ensureReady } from './discover'
import { jellyfinConfigured, jfSessionForIp, jfPlaystate } from '../jellyfin'

const router = Router()

// Mini-télécommande de navigation : injectée via ADB (un agent ne peut pas envoyer de
// touches DPAD aux autres apps sans permission système). Nécessite l'IP du device + ADB
// autorisé (cas des devices déjà déployés par le Hub). Indépendant de la lecture.
const NAV_KEYCODES: Record<string, string> = {
  up: 'KEYCODE_DPAD_UP', down: 'KEYCODE_DPAD_DOWN', left: 'KEYCODE_DPAD_LEFT', right: 'KEYCODE_DPAD_RIGHT',
  ok: 'KEYCODE_DPAD_CENTER', back: 'KEYCODE_BACK', home: 'KEYCODE_HOME', menu: 'KEYCODE_MENU', power: 'KEYCODE_POWER',
}

router.post('/:deviceId/nav/:key', async (req, res) => {
  const code = NAV_KEYCODES[req.params.key]
  if (!code) return res.status(400).json({ error: 'unknown key', key: req.params.key })
  const { rows } = await db.execute({ sql: 'SELECT ip FROM devices WHERE id = ?', args: [req.params.deviceId] })
  const ip = (rows[0] as any)?.ip as string | undefined
  if (!ip) return res.status(404).json({ error: 'device ip unknown — scanne/déploie le device d\'abord' })
  const serial = `${ip}:5555`
  const ready = await ensureReady(serial)
  if (!ready.ok) return res.status(ready.code).json(ready.body)
  const r = await adb(['-s', serial, 'shell', 'input', 'keyevent', code], 8000)
  res.json({ ok: r.code === 0 })
})

const ALLOWED_ACTIONS = new Set([
  'play_pause', 'play', 'pause', 'stop', 'next', 'previous',
  'volume_up', 'volume_down', 'mute', 'set_volume', 'seek'
])

router.post('/:deviceId/:action', async (req, res) => {
  const { deviceId, action } = req.params
  if (!ALLOWED_ACTIONS.has(action)) return res.status(400).json({ error: 'unknown action', action })
  if (!isConnected(deviceId)) return res.status(503).json({ error: 'device not connected', device_id: deviceId })

  // seek : position absolue en ms (?position=...), transmise à la session active.
  // set_volume : volume absolu 0-100 (?level=...), appliqué au stream MUSIC du device.
  let extra: Record<string, unknown> | undefined
  if (action === 'seek') {
    const position = parseInt((req.query.position as string) ?? '')
    if (!Number.isFinite(position) || position < 0) return res.status(400).json({ error: 'position (ms) requise' })
    extra = { position }
  } else if (action === 'set_volume') {
    const level = parseInt((req.query.level as string) ?? '')
    if (!Number.isFinite(level) || level < 0 || level > 100) return res.status(400).json({ error: 'level (0-100) requis' })
    extra = { level }
  }

  // Lecture Jellyfin sur cet appareil : ordre par l'API Sessions (Playstate), plus
  // fiable que la MediaSession. Le volume reste à l'agent.
  const JF_CMDS: Record<string, string> = {
    play_pause: 'PlayPause', play: 'Unpause', pause: 'Pause', stop: 'Stop',
    next: 'NextTrack', previous: 'PreviousTrack', seek: 'Seek',
  }
  let ok = false
  if (JF_CMDS[action] && jellyfinConfigured()) {
    const { rows: ipRows } = await db.execute({ sql: 'SELECT ip FROM devices WHERE id = ?', args: [deviceId] })
    const ip = (ipRows[0] as any)?.ip as string | undefined
    const sess = ip ? await jfSessionForIp(ip).catch(() => null) : null
    if (sess?.NowPlayingItem) {
      ok = await jfPlaystate(sess.Id, JF_CMDS[action], action === 'seek' ? Number(extra?.position) : undefined).catch(() => false)
      if (ok) console.log(`[control] jellyfin ${JF_CMDS[action]} → ${sess.DeviceName}`)
    }
  }
  if (!ok) ok = sendControl(deviceId, action, extra)
  if (!ok) return res.status(503).json({ error: 'failed to send control to device' })

  const overlayLabels: Record<string, string> = {
    stop: '■ Lecture arrêtée',
    pause: '❚❚ Pause',
    play: '▶ Lecture',
    play_pause: '▶❚❚ Play/Pause',
    next: '⏭ Suivant',
    previous: '⏮ Précédent',
    mute: '🔇 Muet',
  }
  if (overlayLabels[action]) {
    notifyOverlay(deviceId, { title: 'Hub MediaCenter', message: overlayLabels[action], duration: 2 })
  }
  if (action === 'stop') hideOverlay(deviceId)

  // Mise à jour optimiste du playback_state pour le feedback dashboard.
  // L'agent enverra un state_update qui réconciliera si besoin.
  if (action === 'stop') {
    await db.execute({
      sql: `UPDATE playback_state SET status='stopped' WHERE device_id=?`,
      args: [deviceId]
    })
  } else if (action === 'pause') {
    await db.execute({
      sql: `UPDATE playback_state SET status='paused' WHERE device_id=?`,
      args: [deviceId]
    })
  }

  res.json({ ok: true, action })
})

export default router
