import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Users, X } from 'lucide-react'
import { api, gameCoverUrl, type SharedGame } from '../api'
import { useUser } from '../UserContext'

// Bandeau « partie partagée » : quand quelqu'un ouvre une partie à plusieurs dans FrontStation
// (mode hôte), tout le Hub le voit apparaître, quelle que soit la page. Chaque partie n'est
// annoncée qu'une fois par navigateur, et pas à celui qui l'a ouverte.
const POLL_MS = 8000
const SHOW_MS = 20000
const FRESH_MS = 10 * 60 * 1000   // une partie ouverte depuis plus longtemps n'est plus une nouvelle
const SEEN_KEY = 'hub.sharedGames.seen'

function loadSeen(): string[] {
  try { const v = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]'); return Array.isArray(v) ? v : [] } catch { return [] }
}

export default function SharedGameAlert() {
  const { currentUser } = useUser()
  const [shown, setShown] = useState<SharedGame | null>(null)
  const seen = useRef<string[]>(loadSeen())
  const hideTimer = useRef<number | undefined>(undefined)

  useEffect(() => {
    let alive = true
    const check = () => {
      if (document.hidden) return
      api.games.shared().then(list => {
        if (!alive) return
        const fresh = list.find(s =>
          !seen.current.includes(s.key)
          && Date.now() - s.started_at < FRESH_MS
          && (s.user_id == null || s.user_id !== currentUser?.id))
        if (!fresh) return
        seen.current = [...seen.current, fresh.key].slice(-50)
        try { localStorage.setItem(SEEN_KEY, JSON.stringify(seen.current)) } catch { /* stockage plein */ }
        setShown(fresh)
        window.clearTimeout(hideTimer.current)
        hideTimer.current = window.setTimeout(() => setShown(null), SHOW_MS)
      }).catch(() => { /* Hub injoignable : on réessaiera */ })
    }
    check()
    const id = window.setInterval(check, POLL_MS)
    return () => { alive = false; window.clearInterval(id) }
  }, [currentUser?.id])

  useEffect(() => () => window.clearTimeout(hideTimer.current), [])

  if (!shown) return null
  const cover = gameCoverUrl(shown.cover_path)
  return createPortal(
    <div role="status" aria-live="polite"
      className="fixed top-3 left-1/2 -translate-x-1/2 z-[110] w-[min(28rem,calc(100vw-1.5rem))] motion-safe:animate-[sharedIn_.35s_ease-out]">
      <style>{'@keyframes sharedIn{from{opacity:0;transform:translate(-50%,-12px)}to{opacity:1;transform:translate(-50%,0)}}'}</style>
      <div className="flex items-center gap-3 p-3 pr-2 rounded-xl bg-zinc-900/95 backdrop-blur border border-amber-500/50 shadow-2xl shadow-black/60">
        <div className="w-14 h-16 shrink-0 rounded-md bg-zinc-800 overflow-hidden flex items-center justify-center">
          {cover ? <img src={cover} alt="" className="w-full h-full object-contain" /> : <Users size={20} className="text-amber-400" />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-400">
            <Users size={12} /> Partie à plusieurs
          </div>
          <div className="text-sm text-white leading-snug">
            <span className="font-semibold">{shown.player || 'Quelqu\'un'}</span> ouvre une partie de <span className="font-semibold">{shown.name || 'un jeu'}</span>
          </div>
          <div className="text-xs text-zinc-400 leading-snug">
            {shown.platform ? `${shown.platform}, sur ${shown.device_name}` : `Sur ${shown.device_name}`}. Rejoins-la depuis l'accueil de FrontStation sur un PC.
          </div>
        </div>
        <button onClick={() => setShown(null)} aria-label="Fermer l'annonce"
          className="self-start w-9 h-9 shrink-0 flex items-center justify-center rounded-full text-zinc-400 hover:text-white hover:bg-zinc-800">
          <X size={16} />
        </button>
      </div>
    </div>,
    document.body,
  )
}
