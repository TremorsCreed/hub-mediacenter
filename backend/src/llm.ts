import { db } from './db'

// Connecteur LLM générique : routage vers Claude / OpenAI / Gemini / Ollama selon
// le fournisseur actif configuré dans Admin. Helper réutilisable par tout le Hub
// (premier consommateur : le Companion, extraction de titres depuis des commentaires).

export type LlmProvider = 'claude' | 'openai' | 'openrouter' | 'gemini' | 'ollama'

export const LLM_PROVIDERS: LlmProvider[] = ['claude', 'openai', 'openrouter', 'gemini', 'ollama']

// Fournisseurs qui parlent le dialecte OpenAI (/chat/completions). openrouter est
// une passerelle : meme protocole, mais sa propre cle et son propre catalogue, d'ou
// une tuile dediee plutot qu'une base_url glissee dans la carte ChatGPT.
const OPENAI_DIALECT: LlmProvider[] = ['openai', 'openrouter']

export function isLlmProvider(p: string): p is LlmProvider {
  return (LLM_PROVIDERS as string[]).includes(p)
}

// Alias tolerés dans l'URL/le body : les clients parlent souvent de « ChatGPT »
// ou d'« Anthropic » alors que l'id canonique en base est openai / claude.
const PROVIDER_ALIASES: Record<string, LlmProvider> = {
  chatgpt: 'openai',
  'open-router': 'openrouter',
  gpt: 'openai',
  'open-ai': 'openai',
  anthropic: 'claude',
  google: 'gemini',
}

// Renvoie l'id canonique pour une chaîne venant du client, ou null si inconnue.
export function normalizeProvider(p: string): LlmProvider | null {
  const key = (p || '').trim().toLowerCase()
  if (isLlmProvider(key)) return key
  return PROVIDER_ALIASES[key] ?? null
}

// Modèle par défaut par fournisseur (utilisé si non renseigné à la connexion).
// Tâches d'extraction = peu coûteuses, on vise des modèles légers.
export const DEFAULT_MODELS: Record<LlmProvider, string> = {
  claude: 'claude-haiku-5-5',
  openai: 'gpt-6-luna',
  // Routeur automatique d'OpenRouter vers un modele gratuit disponible : evite de
  // tomber en 404 quand un modele quitte le catalogue (ce qui arrive souvent).
  openrouter: 'openrouter/free',
  gemini: 'gemini-3.5-flash-lite',
  ollama: 'llama3.1',
}

// Origine par defaut de chaque fournisseur cloud. Le champ « Base URL » de l'admin
// permet de viser une passerelle compatible (OpenRouter, Groq, LiteLLM, LM Studio,
// vLLM...) sans toucher au code : le format des requetes ne change pas, seule
// l'origine change. Laisse vide pour utiliser l'API officielle.
export const DEFAULT_BASE_URLS: Record<LlmProvider, string> = {
  claude: 'https://api.anthropic.com',
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  ollama: '',
}

export interface ProviderConfig {
  provider: LlmProvider
  api_key: string | null
  base_url: string | null
  model: string | null
}

// Un fournisseur est « configuré » si on a de quoi l'appeler : une clé API pour
// les 3 cloud, une base_url pour Ollama (local, sans clé).
export function isConfigured(cfg: ProviderConfig | null): boolean {
  if (!cfg) return false
  if (cfg.provider === 'ollama') return !!(cfg.base_url && cfg.base_url.trim())
  return !!(cfg.api_key && cfg.api_key.trim())
}

export function effectiveModel(cfg: ProviderConfig): string {
  return (cfg.model && cfg.model.trim()) || DEFAULT_MODELS[cfg.provider]
}

// Base URL effective : celle saisie dans l'admin, sinon l'API officielle. On
// enleve les slashs finaux pour pouvoir concatener le chemin sans risque.
export function effectiveBaseUrl(cfg: ProviderConfig): string {
  const raw = (cfg.base_url ?? '').trim().replace(/\/+$/, '')
  return raw || DEFAULT_BASE_URLS[cfg.provider]
}

