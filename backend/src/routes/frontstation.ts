import { Router } from 'express'
import { z } from 'zod'
import { db } from '../db'
import { randomUUID } from 'node:crypto'
import { applyUpdate, getSession, sendQuit, waitQuit } from '../frontstation'
import { isConnected, sendRaw } from '../ws'

// Contrat FrontStation <-> Hub. Sans authentification (réseau local, comme les agents) :
// l'appareil est reconnu à l'adresse IP de la requête (devices.ip).
const router = Router()

function sendPlayWs(id: string, request_id: string, port: number): boolean {
  return sendRaw(id, { type: 'frontstation_quit', request_id, port })
}

function cleanIp(raw: string | undefined): string {
  if (!raw) return ''
  return raw.replace(/^::ffff:/i, '').trim()
}

async function deviceByIp(ip: string): Promise<{ id: string; name: string; ip: string } | null> {
  if (!ip) return null
  const { rows } = await db.execute({ sql: 'SELECT id, name, ip FROM devices WHERE ip = ? ORDER BY last_seen DESC LIMIT 1', args: [ip] })
  return (rows[0] as any) ?? null
}

// Champ texte tolérant : FrontStation peut envoyer null ou un nombre.
const txt = z.preprocess(v => (v == null ? '' : String(v)), z.string())
const num = z.preprocess(v => (v == null || v === '' ? null : Number(v)), z.number().finite().nullable())

const SessionSchema = z.object({
  state: z.enum(['starting', 'playing', 'ended', 'error']),
  req: txt.default(''),
  joueur: txt.default(''),
  rom_id: num.default(null),
  name: txt.default(''),
  platform: txt.default(''),
  cover_path: txt.default(''),
  server: txt.default(''),
  machine: txt.default(''),
  os: txt.default(''),
  host: z.preprocess(v => v === true || v === 'true' || v === 1, z.boolean()).default(false),
  message: txt.default(''),
  minutes: num.default(null),
  ra_cmd_port: z.preprocess(v => (v == null || v === '' ? 55355 : Number(v)), z.number().int().min(1).max(65535)).default(55355),
})

router.post('/session', async (req, res) => {
  const parsed = SessionSchema.safeParse(req.body ?? {})
  if (!parsed.success) return res.status(400).json({ error: 'corps invalide', details: parsed.error.flatten() })
  const u = parsed.data

  // IP source ; derrière le proxy nginx du frontend, l'origine est dans X-Forwarded-For.
  const direct = cleanIp(req.ip)
  let dev = await deviceByIp(direct)
  if (!dev) {
    const xff = cleanIp(String(req.headers['x-forwarded-for'] ?? '').split(',')[0])
    if (xff) dev = await deviceByIp(xff)
  }
  if (!dev) return res.status(404).json({ error: 'unknown_device', ip: direct })

  const { firstPlaying } = applyUpdate(dev.id, u)

  // Historique : une ligne par partie lancée (profil retrouvé par le pseudo RomM).
  if (firstPlaying && u.name) {
    try {
      let userId: number | null = null
      if (u.joueur) {
        const { rows } = await db.execute({ sql: 'SELECT user_id FROM romm_accounts WHERE LOWER(romm_username) = LOWER(?) LIMIT 1', args: [u.joueur] })
        userId = rows.length ? Number((rows[0] as any).user_id) : null
      }
      await db.execute({
        sql: 'INSERT INTO playback_history (device_id, catalog_id, app, title, started_at, requester, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        args: [dev.id, `romm:${u.rom_id ?? u.name}`, 'frontstation', u.name, Date.now(), 'manual', userId],
      })
    } catch (e) { console.warn('[frontstation] historique:', (e as Error).message) }
  }
  console.log(`[frontstation] ${dev.name} : ${u.state}${u.name ? ` « ${u.name} »` : ''}${u.req ? ` req=${u.req}` : ''}`)
  res.json({ ok: true, device_id: dev.id })
})

const QuitSchema = z.object({ device_id: z.string().min(1) })

// Quitter la partie : datagramme UDP « QUIT » vers RetroArch sur l'appareil.
router.post('/quit', async (req, res) => {
  const parsed = QuitSchema.safeParse(req.body ?? {})
  if (!parsed.success) return res.status(400).json({ error: 'device_id requis' })
  const { rows } = await db.execute({ sql: 'SELECT id, name, ip, platform FROM devices WHERE id = ?', args: [parsed.data.device_id] })
  const dev = rows[0] as any
  if (!dev) return res.status(404).json({ error: 'appareil introuvable' })
  // PC : le pare-feu Windows bloque l'UDP entrant, l'agent envoie le QUIT en local.
  if (dev.platform === 'pc_windows') {
    if (!isConnected(dev.id)) return res.status(503).json({ error: 'agent PC hors ligne' })
    const request_id = randomUUID()
    const port = getSession(dev.id)?.ra_cmd_port ?? 55355
    const wait = waitQuit(request_id)
    if (!sendPlayWs(dev.id, request_id, port)) return res.status(503).json({ error: "envoi à l'agent impossible" })
    const r = await wait
    if (!r.ok) return res.status(502).json({ error: `quit via l'agent impossible : ${r.detail}` })
    return res.json({ ok: true, sent: 'QUIT', via: 'agent', detail: r.detail })
  }
  if (!dev.ip) return res.status(409).json({ error: 'adresse IP de l\'appareil inconnue' })
  const port = getSession(dev.id)?.ra_cmd_port ?? 55355
  try {
    await sendQuit(String(dev.ip), port)
  } catch (e: any) {
    return res.status(502).json({ error: `envoi impossible : ${e?.message ?? 'erreur réseau'}` })
  }
  res.json({ ok: true, sent: 'QUIT', to: `${dev.ip}:${port}` })
})

export default router
