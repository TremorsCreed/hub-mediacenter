import { useEffect, useRef, useState } from 'react'
import { api, PlexAccountStatus } from '../api'
import { ExternalLink, LogOut, RefreshCw } from 'lucide-react'

// Compte Plex du Hub (Admin > Identifiants). Il sert à « Découvrir », au pilotage des
// clients Plex et au suivi de leurs sessions. L'interrupteur le met en veille sans le
// délier : le jeton est conservé côté serveur et reprend du service à la réactivation.
export default function PlexAccountCard() {
  const [status, setStatus] = useState<PlexAccountStatus | null>(null)
  const [pin, setPin] = useState<{ pin: string; auth_url: string; id: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const loadStatus = () => api.plex.plexStatus().then(setStatus).catch(() => setErr('État du compte Plex indisponible.'))

  useEffect(() => {
    loadStatus()
    return () => { if (pollRef.current) clearInterval(pollRef.current) }
  }, [])

  const linked = !!status && (status.connected || !!status.disabled)

  const startAuth = async () => {
    setErr(null)
    try {
      const data = await api.plex.startPin()
      setPin(data)
      pollRef.current = setInterval(async () => {
        const result = await api.plex.pollPin(data.id).catch(() => ({ done: false }))
        if (result.done) {
          clearInterval(pollRef.current!)
          setPin(null)
          await loadStatus()
        }
      }, 2500)
    } catch (e: any) {
      setErr(e?.message || 'plex.tv ne répond pas.')
    }
  }

  const toggle = async () => {
    if (!status) return
    setBusy(true); setErr(null)
    try {
      await api.plex.setEnabled(!status.connected)
      await loadStatus()
      // Le menu (Découvertes) se recale au prochain changement de page ou retour sur l'onglet.
    } catch (e: any) {
      setErr(e?.message || 'Changement impossible.')
    } finally { setBusy(false) }
  }

  const disconnect = async () => {
    if (!confirm('Délier le compte Plex ?\nIl faudra refaire l\'autorisation sur plex.tv pour le relier.')) return
    await api.plex.disconnect()
    await loadStatus()
  }

  return (
    <section aria-labelledby="h-plex" className={`bg-zinc-900 border border-zinc-800 rounded-lg px-4 py-3 space-y-3 ${status?.disabled ? 'opacity-80' : ''}`}>
      <div className="flex items-center gap-2">
        <div className="flex-1 min-w-0">
          <h3 id="h-plex" className="text-sm font-medium flex items-center gap-2">
            Compte Plex
            {status?.disabled && <span className="text-[10px] uppercase tracking-wide text-zinc-400 border border-zinc-700 rounded px-1.5 py-0.5">Désactivé</span>}
          </h3>
          <div className="text-xs text-zinc-500 mt-0.5">
            {!status ? 'Vérification…' : status.connected ? 'Connecté' : status.disabled ? 'Lié, en veille' : 'Non connecté'}
            {linked && status?.server_url ? <> · <span className="font-mono">{status.server_url}</span></> : null}
          </div>
        </div>
        {linked && (
          <button
            role="switch"
            aria-checked={!!status?.connected}
            disabled={busy}
            onClick={toggle}
            title={status?.connected ? 'Mettre le compte Plex en veille sans le délier' : 'Réactiver le compte Plex'}
            aria-label={status?.connected ? 'Désactiver le compte Plex' : 'Réactiver le compte Plex'}
            className="h-11 px-2 flex items-center shrink-0 disabled:opacity-50"
          >
            <span className={`w-9 h-5 rounded-full flex items-center px-0.5 transition-colors ${status?.connected ? 'bg-amber-500 justify-end' : 'bg-zinc-700 justify-start'}`}>
              <span className="w-4 h-4 rounded-full bg-white" />
            </span>
          </button>
        )}
      </div>

      <p className="text-xs text-zinc-500">
        Sert à « Découvrir » (où un titre est disponible), au pilotage des clients Plex et au suivi de leurs lectures.
        La bibliothèque du Hub, elle, vient de Jellyfin. En veille, ces fonctions sont à l'arrêt et le compte reste lié.
      </p>

      {err && <p role="alert" className="text-xs text-red-400">{err}</p>}

      {pin && (
        <div className="bg-zinc-800 rounded-lg p-4 space-y-3">
          <div className="text-xs text-zinc-400">Entre ce code sur plex.tv pour autoriser le Hub :</div>
          <div className="text-3xl font-mono font-bold tracking-widest text-white text-center py-2">{pin.pin}</div>
          <a
            href={pin.auth_url}
            target="_blank"
            rel="noreferrer"
            className="flex items-center justify-center gap-2 w-full bg-amber-500 hover:bg-amber-400 text-black text-sm font-medium px-4 py-2 rounded transition-colors"
          >
            <ExternalLink size={14} /> Ouvrir plex.tv pour autoriser
          </a>
          <div className="flex items-center gap-2 text-xs text-zinc-500 justify-center">
            <RefreshCw size={11} className="animate-spin" /> En attente de l'autorisation…
          </div>
        </div>
      )}

      {status && !linked && !pin && (
        <button onClick={startAuth} className="bg-amber-500 hover:bg-amber-400 text-black text-sm font-medium px-4 h-11 rounded transition-colors">
          Connecter Plex
        </button>
      )}

      {linked && (
        <button onClick={disconnect} className="flex items-center gap-1.5 h-11 text-xs text-zinc-500 hover:text-red-400 transition-colors">
          <LogOut size={12} /> Délier le compte
        </button>
      )}
    </section>
  )
}
