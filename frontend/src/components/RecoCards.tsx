import { useId } from 'react'
import { createPortal } from 'react-dom'
import { X, Play, ThumbsDown, Eye, Star, WandSparkles, Loader2 } from 'lucide-react'
import { api, type RecoCard, type RecoVerdict } from '../api'
import Artwork from './Artwork'
import { useModalA11y } from '../useModalA11y'
import { FAMILY_META, type RecoUndo } from '../lib/reco'

// Cartes et fiche des suggestions « Pour toi » (page dédiée et rangées de l'accueil).

const artKind = (c: RecoCard) => (c.kind === 'tv' ? 'series' : 'movie')

export function AvailabilityBadge({ available, className = '' }: { available: boolean; className?: string }) {
  return (
    <span className={`inline-flex items-center rounded px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide shadow ${
      available ? 'bg-emerald-600 text-white' : 'bg-zinc-800/90 text-zinc-300 backdrop-blur-sm'} ${className}`}>
      {available ? 'Disponible' : 'À ajouter'}
    </span>
  )
}

// Carte affiche d'une rangée (même gabarit que les rangées de l'accueil).
export function RecoPosterCard({ card, onOpen }: { card: RecoCard; onOpen: (c: RecoCard) => void }) {
  return (
    <button onClick={() => onOpen(card)}
      className="hover-pop group relative w-32 md:w-36 shrink-0 snap-start text-left">
      <div className="relative w-full aspect-[2/3] bg-zinc-900 border border-zinc-800 rounded-lg overflow-hidden group-hover:border-amber-500/60 transition-colors">
        <Artwork className="w-full h-full object-cover" thumb={card.poster} title={card.title} kind={artKind(card)}
          alt={`Affiche de ${card.title}`} />
        <AvailabilityBadge available={card.available} className="absolute top-1.5 left-1.5" />
      </div>
      <div className="text-xs mt-1.5 truncate">{card.title}</div>
      <div className="text-[10px] leading-snug text-zinc-500 line-clamp-2">{card.extra || card.why}</div>
    </button>
  )
}

// Grande carte « À la une » : affiche pleine, raison et précision par-dessus.
export function RecoFeaturedCard({ card, onOpen }: { card: RecoCard; onOpen: (c: RecoCard) => void }) {
  return (
    <button onClick={() => onOpen(card)}
      className="hover-pop group relative shrink-0 snap-start w-[62vw] max-w-[280px] md:w-auto md:max-w-none aspect-[2/3] rounded-xl overflow-hidden border border-zinc-800 hover:border-amber-500/60 bg-zinc-900 text-left transition-colors">
      <Artwork className="absolute inset-0 w-full h-full object-cover" thumb={card.poster} title={card.title} kind={artKind(card)}
        alt={`Affiche de ${card.title}`} loading="eager" />
      <div className="absolute inset-0 bg-gradient-to-t from-black/95 via-black/45 to-transparent" />
      <AvailabilityBadge available={card.available} className="absolute top-2 left-2" />
      <div className="absolute inset-x-0 bottom-0 p-3 md:p-4">
        {card.family && (
          <div className="text-[10px] uppercase tracking-widest text-amber-400 font-semibold mb-1">{FAMILY_META[card.family].label}</div>
        )}
        <div className="text-lg md:text-xl font-bold leading-tight line-clamp-2 drop-shadow">{card.title}</div>
        <div className="text-xs md:text-sm text-zinc-200 mt-1 line-clamp-3">{card.why}</div>
        {card.extra && <div className="text-xs text-amber-300 mt-1 font-medium">{card.extra}</div>}
      </div>
    </button>
  )
}

export function FeaturedSkeletons() {
  return (
    <>
      {Array.from({ length: 3 }).map((_, i) => (
        <div key={i} className="shrink-0 snap-start w-[62vw] max-w-[280px] md:w-auto md:max-w-none aspect-[2/3] rounded-xl bg-zinc-900 border border-zinc-800 animate-pulse" />
      ))}
    </>
  )
}

