// Nom lisible et logo des apps des devices (remontés par l'agent, table app_meta).
// Sert à afficher « Crunchyroll » et son logo au lieu de « com.crunchyroll.crunchyroid »,
// comme le fait l'accueil Android TV. Sans auth : les <img> ne portent pas d'en-tête.
import { Router } from 'express'
import { db } from '../db'
import { sendPlayCommand, isConnected } from '../ws'
import { ensureAwake } from '../wake'

const router = Router()

// GET /api/apps[?device_id=] : packages connus, leur nom et la présence d'images.
// Avec device_id : seulement les apps installées sur ce device, les plus utilisées
// récemment d'abord (d'après « Reprendre »), puis par ordre alphabétique.
router.get('/', async (req, res) => {
  const { rows } = await db.execute(
    'SELECT package, label, icon IS NOT NULL AS has_icon, banner IS NOT NULL AS has_banner, updated_at FROM app_meta ORDER BY label'
  )
  let list = (rows as any[]).map(r => ({
    package: String(r.package), label: String(r.label ?? r.package),
    has_icon: !!r.has_icon && r.has_icon !== 'f', has_banner: !!r.has_banner && r.has_banner !== 'f',
    v: Number(r.updated_at) || 0,
  }))
  const deviceId = req.query.device_id ? String(req.query.device_id) : ''
  if (deviceId) {
    const { rows: d } = await db.execute({ sql: 'SELECT apps FROM devices WHERE id = ?', args: [deviceId] })
    let installed: string[] = []
    try { installed = JSON.parse(String((d[0] as any)?.apps ?? '[]')) } catch { /* */ }
    const set = new Set(installed)
    const { rows: used } = await db.execute(
      'SELECT package, MAX(updated_at) AS last FROM playback_progress WHERE package IS NOT NULL GROUP BY package'
    )
    const last = new Map((used as any[]).map(u => [String(u.package), Number(u.last) || 0]))
    list = list.filter(a => set.has(a.package))
      .sort((a, b) => (last.get(b.package) ?? 0) - (last.get(a.package) ?? 0) || a.label.localeCompare(b.label, 'fr'))
  }
  res.set('Cache-Control', 'no-cache')
  res.json(list)
})

// POST /api/apps/:pkg/launch { device_id } : ouvre l'app sur le device (même chemin
// que la reprise d'une app repérée via MediaSession, sans média visé).
router.post('/:pkg/launch', async (req, res) => {
  const deviceId = String(req.body?.device_id ?? '')
  if (!deviceId) return res.status(400).json({ error: 'device_id requis' })
  if (!isConnected(deviceId)) return res.status(503).json({ error: 'device non connecté' })
  // Économiseur d'écran ou veille : l'app s'ouvrirait derrière. On réveille d'abord.
  await ensureAwake(deviceId)
  const pkg = req.params.pkg
  const { rows } = await db.execute({ sql: 'SELECT label FROM app_meta WHERE package = ?', args: [pkg] })
  const label = String((rows[0] as any)?.label ?? pkg)
  const ok = sendPlayCommand(deviceId, {
    type: 'play', catalog_id: `app:${pkg}`, app: 'app', title: label, package: pkg, requester: 'manual',
  } as any)
  if (!ok) return res.status(503).json({ error: 'device non connecté' })
  res.json({ ok: true, label })
})

// GET /api/apps/:pkg/icon[?variant=banner] : PNG. La bannière (format Android TV,
// 16:9) retombe sur l'icône quand l'app n'en a pas.
router.get('/:pkg/icon', async (req, res) => {
  const { rows } = await db.execute({ sql: 'SELECT icon, banner FROM app_meta WHERE package = ?', args: [req.params.pkg] })
  const r = rows[0] as any
  const b64 = req.query.variant === 'banner' ? (r?.banner || r?.icon) : r?.icon
  if (!b64) return res.status(404).end()
  // L'URL porte ?v=<updated_at> côté front : on peut donc cacher longtemps.
  res.set('Cache-Control', 'public, max-age=604800')
  res.type('png').send(Buffer.from(String(b64), 'base64'))
})

export default router
