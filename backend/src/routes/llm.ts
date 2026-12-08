import { Router } from 'express'
import { z } from 'zod'
import { db } from '../db'
import {
  LLM_PROVIDERS,
  DEFAULT_MODELS,
  normalizeProvider,
  isConfigured,
  effectiveModel,
  getProviderConfig,
  getActiveProvider,
  getFallbackProvider,
  callProvider,
  fetchProviderQuota,
  type LlmProvider,
  type ProviderConfig,
} from '../llm'

const router = Router()

// GET /api/llm : état des 4 fournisseurs + fournisseur actif. NE renvoie JAMAIS la
// clé API en clair (juste has_key). configured = appelable en l'état.
router.get('/', async (_req, res) => {
  const active = await getActiveProvider()
  const providers = []
  for (const provider of LLM_PROVIDERS) {
    const cfg = await getProviderConfig(provider)
    providers.push({
      provider,
      configured: isConfigured(cfg),
      has_key: !!(cfg?.api_key && cfg.api_key.trim()),
      base_url: cfg?.base_url ?? null,
      model: cfg ? effectiveModel(cfg) : DEFAULT_MODELS[provider],
      default_model: DEFAULT_MODELS[provider],
    })
  }
  res.json({ active_provider: active, fallback_provider: await getFallbackProvider(), providers })
})

const UpsertSchema = z.object({
  api_key: z.string().optional(),
  base_url: z.string().optional(),
  model: z.string().optional(),
})

// PUT /api/llm/:provider : upsert la config. Une api_key vide n'écrase PAS la clé
// existante (permet de modifier juste le modèle/url sans renvoyer la clé).
router.put('/:provider', async (req, res) => {
  const provider = normalizeProvider(req.params.provider)
  if (!provider) return res.status(400).json({ error: 'unknown_provider' })
  const parsed = UpsertSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() })

  const existing = await getProviderConfig(provider)
  const body = parsed.data

  // api_key : conserve l'existante si le champ est absent ou vide.
  const apiKey = body.api_key && body.api_key.trim()
    ? body.api_key.trim()
    : (existing?.api_key ?? null)

  // base_url / model : applique si fourni (chaîne vide = effacement explicite),
  // sinon garde l'existant. Le model par défaut sera appliqué si on laisse vide.
  const baseUrl = body.base_url !== undefined ? (body.base_url.trim() || null) : (existing?.base_url ?? null)
  const model = body.model !== undefined ? (body.model.trim() || null) : (existing?.model ?? null)

  await db.execute({
    sql: `INSERT INTO llm_providers (provider, api_key, base_url, model, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(provider) DO UPDATE SET
            api_key = excluded.api_key,
            base_url = excluded.base_url,
            model = excluded.model,
            updated_at = excluded.updated_at`,
    args: [provider, apiKey, baseUrl, model, Date.now()],
  })
  res.json({ ok: true })
})

// POST /api/llm/active : définit le fournisseur actif (doit être configuré).
const ActiveSchema = z.object({ provider: z.string() })
router.post('/active', async (req, res) => {
  const parsed = ActiveSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() })
  const provider = normalizeProvider(parsed.data.provider)
  if (!provider) return res.status(400).json({ error: 'unknown_provider' })
  const cfg = await getProviderConfig(provider)
  if (!isConfigured(cfg)) return res.status(400).json({ error: 'Ce fournisseur n\'est pas encore configuré.' })
  // Un fournisseur ne peut pas être à la fois l'actif et son propre secours.
  await db.execute({ sql: 'UPDATE llm_settings SET active_provider = ?, fallback_provider = CASE WHEN fallback_provider = ? THEN NULL ELSE fallback_provider END WHERE id = 1', args: [provider, provider] })
  res.json({ ok: true, active_provider: provider })
})

