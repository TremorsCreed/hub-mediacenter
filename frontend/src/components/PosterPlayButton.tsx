import { Play, RotateCcw } from 'lucide-react'

// Bouton « lecture directe » posé au centre d'une pochette. Il est rendu à côté
// du bouton-carte (jamais dedans : un <button> dans un <button> est invalide),
// dans le même conteneur `.group relative` : cliquer le rond lance le média,
// cliquer ailleurs sur la pochette ouvre la fiche comme avant.
// Visible au survol / focus sur desktop, toujours visible sur tactile et TV
// (classe .reveal).
export default function PosterPlayButton({ onPlay, disabled, resume, label }: {
  onPlay: () => void
  disabled?: boolean
  resume?: boolean
  label: string
}) {
  const Icon = resume ? RotateCcw : Play
  return (
    <button
      type="button"
      onClick={e => { e.stopPropagation(); onPlay() }}
      // Empêche l'appui long du glisser-déposer de démarrer depuis le bouton.
      onPointerDown={e => e.stopPropagation()}
      disabled={disabled}
      title={resume ? `Reprendre ${label}` : `Lancer ${label}`}
      aria-label={resume ? `Reprendre ${label}` : `Lancer ${label}`}
      className="reveal absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-10 w-14 h-14 rounded-full flex items-center justify-center bg-black/55 backdrop-blur-sm border-2 border-white/85 text-white shadow-[0_0_18px_rgba(0,0,0,0.6)] hover:bg-amber-500 hover:border-amber-300 hover:text-zinc-950 hover:scale-110 focus-visible:bg-amber-500 focus-visible:text-zinc-950 transition-[background-color,color,border-color,transform] disabled:opacity-40"
    >
      <Icon size={22} fill={resume ? 'none' : 'currentColor'} className={resume ? '' : 'translate-x-[1px]'} />
    </button>
  )
}
