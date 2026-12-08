import { useEffect, useState } from 'react'
import { api, JellyfinConfigInfo, ServiceState } from '../api'
import { AlertCircle, CheckCircle2, ChevronDown, Loader2, Save, Undo2 } from 'lucide-react'
import ServiceDot from './ServiceDot'

// Serveur Jellyfin du Hub (Admin > Identifiants) : bibliothèque, reprise, pilotage des TV.
// Les valeurs saisies ici priment sur les variables de la stack, qui restent en secours.
// La clé n'est jamais renvoyée par le serveur : on n'en voit que les 4 derniers caractères.
export default function JellyfinCard({ service }: { service?: { state: ServiceState; detail: string } }) {
  const [open, setOpen] = useState(false)
  const [info, setInfo] = useState<JellyfinConfigInfo | null>(null)
  const [url, setUrl] = useState('')
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState<'test' | 'save' | 'reset' | null>(null)
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null)

  const apply = (i: JellyfinConfigInfo) => { setInfo(i); setUrl(i.url); setKey('') }

  useEffect(() => {
    api.plex.jellyfinConfig().then(apply).catch(() => setResult({ ok: false, message: 'Configuration Jellyfin indisponible.' }))
  }, [])

  const run = async (kind: 'test' | 'save' | 'reset') => {
    setBusy(kind); setResult(null)
    try {
      if (kind === 'test') {
        setResult(await api.plex.jellyfinTest(url.trim(), key.trim()))
      } else if (kind === 'save') {
        const r = await api.plex.jellyfinSave(url.trim(), key.trim())
        apply(r)
        setResult({ ok: true, message: `Enregistré. ${r.message}` })
      } else {
        if (!confirm('Oublier l\'adresse et la clé saisies ici ?\nLe Hub reviendra aux valeurs de la stack.')) return
        apply(await api.plex.jellyfinReset())
        setResult({ ok: true, message: 'Retour aux valeurs de la stack.' })
      }
    } catch (e: any) {
      setResult({ ok: false, message: e?.message || 'Échec.' })
    } finally { setBusy(null) }
  }

  const dirty = !!info && (url.trim().replace(/\/+$/, '') !== info.url || key.trim() !== '')
  // Tant que la clé vient de la stack, l'enregistrement demande de la saisir.
  const canSave = dirty && !!url.trim() && (key.trim() !== '' || info?.source === 'db')
  const origin = !info ? 'Vérification…'
    : info.source === 'db' ? 'Réglé ici'
    : info.source === 'env' ? 'Réglé par la stack'
    : 'Non configuré'
  const field = 'w-full bg-zinc-800 border border-zinc-700 rounded px-3 h-11 text-sm focus:outline-none focus:border-zinc-500'

  return (
    <section aria-labelledby="h-jellyfin" className="bg-zinc-900 border border-zinc-800 rounded-lg px-4 py-3 space-y-3">
      <button
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        aria-controls="jellyfin-form"
        className="w-full min-h-11 flex items-center gap-3 text-left"
      >
        <div className="flex-1 min-w-0">
          <h3 id="h-jellyfin" className="text-sm font-medium">Serveur Jellyfin</h3>
          <div className="text-xs text-zinc-500 mt-0.5 truncate">
            {info ? <><span className="font-mono">{info.url}</span> · </> : null}{origin}
            {info?.has_key ? <> · clé se terminant par <span className="font-mono">{info.key_hint}</span></> : null}
          </div>
        </div>
        <ServiceDot service={service} />
        <ChevronDown size={16} className={`text-zinc-500 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
      </button>

      {open && <div id="jellyfin-form" className="space-y-3">
      <p className="text-xs text-zinc-500">
        La bibliothèque du Hub, « Reprendre » et le pilotage des TV passent par ce serveur.
        L'adresse et la clé saisies ici priment sur celles de la stack et s'appliquent tout de suite, sans redéploiement.
      </p>

      <div className="space-y-2">
        <label className="block">
          <span className="text-xs text-zinc-400">Adresse du serveur</span>
          <input
            className={field}
            value={url}
            onChange={e => setUrl(e.target.value)}
            placeholder="http://192.168.1.15:8096"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <label className="block">
          <span className="text-xs text-zinc-400">Clé d'API</span>
          <input
            className={field}
            type="password"
            value={key}
            onChange={e => setKey(e.target.value)}
            placeholder={info?.has_key ? 'Laisser vide pour garder la clé actuelle' : 'Tableau de bord Jellyfin > Clés d\'API'}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
      </div>

      <div className="flex items-center gap-2 flex-wrap">
        <button
          onClick={() => run('test')}
          disabled={!!busy || !info}
          className="h-11 px-3 flex items-center gap-1.5 text-sm bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded transition-colors disabled:opacity-50"
        >
          {busy === 'test' ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />} Tester la connexion
        </button>
        <button
          onClick={() => run('save')}
          disabled={!!busy || !canSave}
          className="h-11 px-3 flex items-center gap-1.5 text-sm bg-amber-500 hover:bg-amber-400 text-black font-medium rounded transition-colors disabled:opacity-50"
        >
          {busy === 'save' ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Enregistrer
        </button>
        {info?.source === 'db' && info.env_available && (
          <button
            onClick={() => run('reset')}
            disabled={!!busy}
            className="h-11 px-2 flex items-center gap-1.5 text-xs text-zinc-500 hover:text-zinc-300 transition-colors disabled:opacity-50"
          >
            <Undo2 size={13} /> Revenir aux valeurs de la stack
          </button>
        )}
      </div>

      {dirty && !canSave && info?.source !== 'db' && (
        <p className="text-xs text-zinc-500">Pour changer l'adresse, saisis aussi la clé : celle de la stack ne se recopie pas toute seule.</p>
      )}

      {result && (
        <p role={result.ok ? 'status' : 'alert'} className={`text-xs flex items-center gap-1.5 ${result.ok ? 'text-green-400' : 'text-red-400'}`}>
          {result.ok ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />} {result.message}
        </p>
      )}
      </div>}
    </section>
  )
}
