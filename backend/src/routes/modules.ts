import { Router } from 'express'
import { requireAdmin } from '../auth'
import { getModule, isModuleConfigured, listModules, mergeConfig, publicConfig, readModule, writeModule } from '../modules/registry'

const router = Router()

// GET /api/modules : ce que le menu doit savoir. `available` vaut null pour un module
// legacy (l'écran calcule encore sa disponibilité comme avant).
router.get('/', async (_req, res) => {
  const out = []
  for (const def of listModules()) {
    let available: boolean | null = null
    if (!def.legacy) {
      const m = await readModule(def.id)
      available = m.enabled && isModuleConfigured(def, m.config)
    }
    out.push({ id: def.id, label: def.label, family: def.family, icon: def.icon, route: def.route, legacy: !!def.legacy, available })
  }
  res.json(out)
})

// GET /api/modules/admin : la même liste avec description, champs et réglages (sans secrets).
router.get('/admin', requireAdmin, async (_req, res) => {
  const out = []
  for (const def of listModules()) {
    const m = def.legacy ? null : await readModule(def.id)
    out.push({
      id: def.id, label: def.label, description: def.description, family: def.family, icon: def.icon, route: def.route,
      legacy: !!def.legacy, settings_link: def.settingsLink ?? null,
      fields: def.fields ?? [],
      enabled: m ? m.enabled : null,
      configured: m ? isModuleConfigured(def, m.config) : null,
      config: m ? publicConfig(def, m.config) : {},
      testable: !!def.test,
    })
  }
  res.json(out)
})

function editable(id: string) {
  const def = getModule(id)
  return def && !def.legacy ? def : null
}

// POST /api/modules/:id/test : essaie la saisie (fusionnée avec la base) sans l'enregistrer.
router.post('/:id/test', requireAdmin, async (req, res) => {
  const def = editable(req.params.id)
  if (!def || !def.test) return res.status(404).json({ error: 'Module inconnu.' })
  const config = mergeConfig(def, (await readModule(def.id)).config, req.body ?? {})
  if (!isModuleConfigured(def, config)) return res.json({ ok: false, detail: 'Remplis d\'abord tous les champs.' })
  res.json(await def.test(config))
})

// PUT /api/modules/:id/config : enregistre. Un secret vide garde celui en base.
router.put('/:id/config', requireAdmin, async (req, res) => {
  const def = editable(req.params.id)
  if (!def) return res.status(404).json({ error: 'Module inconnu.' })
  const cur = await readModule(def.id)
  const config = mergeConfig(def, cur.config, req.body ?? {})
  if (!isModuleConfigured(def, config)) return res.status(400).json({ error: 'Il manque un champ obligatoire.' })
  // Premier enregistrement complet : le module s'allume tout seul.
  const enabled = cur.enabled || !isModuleConfigured(def, cur.config)
  await writeModule(def.id, { config, enabled })
  res.json({ ok: true, enabled })
})

// PUT /api/modules/:id/enabled { enabled } : allume ou éteint sans toucher aux réglages.
router.put('/:id/enabled', requireAdmin, async (req, res) => {
  const def = editable(req.params.id)
  if (!def) return res.status(404).json({ error: 'Module inconnu.' })
  const enabled = req.body?.enabled === true
  const cur = await readModule(def.id)
  if (enabled && !isModuleConfigured(def, cur.config)) return res.status(400).json({ error: 'Configure d\'abord le module.' })
  await writeModule(def.id, { enabled })
  res.json({ ok: true, enabled })
})

// DELETE /api/modules/:id/config : oublie les réglages (secrets compris) et éteint le module.
router.delete('/:id/config', requireAdmin, async (req, res) => {
  const def = editable(req.params.id)
  if (!def) return res.status(404).json({ error: 'Module inconnu.' })
  await writeModule(def.id, { enabled: false, config: {} })
  res.json({ ok: true })
})

export default router
