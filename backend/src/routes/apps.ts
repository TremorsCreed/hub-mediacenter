// Nom lisible et logo des apps des devices (remontés par l'agent, table app_meta).
// Sert à afficher « Crunchyroll » et son logo au lieu de « com.crunchyroll.crunchyroid »,
// comme le fait l'accueil Android TV. Sans auth : les <img> ne portent pas d'en-tête.
import { Router } from 'express'
import { db } from '../db'

const router = Router()

// GET /api/apps : packages connus, leur nom et la présence d'images.
router.get('/', async (_req, res) => {
  const { rows } = await db.execute(
    'SELECT package, label, icon IS NOT NULL AS has_icon, banner IS NOT NULL AS has_banner, updated_at FROM app_meta ORDER BY label'
  )
  res.set('Cache-Control', 'no-cache')
  res.json((rows as any[]).map(r => ({
    package: r.package, label: r.label,
    has_icon: !!r.has_icon && r.has_icon !== 'f', has_banner: !!r.has_banner && r.has_banner !== 'f',
    v: Number(r.updated_at) || 0,
  })))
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
