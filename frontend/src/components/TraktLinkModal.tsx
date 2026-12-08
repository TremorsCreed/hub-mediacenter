import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { X, Loader2, ExternalLink, Check, AlertTriangle, KeyRound } from 'lucide-react'

type Phase = 'loading' | 'keys' | 'waiting' | 'linked' | 'expired' | 'denied' | 'error'

// Liaison d'un compte Trakt à un profil via le device flow (idéal TV) : on affiche
// un code que l'utilisateur saisit sur trakt.tv/activate, et on poll jusqu'à liaison.
// Chaque profil a sa propre app API Trakt : si ses clés manquent ou sont refusées,
// on les demande d'abord (Client ID + Client Secret copiés depuis trakt.tv).
export default function TraktLinkModal({ userId, name, onClose, onLinked }: {
  userId: number; name: string; onClose: () => void; onLinked: () => void
}) {
  const [start, setStart] = useState<{ user_code: string; verification_url: string; device_code: string; interval: number } | null>(null)
  const [phase, setPhase] = useState<Phase>('loading')
  const [errMsg, setErrMsg] = useState<string | null>(null)
  const [keys, setKeys] = useState({ client_id: '', client_secret: '' })
  const [keysHint, setKeysHint] = useState<string | null>(null)
  const [keysErr, setKeysErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelled = useRef(false)

  const stopPolling = () => { if (timer.current) clearTimeout(timer.current); timer.current = null }

  const showKeys = (msg: string | null) => {
    stopPolling()
    setKeysErr(msg)
    setPhase('keys')
  }

  const begin = async () => {
    stopPolling()
    setPhase('loading'); setErrMsg(null)
    try {
      const s = await api.trakt.auth.deviceStart(userId)
      if (cancelled.current) return
      setStart(s); setPhase('waiting')
      const poll = async () => {
        try {
          const r = await api.trakt.auth.devicePoll(s.device_code)
          if (cancelled.current) return
          if (r.status === 'linked') { setPhase('linked'); setTimeout(onLinked, 900); return }
          if (r.status === 'pending') { timer.current = setTimeout(poll, (s.interval || 5) * 1000); return }
          if (r.status === 'error' && r.reason === 'bad_secret') { showKeys('Trakt refuse le Client Secret. Vérifie-le et réessaie.'); return }
          setPhase(r.status) // expired | denied | error
        } catch {
          if (!cancelled.current) timer.current = setTimeout(poll, (s.interval || 5) * 1000)
        }
      }
      timer.current = setTimeout(poll, (s.interval || 5) * 1000)
    } catch (e: any) {
      if (cancelled.current) return
      const code = String(e?.message ?? '')
      if (code === 'trakt_app_missing') showKeys(null)
      else if (code === 'trakt_app_invalid') showKeys('Trakt ne reconnaît pas les clés actuelles de ce profil. Saisis celles de ton app Trakt.')
      else { setErrMsg(code || null); setPhase('error') }
    }
  }

  useEffect(() => {
    cancelled.current = false
    api.trakt.auth.app(userId).then(a => setKeysHint(a.configured ? a.client_id_hint : null)).catch(() => {})
    begin()
    return () => { cancelled.current = true; stopPolling() }
  }, [userId])

  const saveKeys = async () => {
    setSaving(true); setKeysErr(null)
    try {
      await api.trakt.auth.saveApp(userId, { client_id: keys.client_id.trim(), client_secret: keys.client_secret.trim() })
      setKeys({ client_id: '', client_secret: '' })
      setKeysHint(`${keys.client_id.trim().slice(0, 6)}…`)
      await begin()
    } catch (e: any) {
      setKeysErr(e?.message || 'Enregistrement impossible.')
    } finally { setSaving(false) }
  }

  const input = 'w-full bg-zinc-800 border border-zinc-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:border-zinc-500'

  return (
    <div className="fixed inset-0 z-[140] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-zinc-950 border border-zinc-800 rounded-xl w-full max-w-md" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-3 border-b border-zinc-800">
          <h3 className="font-semibold">Lier Trakt · {name}</h3>
          <button onClick={onClose} className="text-zinc-500 hover:text-zinc-300 p-1"><X size={18} /></button>
        </div>

        <div className="p-6 text-center space-y-4">
          {phase === 'loading' && <div className="flex justify-center py-6"><Loader2 size={22} className="animate-spin text-zinc-500" /></div>}

          {phase === 'keys' && (
            <div className="text-left space-y-3">
              <div className="flex items-center gap-2 text-sm font-medium"><KeyRound size={14} className="text-red-400" /> Clés de l'app Trakt de {name}</div>
              <p className="text-xs text-zinc-400">
                Connecté à Trakt avec le compte de {name}, ouvre cette page (elle n'est pas dans les menus), clique sur New Application, donne un nom et mets comme Redirect URI : <span className="text-zinc-200 select-all">urn:ietf:wg:oauth:2.0:oob</span>. Copie ensuite le Client ID et le Client Secret ici.
              </p>
              <a href="https://app.trakt.tv/oauth/applications/new" target="_blank" rel="noreferrer"
                className="inline-flex items-center gap-1.5 text-amber-400 hover:text-amber-300 text-xs">
                app.trakt.tv/oauth/applications/new <ExternalLink size={12} />
              </a>
              {keysErr && <p className="text-xs text-red-400">{keysErr}</p>}
              <div>
                <label className="text-xs text-zinc-500 block mb-1">Client ID</label>
                <input className={input} value={keys.client_id} autoComplete="off" spellCheck={false}
                  onChange={e => setKeys(k => ({ ...k, client_id: e.target.value }))}
                  placeholder={keysHint ? `actuel : ${keysHint}` : ''} />
              </div>
              <div>
                <label className="text-xs text-zinc-500 block mb-1">Client Secret</label>
                <input type="password" className={input} value={keys.client_secret} autoComplete="off"
                  onChange={e => setKeys(k => ({ ...k, client_secret: e.target.value }))} />
              </div>
              <div className="flex justify-end gap-2 pt-1">
                <button onClick={onClose} className="text-sm text-zinc-500 hover:text-zinc-300 px-3 py-1.5">Annuler</button>
                <button onClick={saveKeys} disabled={saving || keys.client_id.trim().length < 20 || keys.client_secret.trim().length < 20}
                  className="flex items-center gap-1.5 text-sm bg-amber-500 hover:bg-amber-400 text-black disabled:opacity-40 disabled:bg-zinc-700 disabled:text-zinc-400 px-4 py-1.5 rounded transition-colors">
                  {saving ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />} Enregistrer et lier
                </button>
              </div>
            </div>
          )}

          {phase === 'waiting' && start && (
            <>
              <p className="text-sm text-zinc-400">Sur ton téléphone ou ton ordi, va sur cette page et entre le code :</p>
              <a href={start.verification_url} target="_blank" rel="noreferrer"
                className="inline-flex items-center gap-1.5 text-amber-400 hover:text-amber-300 text-sm">
                {start.verification_url.replace(/^https?:\/\//, '')} <ExternalLink size={13} />
              </a>
              <div className="bg-zinc-900 border border-zinc-800 rounded-lg py-4">
                <div className="text-3xl font-bold tracking-[0.3em] text-zinc-100">{start.user_code}</div>
              </div>
              <div className="flex items-center justify-center gap-2 text-xs text-zinc-500">
                <Loader2 size={13} className="animate-spin" /> En attente de validation…
              </div>
              <button onClick={() => showKeys(null)} className="text-[11px] text-zinc-500 hover:text-zinc-300 underline">
                Changer les clés de l'app Trakt
              </button>
            </>
          )}

          {phase === 'linked' && (
            <div className="py-6 space-y-2">
              <div className="w-12 h-12 rounded-full bg-green-500/15 text-green-400 flex items-center justify-center mx-auto"><Check size={24} /></div>
              <p className="text-sm text-green-400">Compte Trakt lié à {name}.</p>
            </div>
          )}

          {(phase === 'expired' || phase === 'denied' || phase === 'error') && (
            <div className="py-6 space-y-2">
              <div className="w-12 h-12 rounded-full bg-red-500/15 text-red-400 flex items-center justify-center mx-auto"><AlertTriangle size={22} /></div>
              <p className="text-sm text-red-400">
                {phase === 'expired' ? 'Le code a expiré. Réessaie.' : phase === 'denied' ? 'Liaison refusée sur Trakt.' : 'Échec de la liaison.'}
              </p>
              {phase === 'error' && errMsg && <p className="text-xs text-zinc-500">{errMsg}</p>}
              <div className="flex justify-center gap-4">
                <button onClick={begin} className="text-xs text-zinc-300 hover:text-white underline">Réessayer</button>
                <button onClick={() => showKeys(null)} className="text-xs text-zinc-400 hover:text-zinc-200 underline">Changer les clés</button>
                <button onClick={onClose} className="text-xs text-zinc-400 hover:text-zinc-200 underline">Fermer</button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