// POST /api/llm/fallback { provider | null } : fournisseur de secours (configuré, et
// différent de l'actif). null le retire.
router.post('/fallback', async (req, res) => {
  const raw = req.body?.provider
  if (raw == null || raw === '') {
    await db.execute('UPDATE llm_settings SET fallback_provider = NULL WHERE id = 1')
    return res.json({ ok: true, fallback_provider: null })
  }
  const provider = normalizeProvider(String(raw))
  if (!provider) return res.status(400).json({ error: 'Fournisseur inconnu.' })
  if (provider === await getActiveProvider()) return res.status(400).json({ error: 'Le secours doit être différent du fournisseur actif.' })
  if (!isConfigured(await getProviderConfig(provider))) return res.status(400).json({ error: 'Ce fournisseur n\'est pas encore configuré.' })
  await db.execute({ sql: 'UPDATE llm_settings SET fallback_provider = ? WHERE id = 1', args: [provider] })
  res.json({ ok: true, fallback_provider: provider })
})

// POST /api/llm/:provider/test { api_key?, base_url?, model? } : appel minimal (20 s
// au plus). Les valeurs du corps priment sur celles en base, ce qui permet d'essayer
// une clé ou un modèle AVANT de l'enregistrer ; un champ absent reprend la valeur stockée.
router.post('/:provider/test', async (req, res) => {
  const provider = normalizeProvider(req.params.provider)
  if (!provider) return res.status(400).json({ error: 'unknown_provider' })
  const stored = await getProviderConfig(provider)
  const b = (req.body ?? {}) as { api_key?: unknown; base_url?: unknown; model?: unknown }
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : undefined)
  const cfg: ProviderConfig = {
    provider,
    api_key: str(b.api_key) || stored?.api_key || null,
    base_url: str(b.base_url) !== undefined ? (str(b.base_url) || null) : (stored?.base_url ?? null),
    model: str(b.model) !== undefined ? (str(b.model) || null) : (stored?.model ?? null),
  }
  if (!isConfigured(cfg)) {
    return res.json({ ok: false, error: provider === 'ollama' ? 'Adresse du serveur Ollama manquante.' : 'Clé d\'API manquante.' })
  }
  const t0 = Date.now()
  try {
    const sample = await callProvider(cfg, 'Réponds simplement « OK ».', { maxTokens: 16, timeoutMs: 20000 })
    res.json({ ok: true, latency_ms: Date.now() - t0, model: effectiveModel(cfg), sample: (sample || '').slice(0, 200) })
  } catch (e: any) {
    res.json({ ok: false, latency_ms: Date.now() - t0, model: effectiveModel(cfg), error: String(e?.message ?? e).slice(0, 300) })
  }
})

// GET /api/llm/:provider/quota : quota restant quand le fournisseur sait le dire
// (OpenRouter aujourd'hui). Ne leve jamais : l'admin doit s'afficher meme si la
// passerelle est injoignable.
router.get('/:provider/quota', async (req, res) => {
  const provider = normalizeProvider(req.params.provider)
  if (!provider) return res.status(400).json({ error: 'unknown_provider' })
  if (provider !== 'openrouter') return res.json({ supported: false })
  const cfg = await getProviderConfig(provider)
  if (!isConfigured(cfg)) return res.json({ supported: true, error: 'not_configured' })
  try {
    const quota = await fetchProviderQuota(cfg as ProviderConfig)
    res.json({ supported: true, ...(quota ?? {}) })
  } catch (e: any) {
    res.json({ supported: true, error: String(e?.message ?? e).slice(0, 200) })
  }
})

// DELETE /api/llm/:provider : efface la config (et désactive s'il était actif).
router.delete('/:provider', async (req, res) => {
  const provider = normalizeProvider(req.params.provider)
  if (!provider) return res.status(400).json({ error: 'unknown_provider' })
  await db.execute({ sql: 'DELETE FROM llm_providers WHERE provider = ?', args: [provider] })
  await db.execute({ sql: 'UPDATE llm_settings SET active_provider = NULL WHERE id = 1 AND active_provider = ?', args: [provider] })
  await db.execute({ sql: 'UPDATE llm_settings SET fallback_provider = NULL WHERE id = 1 AND fallback_provider = ?', args: [provider] }).catch(() => {})
  res.json({ ok: true })
})

export default router
