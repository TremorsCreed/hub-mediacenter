import { useRef, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, Loader2, type LucideIcon } from 'lucide-react'

// Rangée horizontale de l'accueil (flèches au desktop, défilement à cran). Partagée
// entre l'accueil et la page « Pour toi ».
export function Rail({ icon: Icon, title, count, headerExtra, children }: { icon: LucideIcon; title: string; count?: number; headerExtra?: ReactNode; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const scroll = (dir: number) => ref.current?.scrollBy({ left: dir * ref.current.clientWidth * 0.8, behavior: 'smooth' })
  return (
    <section>
      <div className="flex items-center gap-x-2 gap-y-1 mb-3 flex-wrap">
        <Icon size={15} className="text-amber-400" />
        <h2 className="text-sm font-medium uppercase tracking-widest text-zinc-400">{title}</h2>
        {count != null && <span className="text-xs text-zinc-600">{count}</span>}
        <div className="ml-auto flex items-center gap-1">
          {headerExtra}
          <div className="hidden sm:flex gap-1">
            <button onClick={() => scroll(-1)} aria-label="Précédent"
              className="inline-flex items-center justify-center w-11 h-11 md:w-8 md:h-8 rounded-full text-zinc-500 hover:text-white hover:bg-zinc-800 transition-colors">
              <ChevronLeft size={16} />
            </button>
            <button onClick={() => scroll(1)} aria-label="Suivant"
              className="inline-flex items-center justify-center w-11 h-11 md:w-8 md:h-8 rounded-full text-zinc-500 hover:text-white hover:bg-zinc-800 transition-colors">
              <ChevronRight size={16} />
            </button>
          </div>
        </div>
      </div>
      <div ref={ref} className="flex gap-3 overflow-x-auto scrollbar-thin snap-x py-2 -mx-1 px-1">
        {children}
      </div>
    </section>
  )
}

// Placeholder de chargement d'une rangée : quelques vignettes grisées + spinner,
// affiché tant que le module charge (au lieu d'un trou ou d'un flash).
export function RailLoading({ wide }: { wide?: boolean }) {
  return (
    <>
      {Array.from({ length: 4 }).map((_, i) => (
        <div key={i} className={`relative ${wide ? 'w-60 aspect-video' : 'w-32 aspect-[2/3]'} shrink-0 rounded-lg bg-zinc-900 border border-zinc-800 overflow-hidden animate-pulse`}>
          {i === 0 && <div className="absolute inset-0 flex items-center justify-center"><Loader2 size={20} className="animate-spin text-amber-400/70" /></div>}
        </div>
      ))}
    </>
  )
}