// Les passerelles compatibles exposent leur version dans l'URL (/v1, /v1beta...).
// Si l'utilisateur a colle une racine nue (https://openrouter.ai/api), on ajoute
// le segment attendu plutot que de produire une URL invalide.
function withVersionSegment(base: string, segment: string): string {
  return /\/v\d+[a-z0-9]*$/i.test(base) ? base : `${base}/${segment}`
}

export async function getProviderConfig(provider: LlmProvider): Promise<ProviderConfig | null> {
  const { rows } = await db.execute({
    sql: 'SELECT provider, api_key, base_url, model FROM llm_providers WHERE provider = ?',
    args: [provider],
  })
  if (!rows.length) return null
  const r = rows[0] as any
  return {
    provider,
    api_key: (r.api_key as string) ?? null,
    base_url: (r.base_url as string) ?? null,
    model: (r.model as string) ?? null,
  }
}

export async function getActiveProvider(): Promise<LlmProvider | null> {
  const { rows } = await db.execute('SELECT active_provider FROM llm_settings WHERE id = 1')
  const v = rows.length ? (rows[0] as any).active_provider : null
  return v && isLlmProvider(v) ? v : null
}

export interface ProviderQuota {
  // Compteur journalier des modeles :free (remis a zero chaque jour UTC).
  free?: { used: number; limit: number; remaining: number }
  // Credits prepayes de la cle. limit/remaining sont null quand la cle n'a pas de plafond.
  credits?: { usage: number; limit: number | null; remaining: number | null }
  is_free_tier?: boolean
}

