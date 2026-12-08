import { Router } from 'express'
import { requireAdmin } from '../auth'
import { db } from '../db'
import { getModule, isModuleConfigured, listModules, mergeConfig, publicConfig, readModule, writeModule, readProfileConfig, writeProfileConfig, readLabels, setLabel } from '../modules/registry'

const router = Router()

// GET /api/modules : ce que le menu doit savoir. `available` vaut null pour un module
// legacy (l'écran calcule encore sa disponibilité comme avant).
router.get('/', async (_req, res) => {
  const out = []
  const labels = await readLabels()
  for (const def of listModules()) {
    let available: boolean | null = null
    if (!def.legacy) {
      const m = await readModule(def.id)
      available = m.enabled && isModuleConfigured(def, m.config)
    }
    out.push({ id: def.id, label: labels[def.id] || def.label, default_label: def.label, product: def.product ?? null, family: def.family, icon: def.icon, route: def.route, legacy: !!def.legacy, available })
  }
  res.json(out)
})

// GET /api/modules/admin : la même liste avec description, champs et réglages (sans secrets).
router.get('/admin', requireAdmin, async (_req, res) => {
  const out = []
  const labels = await readLabels()
  for (const def of listModules()) {
    const m = def.legacy ? null : await readModule(def.id)
    // Réglages par profil : qui a déjà les siens (jamais la valeur, et le compte reconnu).
    const profiles: { user_id: number; name: string; configured: boolean; account: string | null }[] = []
    if (def.profileFields?.length) {
      const { rows } = await db.execute('SELECT id, name FROM users ORDER BY name')
      for (const u of rows as any[]) {
        const pc = await readProfileConfig(def.id, Number(u.id))
        profiles.push({ user_id: Number(u.id), name: String(u.name), configured: def.profileFields.every(f => !f.required || !!pc[f.key]), account: pc._account || null })
      }
    }
    if (def.linkedProfiles) for (const lp of await def.linkedProfiles()) profiles.push({ user_id: lp.user_id, name: lp.name, configured: !!lp.account, account: lp.account })
    out.push({
      profile_fields: def.profileFields ?? [], profile_help: def.profileHelp ?? null, profiles,
      id: def.id, label: labels[def.id] || def.label, default_label: def.label, product: def.product ?? null, description: def.description, family: def.family, icon: def.icon, route: def.route,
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

// PUT /api/modules/:id/label { label } : renomme un module (legacy compris). Vide = nom d'origine.
router.put('/:id/label', requireAdmin, async (req, res) => {
  const def = getModule(req.params.id)
  if (!def) return res.status(404).json({ error: 'Module inconnu.' })
  const raw = typeof req.body?.label === 'string' ? req.body.label.replace(/\s+/g, ' ').trim() : ''
  if (raw.length > 30) return res.status(400).json({ error: '30 caractères au plus.' })
  const label = raw && raw !== def.label ? raw : null
  await setLabel(def.id, label)
  res.json({ ok: true, label: label ?? def.label })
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

// PUT /api/modules/:id/profile/:userId : réglages d'un profil. Testés avant d'être gardés,
// pour ne jamais enregistrer une clé refusée ou celle d'un autre serveur.
router.put('/:id/profile/:userId', requireAdmin, async (req, res) => {
  const def = editable(req.params.id)
  const userId = parseInt(req.params.userId, 10)
  if (!def || !def.profileFields?.length || !Number.isFinite(userId)) return res.status(404).json({ error: 'Module inconnu.' })
  const base = (await readModule(def.id)).config
  if (!isModuleConfigured(def, base)) return res.status(400).json({ error: 'Configure d\'abord le module.' })
  const own: Record<string, string> = {}
  for (const f of def.profileFields) {
    const v = typeof req.body?.[f.key] === 'string' ? String(req.body[f.key]).trim() : ''
    if (f.required && !v) return res.status(400).json({ error: `${f.label} manquant.` })
    own[f.key] = v
  }
  let account = ''
  if (def.testProfile) {
    const t = await def.testProfile(base, own)
    if (!t.ok) return res.status(400).json({ error: t.detail })
    account = t.account ?? ''
  }
  await writeProfileConfig(def.id, userId, { ...own, _account: account })
  res.json({ ok: true, account })
})

router.delete('/:id/profile/:userId', requireAdmin, async (req, res) => {
  const def = editable(req.params.id)
  const userId = parseInt(req.params.userId, 10)
  if (!def || !Number.isFinite(userId)) return res.status(404).json({ error: 'Module inconnu.' })
  await writeProfileConfig(def.id, userId, null)
  res.json({ ok: true })
})

// DELETE /api/modules/:id/config : oublie les réglages (secrets compris) et éteint le module.
router.delete('/:id/config', requireAdmin, async (req, res) => {
  const def = editable(req.params.id)
  if (!def) return res.status(404).json({ error: 'Module inconnu.' })
  await writeModule(def.id, { enabled: false, config: {} })
  await db.execute({ sql: 'DELETE FROM module_profile_config WHERE module_id = ?', args: [def.id] })
  res.json({ ok: true })
})

export default router
