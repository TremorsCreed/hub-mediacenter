import { useEffect, useRef, useState } from 'react'
import { api, GamePairing } from '../api'
import { useModalA11y } from '../useModalA11y'
import { X, Loader2, ExternalLink, Check, AlertTriangle } from 'lucide-react'

// Association d'un compte RomM à un profil par code (comme FrontStation) : on affiche
// le code et le lien de validation ; le backend sonde RomM jusqu'à validation, ici on
// ne fait que lire l'état.
export default function RommLinkModal({ userId, name, onClose, onLinked }: {
  userId: number; name: string; onClose: () => void; onLinked: () => void
}) {
  const [pairing, setPairing] = useState<GamePairing | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const ref = useModalA11y(true, onClose)

  useEffect(() => {
    let cancelled = false
    setPairing(null); setError(null)
    api.games.pair(userId).then(p => {
      if (cancelled) return
      setPairing(p)
      const poll = async () => {
        try {
          const s = await api.games.pairStatus(p.id)
          if (cancelled) return
          setPairing(s)
          if (s.status === 'ok') { setTimeout(onLinked, 900); return }
          if (s.status === 'pending') timer.current = setTimeout(poll, 2500)
        } catch (e: any) {
          if (!cancelled) setError(e.message || 'Suivi de l\'appairage impossible')
        }
      }
      timer.current = setTimeout(poll, 2500)
    }).catch(e => { if (!cancelled) setError(e.message || 'Impossible de démarrer l\'appairage') })
    return () => { cancelled = true; if (timer.current) clearTimeout(timer.current) }
  }, [userId, attempt])

  const status = error ? 'error' : (pairing?.status ?? 'loading')

  return (
    <div className="fixed inset-0 z-[140] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4" onClick={onClose}>
      <div ref={ref} role="dialog" aria-modal="true" aria-label={`Associer un compte RomM à ${name}`}
        className="bg-base border border-border rounded-xl w-full max-w-md" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-3 border-b border-border">
          <h3 className="font-semibold">Compte RomM · {name}</h3>
          <button onClick={onClose} aria-label="Fermer" className="text-muted hover:text-white p-2 -mr-2 tap-target"><X size={18} /></button>
        </div>

        <div className="p-6 text-center space-y-4" aria-live="polite">
          {status === 'loading' && <div className="flex justify-center py-6"><Loader2 size={22} className="animate-spin text-muted" /></div>}

          {status === 'pending' && pairing && (
            <>
              <p className="text-sm text-muted">Ouvre RomM, connecte-toi avec le compte à associer et valide ce code :</p>
              <a href={pairing.verification_url} target="_blank" rel="noreferrer"
                className="inline-flex items-center gap-1.5 text-accent hover:text-accent-hover text-sm underline-offset-2 hover:underline">
                Ouvrir la page de validation <ExternalLink size={13} />
              </a>
              <div className="bg-surface border border-border rounded-lg py-4">
                <div className="text-3xl font-bold tracking-[0.3em] text-zinc-100">{pairing.user_code}</div>
              </div>
              <div className="flex items-center justify-center gap-2 text-xs text-muted">
                <Loader2 size={13} className="animate-spin" /> En attente de validation…
              </div>
            </>
          )}

          {status === 'ok' && (
            <div className="flex flex-col items-center gap-2 py-4 text-success">
              <Check size={28} />
              <div className="text-sm text-zinc-100">Associé au compte RomM « {pairing?.username} »</div>
            </div>
          )}

          {(status === 'expired' || status === 'denied' || status === 'error') && (
            <div className="flex flex-col items-center gap-3 py-2">
              <AlertTriangle size={26} className="text-accent" />
              <div className="text-sm text-zinc-200">
                {status === 'expired' && 'Le code a expiré.'}
                {status === 'denied' && 'La demande a été refusée dans RomM.'}
                {status === 'error' && (error || pairing?.error || 'L\'appairage a échoué.')}
              </div>
              <button onClick={() => setAttempt(a => a + 1)}
                className="bg-accent text-black text-sm font-medium rounded px-4 py-2 hover:bg-accent-hover transition-colors">
                Réessayer
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