// Etat de la cle chez OpenRouter (GET /key) : credits consommes et surtout le quota
// journalier des modeles gratuits (20 req/min et 50 req/jour tant que le compte n'a
// pas achete 10 credits, 1000/jour ensuite). Les autres fournisseurs n'exposent rien
// d'equivalent, d'ou le null. Leve en cas d'erreur HTTP, le caller decide.
export async function fetchProviderQuota(cfg: ProviderConfig): Promise<ProviderQuota | null> {
  if (cfg.provider !== 'openrouter') return null
  const base = withVersionSegment(effectiveBaseUrl(cfg), 'v1')
  const res = await fetch(`${base}/key`, {
    headers: { Authorization: `Bearer ${cfg.api_key ?? ''}` },
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) throw new Error(`openrouter ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const payload: any = await res.json()
  const d = payload?.data ?? payload
  const f = d?.free_model_daily_requests

  // remaining peut manquer (la doc montre un exemple used > limit sans remaining) :
  // on le recalcule plutot que d'afficher un trou dans l'interface.
  const free = f && typeof f.limit === 'number'
    ? {
        used: Number(f.used ?? 0),
        limit: Number(f.limit),
        remaining: typeof f.remaining === 'number'
          ? Number(f.remaining)
          : Math.max(0, Number(f.limit) - Number(f.used ?? 0)),
      }
    : undefined

  return {
    free,
    credits: {
      usage: Number(d?.usage ?? 0),
      limit: typeof d?.limit === 'number' ? d.limit : null,
      remaining: typeof d?.limit_remaining === 'number' ? d.limit_remaining : null,
    },
    is_free_tier: !!d?.is_free_tier,
  }
}

// Fournisseur de secours : essayé par callLLM quand l'actif échoue (quota épuisé,
// passerelle injoignable). Colonne ajoutée à la volée, absente des anciennes bases.
export async function getFallbackProvider(): Promise<LlmProvider | null> {
  try {
    const { rows } = await db.execute('SELECT fallback_provider FROM llm_settings WHERE id = 1')
    const v = rows.length ? (rows[0] as any).fallback_provider : null
    return v && isLlmProvider(v) ? v : null
  } catch { return null }
}

interface CallOpts { system?: string; maxTokens?: number; timeoutMs?: number }

// Appel bas niveau d'un fournisseur donné avec une config explicite. Lève en cas
// d'erreur HTTP/réseau (le caller décide quoi en faire). Renvoie le texte produit.
export async function callProvider(
  cfg: ProviderConfig,
  prompt: string,
  opts: CallOpts = {}
): Promise<string> {
  const model = effectiveModel(cfg)
  const maxTokens = opts.maxTokens ?? 1024
  const system = opts.system
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 20000)

  if (cfg.provider === 'claude') {
    // L'API Anthropic expose /v1/messages sous la racine : on retire un /v1 final
    // deja saisi pour ne pas produire /v1/v1/messages.
    const base = effectiveBaseUrl(cfg).replace(/\/v1$/i, '')
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: {
        'x-api-key': cfg.api_key ?? '',
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        ...(system ? { system } : {}),
        messages: [{ role: 'user', content: prompt }],
      }),
      signal,
    })
    if (!res.ok) throw new Error(`claude ${res.status} (${base}): ${await res.text()}`)
    const data: any = await res.json()
    return data?.content?.[0]?.text ?? ''
  }

  if (OPENAI_DIALECT.includes(cfg.provider)) {
    const messages: any[] = []
    if (system) messages.push({ role: 'system', content: system })
    messages.push({ role: 'user', content: prompt })
    // Meme requete pour OpenAI et OpenRouter ; base_url permet en plus de viser
    // Groq, Together, LM Studio, vLLM, LiteLLM...
    const base = withVersionSegment(effectiveBaseUrl(cfg), 'v1')
    const post = (tokensField: 'max_tokens' | 'max_completion_tokens') =>
      fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.api_key ?? ''}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model, messages, [tokensField]: maxTokens }),
        signal,
      })

    let res = await post('max_tokens')
    // Les modeles OpenAI recents (serie o, gpt-5...) rejettent max_tokens et
    // exigent max_completion_tokens. On relance une fois avec le bon champ
    // plutot que de renvoyer une erreur a l'utilisateur.
    if (res.status === 400) {
      const detail = await res.text()
      if (detail.includes('max_completion_tokens')) {
        res = await post('max_completion_tokens')
      } else {
        throw new Error(`${cfg.provider} 400 (${base}): ${detail}`)
      }
    }
    if (!res.ok) throw new Error(`${cfg.provider} ${res.status} (${base}): ${await res.text()}`)
    const data: any = await res.json()
    return data?.choices?.[0]?.message?.content ?? ''
  }

  if (cfg.provider === 'gemini') {
    const base = withVersionSegment(effectiveBaseUrl(cfg), 'v1beta')
    const url = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cfg.api_key ?? '')}`
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      }),
      signal,
    })
    if (!res.ok) throw new Error(`gemini ${res.status} (${base}): ${await res.text()}`)
    const data: any = await res.json()
    return data?.candidates?.[0]?.content?.parts?.[0]?.text ?? ''
  }

  // ollama (local) : base_url obligatoire.
  const base = (cfg.base_url ?? '').replace(/\/+$/, '')
  if (!base) throw new Error('ollama: base_url manquante')
  const messages: any[] = []
  if (system) messages.push({ role: 'system', content: system })
  messages.push({ role: 'user', content: prompt })
  const res = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages, stream: false }),
    signal,
  })
  if (!res.ok) throw new Error(`ollama ${res.status}: ${await res.text()}`)
  const data: any = await res.json()
  return data?.message?.content ?? ''
}

// Point d'entrée pour le reste du Hub : essaie le fournisseur actif, puis celui de
// secours si l'actif échoue ou ne renvoie rien. Renvoie le texte, ou null si aucun
// des deux n'a répondu. Ne lève JAMAIS.
export async function callLLM(
  prompt: string,
  opts?: { system?: string; maxTokens?: number }
): Promise<string | null> {
  const order: LlmProvider[] = []
  try {
    const active = await getActiveProvider()
    if (active) order.push(active)
    const fallback = await getFallbackProvider()
    if (fallback && fallback !== active) order.push(fallback)
  } catch { return null }
  for (const provider of order) {
    try {
      const cfg = await getProviderConfig(provider)
      if (!isConfigured(cfg)) continue
      const text = await callProvider(cfg as ProviderConfig, prompt, opts)
      if (text) return text
    } catch (e) {
      console.warn(`[llm] ${provider} en échec : ${String((e as Error)?.message ?? e).slice(0, 160)}`)
    }
  }
  return null
}
