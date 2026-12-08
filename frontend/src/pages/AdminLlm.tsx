import { useCallback, useEffect, useState } from 'react'
import { api, LlmConfig, LlmProvider, LlmQuota, LlmTestResult } from '../api'
import { Brain, Plug, Zap, Trash2, Loader2, CheckCircle2, AlertCircle, Star, Gauge, RefreshCw, ChevronDown } from 'lucide-react'

// Métadonnées d'affichage par fournisseur. base_url surtout utile à Ollama (auto-hébergé).
const PROVIDERS: { id: LlmProvider; label: string; note?: string; accent: string; modelHint: string; cloud: boolean; baseUrlHint?: string; keyHint?: string; hasQuota?: boolean }[] = [
  { id: 'claude',  label: 'Claude',  accent: '#d97757', modelHint: 'claude-sonnet-4-5', cloud: true, baseUrlHint: 'https://api.anthropic.com' },
  { id: 'openai',  label: 'ChatGPT', accent: '#10a37f', modelHint: 'gpt-4o-mini', cloud: true, baseUrlHint: 'https://api.openai.com/v1' },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    note: 'passerelle multi-modèles',
    accent: '#8b5cf6',
    modelHint: 'openrouter/free',
    cloud: true,
    baseUrlHint: 'https://openrouter.ai/api/v1',
    keyHint: 'sk-or-v1-…',
    // Seul fournisseur a exposer son quota restant (GET /key).
    hasQuota: true,
  },
  { id: 'gemini',  label: 'Gemini',  accent: '#4285f4', modelHint: 'gemini-2.0-flash', cloud: true, baseUrlHint: 'https://generativelanguage.googleapis.com/v1beta' },
  { id: 'ollama',  label: 'Ollama',  accent: '#a1a1aa', modelHint: 'llama3.1', cloud: false, baseUrlHint: 'http://192.168.1.x:11434' },
]

// État de saisie local par carte (la clé n'est jamais relue depuis le serveur).
interface Draft { api_key: string; base_url: string; model: string }

