import { useCallback, useEffect, useState } from 'react'
import { api, LlmConfig, LlmProvider, LlmQuota, LlmTestResult } from '../api'
import { Brain, Save, Zap, Trash2, Loader2, CheckCircle2, AlertCircle, Star, LifeBuoy, Gauge, RefreshCw, ChevronDown } from 'lucide-react'

// Métadonnées d'affichage par fournisseur. Le modèle par défaut vient du serveur
// (default_model), pour que l'écran et le backend ne divergent plus.
const PROVIDERS: { id: LlmProvider; label: string; note?: string; accent: string; cloud: boolean; baseUrlHint?: string; keyHint?: string; hasQuota?: boolean }[] = [
  { id: 'claude', label: 'Claude', accent: '#d97757', cloud: true, baseUrlHint: 'https://api.anthropic.com' },
  { id: 'openai', label: 'ChatGPT', accent: '#10a37f', cloud: true, baseUrlHint: 'https://api.openai.com/v1' },
  { id: 'openrouter', label: 'OpenRouter', note: 'passerelle multi-modèles', accent: '#8b5cf6', cloud: true, baseUrlHint: 'https://openrouter.ai/api/v1', keyHint: 'sk-or-v1-…', hasQuota: true },
  { id: 'gemini', label: 'Gemini', accent: '#4285f4', cloud: true, baseUrlHint: 'https://generativelanguage.googleapis.com/v1beta' },
  { id: 'ollama', label: 'Ollama', note: 'auto-hébergé', accent: '#a1a1aa', cloud: false, baseUrlHint: 'http://192.168.1.x:11434' },
]

type Role = 'active' | 'fallback' | 'ready' | 'none'
const ROLE_RANK: Record<Role, number> = { active: 0, fallback: 1, ready: 2, none: 3 }

const INPUT = 'w-full h-11 bg-zinc-800 border border-zinc-700 rounded px-3 text-sm focus:outline-none focus:border-zinc-500'
const BTN = 'flex items-center justify-center gap-1.5 h-11 px-3 text-sm rounded transition-colors disabled:opacity-40'

// État de saisie local par carte (la clé n'est jamais relue depuis le serveur).
interface Draft { api_key: string; base_url: string; model: string }

function RoleBadge({ role }: { role: Role }) {
  if (role === 'active') return <span className="flex items-center gap-1 text-[10px] uppercase tracking-wider bg-amber-500 text-black rounded px-1.5 py-0.5 font-medium"><Star size={9} fill="currentColor" /> Actif</span>
  if (role === 'fallback') return <span className="flex items-center gap-1 text-[10px] uppercase tracking-wider border border-sky-500/60 text-sky-300 rounded px-1.5 py-0.5 font-medium"><LifeBuoy size={9} /> Secours</span>
  if (role === 'ready') return <span className="flex items-center gap-1 text-[10px] uppercase tracking-wider text-emerald-500"><CheckCircle2 size={10} /> Prêt</span>
  return <span className="text-[10px] uppercase tracking-wider text-zinc-600">Non configuré</span>
}