// Fiche d'une suggestion : panneau du bas sur mobile, modale centrée sur ordinateur.
// Échap ferme, focus piégé (useModalA11y).
export function RecoDetail({ card, busy, onClose, onWatch, onFeedback }: {
  card: RecoCard
  busy?: boolean
  onClose: () => void
  onWatch: (c: RecoCard) => void
  onFeedback: (c: RecoCard, v: RecoVerdict) => void
}) {
  const ref = useModalA11y(true, onClose)
  const titleId = useId()
  const meta = [card.year, card.genres.join(', ')].filter(Boolean).join(' · ')
  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-end md:items-center justify-center md:p-4">
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm animate-[fadein_150ms_ease-out]" onClick={onClose} aria-hidden />
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId}
        className="relative w-full md:max-w-2xl max-h-[92dvh] overflow-y-auto overscroll-contain bg-zinc-900 border border-zinc-700 rounded-t-2xl md:rounded-xl shadow-2xl animate-[slidein-up_220ms_ease-out] md:animate-[fadein_150ms_ease-out]">
        {card.backdrop && (
          <div className="relative h-28 md:h-44 overflow-hidden rounded-t-2xl md:rounded-t-xl" aria-hidden>
            <img src={api.iptv.imageUrl(card.backdrop)} alt="" className="w-full h-full object-cover opacity-60"
              onError={e => { e.currentTarget.style.display = 'none' }} />
            <div className="absolute inset-0 bg-gradient-to-t from-zinc-900 via-zinc-900/30 to-transparent" />
          </div>
        )}
        <button onClick={onClose} aria-label="Fermer"
          className="absolute top-2 right-2 w-11 h-11 flex items-center justify-center rounded-full bg-black/50 text-zinc-200 hover:text-white hover:bg-black/70 transition-colors">
          <X size={20} />
        </button>

        <div className={`px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] ${card.backdrop ? '-mt-10 md:-mt-14' : 'pt-5'} relative`}>
          <div className="flex gap-4">
            <div className="w-24 md:w-32 shrink-0 aspect-[2/3] rounded-lg overflow-hidden border border-zinc-700 bg-zinc-800 shadow-lg">
              <Artwork className="w-full h-full object-cover" thumb={card.poster} title={card.title} kind={artKind(card)}
                alt={`Affiche de ${card.title}`} loading="eager" />
            </div>
            <div className={`min-w-0 flex-1 ${card.backdrop ? 'pt-8 md:pt-12' : ''}`}>
              <h2 id={titleId} className="text-xl md:text-2xl font-bold leading-tight">{card.title}</h2>
              {meta && <div className="text-xs text-zinc-400 mt-1">{meta}</div>}
              <div className="flex items-center gap-2 mt-2 flex-wrap">
                <AvailabilityBadge available={card.available} />
                {card.vote > 0 && (
                  <span className="inline-flex items-center gap-1 text-xs text-zinc-300">
                    <Star size={12} className="text-amber-400" fill="currentColor" aria-hidden />
                    <span><span className="sr-only">Note </span>{card.vote.toFixed(1)} / 10</span>
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="mt-4 rounded-lg bg-amber-500/10 border border-amber-500/20 px-3 py-2.5">
            <div className="flex items-start gap-2 text-sm text-amber-100">
              <WandSparkles size={15} className="text-amber-400 shrink-0 mt-0.5" aria-hidden />
              <span>{card.why}</span>
            </div>
            {card.extra && <div className="text-xs text-amber-300 font-medium mt-1 ml-[23px]">{card.extra}</div>}
          </div>

          {card.overview && <p className="mt-4 text-sm text-zinc-300 leading-relaxed">{card.overview}</p>}
          {!card.available && (
            <p className="mt-3 text-xs text-zinc-500">Ce titre n'est pas encore dans la médiathèque du Hub.</p>
          )}

          <div className="mt-5 flex flex-col sm:flex-row gap-2">
            {card.available && (
              <button onClick={() => onWatch(card)} disabled={busy}
                className="inline-flex items-center justify-center gap-2 px-5 min-h-11 rounded-full bg-amber-500 text-zinc-950 font-semibold hover:bg-amber-400 disabled:opacity-50 transition-colors sm:mr-auto">
                {busy ? <Loader2 size={16} className="animate-spin" /> : <Play size={16} fill="currentColor" />}
                Regarder
              </button>
            )}
            <button onClick={() => onFeedback(card, 'no')}
              className="inline-flex items-center justify-center gap-2 px-4 min-h-11 rounded-full bg-zinc-800 border border-zinc-700 text-zinc-200 hover:border-zinc-500 transition-colors">
              <ThumbsDown size={15} aria-hidden /> Pas pour moi
            </button>
            <button onClick={() => onFeedback(card, 'seen')}
              className="inline-flex items-center justify-center gap-2 px-4 min-h-11 rounded-full bg-zinc-800 border border-zinc-700 text-zinc-200 hover:border-zinc-500 transition-colors">
              <Eye size={15} aria-hidden /> Déjà vu
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}

// Bandeau d'annulation après « Pas pour moi » ou « Déjà vu ». Placé au-dessus de la
// barre de lecture du bas.
export function RecoUndoBar({ undo, onUndo }: { undo: RecoUndo; onUndo: () => void }) {
  const msg = undo.verdict === 'no'
    ? `« ${undo.card.title} » ne te sera plus proposé`
    : `« ${undo.card.title} » noté comme déjà vu`
  return createPortal(
    <div role="status" aria-live="polite"
      className="fixed z-[110] left-1/2 -translate-x-1/2 bottom-24 w-[calc(100%-2rem)] max-w-md flex items-center gap-2 pl-4 pr-1.5 py-1.5 rounded-xl bg-zinc-800 border border-zinc-700 shadow-2xl animate-[fadein_150ms_ease-out]">
      <span className="flex-1 min-w-0 text-sm text-zinc-200 truncate">{msg}</span>
      <button onClick={onUndo}
        className="shrink-0 min-h-11 px-4 rounded-lg text-amber-400 font-semibold hover:bg-zinc-700 transition-colors">
        Annuler
      </button>
    </div>,
    document.body,
  )
}