function ProviderCard({
  meta, config, onSaved, onActive,
}: {
  meta: typeof PROVIDERS[number]
  config: LlmConfig | undefined
  onSaved: () => void
  onActive: () => void
}) {
  const [draft, setDraft] = useState<Draft>({ api_key: '', base_url: '', model: '' })
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [test, setTest] = useState<LlmTestResult | null>(null)
  const [removing, setRemoving] = useState(false)
  const [quota, setQuota] = useState<LlmQuota | null>(null)
  const [quotaLoading, setQuotaLoading] = useState(false)

  // (Re)synchronise les champs non secrets quand l'état serveur change.
  useEffect(() => {
    setDraft(d => ({ ...d, base_url: config?.base_url ?? '', model: config?.model ?? '' }))
  }, [config?.base_url, config?.model])

  const hasKey = config?.has_key ?? false
  const isActive = config?.active ?? false
  // Ollama n'exige pas de clé : configurable dès qu'une base_url est posée.
  const configured = meta.cloud ? hasKey : !!(config?.base_url || draft.base_url.trim())

  // Quota restant : seulement pour les fournisseurs qui savent le dire, et seulement
  // si une cle est enregistree (sinon l'appel ne peut rien renvoyer).
  const canQuota = !!meta.hasQuota && hasKey
  const loadQuota = useCallback(async () => {
    if (!canQuota) { setQuota(null); return }
    setQuotaLoading(true)
    try { setQuota(await api.llm.quota(meta.id)) }
    catch { setQuota(null) }
    finally { setQuotaLoading(false) }
  }, [canQuota, meta.id])

  useEffect(() => { loadQuota() }, [loadQuota])

  const save = async () => {
    setSaving(true); setTest(null)
    try {
      const input: { api_key?: string; base_url?: string | null; model?: string | null } = {
        base_url: draft.base_url.trim() || null,
        model: draft.model.trim() || null,
      }
      // Clé vide = on n'écrase pas la clé enregistrée côté serveur.
      if (draft.api_key.trim()) input.api_key = draft.api_key.trim()
      await api.llm.save(meta.id, input)
      setDraft(d => ({ ...d, api_key: '' }))
      onSaved()
      loadQuota()
    } catch (e: any) {
      setTest({ ok: false, error: e.message || 'Échec' })
    } finally { setSaving(false) }
  }

  const runTest = async () => {
    setTesting(true); setTest(null)
    try { setTest(await api.llm.test(meta.id)); loadQuota() }
    catch (e: any) { setTest({ ok: false, error: e.message || 'Échec du test' }) }
    finally { setTesting(false) }
  }

  // null = suit l'état (ouvert si actif ou configuré) ; sinon le choix de l'utilisateur.
  const [open, setOpen] = useState<boolean | null>(null)
  const shown = open ?? (isActive || configured)

  const remove = async () => {
    if (!confirm(`Oublier la configuration ${meta.label} (clé comprise) ?`)) return
    setRemoving(true)
    try { await api.llm.remove(meta.id); setTest(null); onSaved() }
    catch (e: any) { setTest({ ok: false, error: e.message }) }
    finally { setRemoving(false) }
  }

  return (
    <div className={`bg-zinc-900 border rounded-lg p-4 space-y-3 ${isActive ? 'border-amber-500/60' : 'border-zinc-800'}`}>
      {/* En-tête cliquable : les fournisseurs non utilisés restent repliés. */}
      <button
        type="button"
        onClick={() => setOpen(!shown)}
        aria-expanded={shown}
        className="w-full min-h-8 flex items-center gap-2 text-left"
      >
        <Brain size={15} style={{ color: meta.accent }} />
        <span className="text-sm font-semibold">{meta.label}</span>
        {meta.note && <span className="text-[10px] text-zinc-600">{meta.note}</span>}
        {isActive && (
          <span className="flex items-center gap-1 text-[10px] uppercase tracking-wider bg-amber-500 text-black rounded px-1.5 py-0.5 font-medium">
            <Star size={9} fill="currentColor" /> Actif
          </span>
        )}
        {configured && !isActive && (
          <span className="text-[10px] uppercase tracking-wider text-emerald-500 ml-auto flex items-center gap-1">
            <CheckCircle2 size={10} /> Configuré
          </span>
        )}
        <ChevronDown size={14} className={`text-zinc-500 shrink-0 transition-transform ${configured && !isActive ? '' : 'ml-auto'} ${shown ? 'rotate-180' : ''}`} aria-hidden />
      </button>

      {shown && (<div className="space-y-3">
      {meta.cloud && (
        <div>
          <label className="text-xs text-zinc-500 block mb-1">Clé API</label>
          <input
            type="password"
            className="w-full bg-zinc-800 border border-zinc-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:border-zinc-500"
            value={draft.api_key}
            onChange={e => setDraft(d => ({ ...d, api_key: e.target.value }))}
            placeholder={hasKey ? 'clé enregistrée (laisser vide pour garder)' : (meta.keyHint ?? 'sk-…')}
          />
        </div>
      )}

      <div className="grid grid-cols-2 gap-3">
        <div className={meta.cloud ? '' : 'col-span-2'}>
          <label className="text-xs text-zinc-500 block mb-1">
            Base URL {meta.cloud ? <span className="text-zinc-600">(vide = API officielle)</span> : ''}
          </label>
          <input
            className="w-full bg-zinc-800 border border-zinc-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:border-zinc-500"
            value={draft.base_url}
            onChange={e => setDraft(d => ({ ...d, base_url: e.target.value }))}
            placeholder={meta.baseUrlHint ?? 'défaut'}
          />
        </div>
        <div className={meta.cloud ? '' : 'col-span-2'}>
          <label className="text-xs text-zinc-500 block mb-1">Modèle</label>
          <input
            className="w-full bg-zinc-800 border border-zinc-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:border-zinc-500"
            value={draft.model}
            onChange={e => setDraft(d => ({ ...d, model: e.target.value }))}
            placeholder={meta.modelHint}
          />
        </div>
      </div>

      {/* Quota restant (OpenRouter) : le compteur des modeles :free se remet a zero
          chaque jour UTC, d'ou l'infobulle qui le precise. */}
      {canQuota && (quotaLoading || quota?.free || quota?.error) && (
        <div className="text-[11px] rounded bg-zinc-950/60 border border-zinc-800 px-2 py-1.5 space-y-1.5">
          <div className="flex items-center gap-1.5 text-zinc-400">
            <Gauge size={11} className="shrink-0" />
            {quotaLoading && !quota ? (
              <span className="text-zinc-600">lecture du quota…</span>
            ) : quota?.free ? (
              <span title="Compteur des modèles :free, remis à zéro chaque jour UTC">
                <strong className="text-zinc-200">{quota.free.remaining}</strong>
                <span className="text-zinc-600"> / {quota.free.limit}</span> requêtes gratuites restantes aujourd'hui
              </span>
            ) : (
              <span className="text-zinc-600">
                quota indisponible{quota?.error && quota.error !== 'not_configured' ? ` (${quota.error})` : ''}
              </span>
            )}
            <button
              onClick={loadQuota}
              disabled={quotaLoading}
              title="Rafraîchir le quota"
              className="ml-auto text-zinc-600 hover:text-zinc-300 disabled:opacity-40 transition-colors"
            >
              <RefreshCw size={10} className={quotaLoading ? 'animate-spin' : ''} />
            </button>
          </div>

          {quota?.free && quota.free.limit > 0 && (
            <div className="h-1 rounded-full bg-zinc-800 overflow-hidden">
              <div
                className="h-full rounded-full transition-all"
                style={{
                  width: `${Math.min(100, Math.max(0, (quota.free.remaining / quota.free.limit) * 100))}%`,
                  background:
                    quota.free.remaining === 0 ? '#ef4444'
                    : quota.free.remaining / quota.free.limit < 0.2 ? '#f59e0b'
                    : meta.accent,
                }}
              />
            </div>
          )}

          {quota?.credits && quota.credits.remaining != null && (
            <div className="text-zinc-600">crédits restants : {quota.credits.remaining.toFixed(2)}</div>
          )}
        </div>
      )}

      {/* Résultat du test : latence + extrait, ou erreur */}
      {test && (
        <div className={`text-xs rounded px-2 py-1.5 flex items-start gap-1.5 ${test.ok ? 'bg-emerald-950/40 text-emerald-300 border border-emerald-900/50' : 'bg-red-950/30 text-red-300 border border-red-900/40'}`}>
          {test.ok ? <CheckCircle2 size={12} className="mt-0.5 shrink-0" /> : <AlertCircle size={12} className="mt-0.5 shrink-0" />}
          {test.ok
            ? <span>OK {test.latency_ms != null ? `(${test.latency_ms} ms)` : ''}{test.sample ? ` : « ${test.sample.slice(0, 80)} »` : ''}</span>
            : <span>{test.error || 'Échec'}</span>}
        </div>
      )}

      <div className="flex items-center gap-2 pt-1">
        <button
          onClick={save}
          disabled={saving}
          className="flex items-center gap-1.5 text-sm bg-amber-500 hover:bg-amber-400 text-black disabled:opacity-40 disabled:bg-zinc-700 disabled:text-zinc-400 px-3 py-1.5 rounded transition-colors"
        >
          {saving ? <Loader2 size={13} className="animate-spin" /> : <Plug size={13} />} Connecter
        </button>
        <button
          onClick={runTest}
          disabled={testing || !configured}
          title={configured
            ? 'Tester la connexion'
            : draft.api_key.trim()
              ? "Clique d'abord sur « Connecter » pour enregistrer la clé"
              : "Configure d'abord le fournisseur"}
          className="flex items-center gap-1.5 text-sm bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 px-3 py-1.5 rounded transition-colors"
        >
          {testing ? <Loader2 size={13} className="animate-spin" /> : <Zap size={13} />} Tester
        </button>
        {!isActive && (
          <button
            onClick={onActive}
            disabled={!configured}
            title={configured ? 'Définir comme fournisseur actif' : 'Configure d\'abord le fournisseur'}
            className="flex items-center gap-1.5 text-sm text-zinc-400 hover:text-amber-400 disabled:opacity-40 px-2 py-1.5 transition-colors"
          >
            <Star size={13} /> Définir actif
          </button>
        )}
        {(configured || (config && (config.base_url || config.model))) && (
          <button
            onClick={remove}
            disabled={removing}
            title="Oublier ce fournisseur"
            className="text-zinc-600 hover:text-red-400 transition-colors p-1 ml-auto"
          >
            {removing ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
          </button>
        )}
      </div>
      </div>)}
    </div>
  )
}

export default function AdminLlm() {
  const [configs, setConfigs] = useState<LlmConfig[]>([])
  const [err, setErr] = useState<string | null>(null)

  const load = () => api.llm.list().then(c => { setConfigs(c); setErr(null) }).catch(e => setErr(e.message))
  useEffect(() => { load() }, [])

  const byId = (id: LlmProvider) => configs.find(c => c.provider === id)

  const setActive = async (id: LlmProvider) => {
    try { await api.llm.setActive(id); await load() } catch (e: any) { setErr(e.message) }
  }

  return (
    <div className="space-y-4 max-w-3xl">
      <h1 className="text-2xl font-bold tracking-tight">IA</h1>
      <p className="text-xs text-zinc-500">
        Fournisseurs d'IA utilisés par le companion (résolution des partages, fiches). Renseigne une clé (cloud) ou une base URL (Ollama auto-hébergé), teste la connexion, puis choisis le fournisseur actif.
      </p>

      <p className="text-xs text-zinc-500 border-l-2 border-zinc-800 pl-3">
        <strong className="text-zinc-400">OpenRouter</strong> est une passerelle : une seule clé
        (<code className="text-zinc-400">sk-or-v1-…</code>) donne accès au catalogue de tous les éditeurs, dont des
        modèles gratuits. Le champ Modèle y prend un nom préfixé (<code className="text-zinc-400">google/gemma-4-31b-it:free</code>),
        et <code className="text-zinc-400">openrouter/free</code> laisse la passerelle choisir un modèle gratuit disponible.
        Le champ <strong className="text-zinc-400">Base URL</strong> des autres cartes sert au même usage pour une
        passerelle non listée (Groq, Together, LiteLLM) ou un serveur local (LM Studio, vLLM) : la clé et la
        facturation sont alors celles de cette passerelle, pas celles du fournisseur d'origine.
      </p>

      {err && (
        <div className="text-xs rounded px-3 py-2 bg-red-950/30 text-red-300 border border-red-900/40 flex items-center gap-1.5">
          <AlertCircle size={13} /> {err}
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {PROVIDERS.map(meta => (
          <ProviderCard
            key={meta.id}
            meta={meta}
            config={byId(meta.id)}
            onSaved={load}
            onActive={() => setActive(meta.id)}
          />
        ))}
      </div>
    </div>
  )
}