function ProviderCard({
  meta, config, role, hasActive, onChanged, onError,
}: {
  meta: typeof PROVIDERS[number]
  config: LlmConfig | undefined
  role: Role
  hasActive: boolean
  onChanged: () => void
  onError: (msg: string) => void
}) {
  const [draft, setDraft] = useState<Draft>({ api_key: '', base_url: '', model: '' })
  const [busy, setBusy] = useState<'save' | 'test' | 'remove' | 'role' | null>(null)
  const [test, setTest] = useState<LlmTestResult | null>(null)
  const [quota, setQuota] = useState<LlmQuota | null>(null)
  const [quotaLoading, setQuotaLoading] = useState(false)

  // (Re)synchronise les champs non secrets quand l'état serveur change.
  useEffect(() => {
    setDraft(d => ({ ...d, base_url: config?.base_url ?? '', model: config?.model && config.model !== config.default_model ? config.model : '' }))
  }, [config?.base_url, config?.model, config?.default_model])

  const hasKey = config?.has_key ?? false
  const configured = role !== 'none'
  // Ce que le test peut essayer : la saisie en cours, complétée par ce qui est enregistré.
  const testable = meta.cloud ? (hasKey || !!draft.api_key.trim()) : !!draft.base_url.trim()
  const dirty = !!draft.api_key.trim()
    || draft.base_url.trim() !== (config?.base_url ?? '')
    || draft.model.trim() !== (config?.model && config.model !== config.default_model ? config.model : '')

  const canQuota = !!meta.hasQuota && hasKey
  const loadQuota = useCallback(async () => {
    if (!canQuota) { setQuota(null); return }
    setQuotaLoading(true)
    try { setQuota(await api.llm.quota(meta.id)) }
    catch { setQuota(null) }
    finally { setQuotaLoading(false) }
  }, [canQuota, meta.id])
  useEffect(() => { loadQuota() }, [loadQuota])

  // null = suit l'état (ouvert seulement pour l'actif) ; sinon le choix de l'utilisateur.
  const [open, setOpen] = useState<boolean | null>(null)
  const shown = open ?? role === 'active'

  const runTest = async () => {
    setBusy('test'); setTest(null)
    try {
      setTest(await api.llm.test(meta.id, {
        api_key: draft.api_key.trim() || undefined,
        base_url: draft.base_url.trim(),
        model: draft.model.trim(),
      }))
    } catch (e: any) { setTest({ ok: false, error: e.message || 'Échec du test' }) }
    finally { setBusy(null) }
  }

  const save = async () => {
    setBusy('save')
    try {
      const input: { api_key?: string; base_url?: string | null; model?: string | null } = {
        base_url: draft.base_url.trim() || null,
        model: draft.model.trim() || null,
      }
      // Clé vide = on n'écrase pas la clé enregistrée côté serveur.
      if (draft.api_key.trim()) input.api_key = draft.api_key.trim()
      await api.llm.save(meta.id, input)
      setDraft(d => ({ ...d, api_key: '' }))
      onChanged()
    } catch (e: any) { setTest({ ok: false, error: e.message || 'Enregistrement impossible' }) }
    finally { setBusy(null) }
  }

  const setRole = async (fn: () => Promise<unknown>) => {
    setBusy('role')
    try { await fn(); onChanged() }
    catch (e: any) { onError(e.message || 'Changement impossible') }
    finally { setBusy(null) }
  }

  const remove = async () => {
    if (!confirm(`Oublier la configuration ${meta.label} (clé comprise) ?`)) return
    setBusy('remove')
    try { await api.llm.remove(meta.id); setTest(null); onChanged() }
    catch (e: any) { onError(e.message || 'Suppression impossible') }
    finally { setBusy(null) }
  }

  const model = config?.model || config?.default_model || ''

  return (
    <div className={`bg-zinc-900 border rounded-lg ${role === 'active' ? 'border-amber-500/60' : role === 'fallback' ? 'border-sky-500/40' : 'border-zinc-800'}`}>
      <button
        type="button"
        onClick={() => setOpen(!shown)}
        aria-expanded={shown}
        className="w-full min-h-11 px-4 py-2 flex items-center gap-2 text-left"
      >
        <Brain size={15} style={{ color: meta.accent }} className="shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-semibold">{meta.label}</span>
            {meta.note && <span className="text-[10px] text-zinc-600">{meta.note}</span>}
          </span>
          {configured && <span className="block text-[11px] text-zinc-500 font-mono truncate">{model}</span>}
        </span>
        <RoleBadge role={role} />
        <ChevronDown size={14} className={`text-zinc-500 shrink-0 transition-transform ${shown ? 'rotate-180' : ''}`} aria-hidden />
      </button>

      {shown && (
        <div className="px-4 pb-4 space-y-3">
          {meta.id === 'openrouter' && (
            <details className="text-xs text-zinc-500">
              <summary className="cursor-pointer text-zinc-400 py-2">À quoi sert OpenRouter ?</summary>
              <p className="pt-1">
                C'est une passerelle : une seule clé donne accès aux modèles de tous les éditeurs, dont des gratuits.
                Le champ Modèle y prend un nom préfixé (<code className="text-zinc-400">google/gemma-4-31b-it:free</code>),
                et <code className="text-zinc-400">openrouter/free</code> laisse la passerelle choisir un modèle gratuit disponible.
              </p>
            </details>
          )}

          {meta.cloud && (
            <div>
              <label className="text-xs text-zinc-500 block mb-1" htmlFor={`llm-key-${meta.id}`}>Clé d'API</label>
              <input
                id={`llm-key-${meta.id}`}
                type="password"
                autoComplete="off"
                className={INPUT}
                value={draft.api_key}
                onChange={e => setDraft(d => ({ ...d, api_key: e.target.value }))}
                placeholder={hasKey ? 'Clé enregistrée (laisser vide pour la garder)' : (meta.keyHint ?? 'sk-…')}
              />
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-zinc-500 block mb-1" htmlFor={`llm-url-${meta.id}`}>
                Adresse de l'API {meta.cloud && <span className="text-zinc-600">(vide = officielle)</span>}
              </label>
              <input
                id={`llm-url-${meta.id}`}
                className={INPUT}
                value={draft.base_url}
                onChange={e => setDraft(d => ({ ...d, base_url: e.target.value }))}
                placeholder={meta.baseUrlHint ?? ''}
              />
            </div>
            <div>
              <label className="text-xs text-zinc-500 block mb-1" htmlFor={`llm-model-${meta.id}`}>
                Modèle <span className="text-zinc-600">(vide = par défaut)</span>
              </label>
              <input
                id={`llm-model-${meta.id}`}
                className={INPUT}
                value={draft.model}
                onChange={e => setDraft(d => ({ ...d, model: e.target.value }))}
                placeholder={config?.default_model ?? ''}
              />
            </div>
          </div>
          {meta.cloud && meta.id !== 'openrouter' && (
            <p className="text-[11px] text-zinc-600">
              L'adresse sert aussi à passer par une passerelle compatible (Groq, LiteLLM, LM Studio) : la clé est alors celle de la passerelle.
            </p>
          )}

          {canQuota && (quotaLoading || quota?.free || quota?.error) && (
            <div className="text-[11px] rounded bg-zinc-950/60 border border-zinc-800 px-2 py-1.5 space-y-1.5">
              <div className="flex items-center gap-1.5 text-zinc-400">
                <Gauge size={11} className="shrink-0" />
                {quotaLoading && !quota ? (
                  <span className="text-zinc-600">Lecture du quota…</span>
                ) : quota?.free ? (
                  <span title="Compteur des modèles gratuits, remis à zéro chaque jour (heure UTC)">
                    <strong className="text-zinc-200">{quota.free.remaining}</strong>
                    <span className="text-zinc-600"> / {quota.free.limit}</span> requêtes gratuites restantes aujourd'hui
                  </span>
                ) : (
                  <span className="text-zinc-600">Quota indisponible{quota?.error && quota.error !== 'not_configured' ? ` (${quota.error})` : ''}</span>
                )}
                <button onClick={loadQuota} disabled={quotaLoading} aria-label="Rafraîchir le quota" title="Rafraîchir le quota" className="ml-auto w-11 h-8 flex items-center justify-center text-zinc-600 hover:text-zinc-300 disabled:opacity-40 transition-colors">
                  <RefreshCw size={12} className={quotaLoading ? 'animate-spin' : ''} />
                </button>
              </div>
              {quota?.free && quota.free.limit > 0 && (
                <div className="h-1 rounded-full bg-zinc-800 overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all"
                    style={{
                      width: `${Math.min(100, Math.max(0, (quota.free.remaining / quota.free.limit) * 100))}%`,
                      background: quota.free.remaining === 0 ? '#ef4444' : quota.free.remaining / quota.free.limit < 0.2 ? '#f59e0b' : meta.accent,
                    }}
                  />
                </div>
              )}
              {quota?.credits && quota.credits.remaining != null && (
                <div className="text-zinc-600">Crédits restants : {quota.credits.remaining.toFixed(2)}</div>
              )}
            </div>
          )}

          {test && (
            <div role="status" className={`text-xs rounded px-2 py-1.5 flex items-start gap-1.5 ${test.ok ? 'bg-emerald-950/40 text-emerald-300 border border-emerald-900/50' : 'bg-red-950/30 text-red-300 border border-red-900/40'}`}>
              {test.ok ? <CheckCircle2 size={12} className="mt-0.5 shrink-0" /> : <AlertCircle size={12} className="mt-0.5 shrink-0" />}
              {test.ok
                ? <span>Ça répond{test.model ? ` avec ${test.model}` : ''}{test.latency_ms != null ? ` en ${test.latency_ms} ms` : ''}{dirty ? '. Pense à enregistrer.' : '.'}</span>
                : <span>{test.error || 'Échec'}</span>}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button onClick={runTest} disabled={busy !== null || !testable} title={testable ? 'Essayer ces valeurs sans les enregistrer' : meta.cloud ? 'Saisis d\'abord une clé' : 'Saisis d\'abord l\'adresse du serveur'} className={`${BTN} bg-zinc-800 hover:bg-zinc-700`}>
              {busy === 'test' ? <Loader2 size={13} className="animate-spin" /> : <Zap size={13} />} Tester
            </button>
            <button onClick={save} disabled={busy !== null || !dirty} className={`${BTN} bg-amber-500 hover:bg-amber-400 text-black disabled:bg-zinc-700 disabled:text-zinc-400`}>
              {busy === 'save' ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />} Enregistrer
            </button>
            {configured && role !== 'active' && (
              <button onClick={() => setRole(() => api.llm.setActive(meta.id))} disabled={busy !== null} className={`${BTN} text-zinc-300 hover:text-amber-400 border border-zinc-700`}>
                <Star size={13} /> Activer
              </button>
            )}
            {configured && role === 'ready' && hasActive && (
              <button onClick={() => setRole(() => api.llm.setFallback(meta.id))} disabled={busy !== null} title="Utilisé automatiquement quand le fournisseur actif ne répond pas" className={`${BTN} text-zinc-300 hover:text-sky-300 border border-zinc-700`}>
                <LifeBuoy size={13} /> Mettre en secours
              </button>
            )}
            {role === 'fallback' && (
              <button onClick={() => setRole(() => api.llm.setFallback(null))} disabled={busy !== null} className={`${BTN} text-zinc-400 hover:text-zinc-200`}>
                Retirer du secours
              </button>
            )}
            {(configured || (config && (config.base_url || (config.model && config.model !== config.default_model)))) && (
              <button onClick={remove} disabled={busy !== null} aria-label={`Oublier ${meta.label}`} title="Oublier ce fournisseur" className="ml-auto w-11 h-11 flex items-center justify-center text-zinc-600 hover:text-red-400 transition-colors disabled:opacity-40">
                {busy === 'remove' ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

export default function AdminLlm() {
  const [configs, setConfigs] = useState<LlmConfig[]>([])
  const [err, setErr] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)

  const load = () => api.llm.list().then(c => { setConfigs(c); setErr(null) }).catch(e => setErr(e.message)).finally(() => setLoaded(true))
  useEffect(() => { load() }, [])

  const roleOf = (meta: typeof PROVIDERS[number]): Role => {
    const c = configs.find(x => x.provider === meta.id)
    if (!c) return 'none'
    if (c.active) return 'active'
    if (c.fallback) return 'fallback'
    return (meta.cloud ? c.has_key : !!c.base_url) ? 'ready' : 'none'
  }
  const hasActive = configs.some(c => c.active)
  // L'actif en premier, puis le secours, puis ce qui est prêt.
  const ordered = [...PROVIDERS].sort((a, b) => ROLE_RANK[roleOf(a)] - ROLE_RANK[roleOf(b)])

  return (
    <div className="space-y-4 max-w-3xl">
      <h1 className="text-2xl font-bold tracking-tight">IA</h1>
      <p className="text-sm text-zinc-400">
        Le fournisseur actif répond aux demandes d'IA du Hub ; celui de secours prend le relais s'il échoue.
      </p>

      {loaded && !hasActive && !err && (
        <div className="text-xs rounded px-3 py-2 bg-zinc-900 border border-zinc-800 text-zinc-400">
          Aucun fournisseur actif pour l'instant : configure une carte, teste-la, enregistre, puis active-la.
        </div>
      )}

      {err && (
        <div role="alert" className="text-xs rounded px-3 py-2 bg-red-950/30 text-red-300 border border-red-900/40 flex items-center gap-1.5">
          <AlertCircle size={13} /> {err}
        </div>
      )}

      <div className="space-y-3">
        {ordered.map(meta => (
          <ProviderCard
            key={meta.id}
            meta={meta}
            config={configs.find(c => c.provider === meta.id)}
            role={roleOf(meta)}
            hasActive={hasActive}
            onChanged={load}
            onError={setErr}
          />
        ))}
      </div>
    </div>
  )
}
