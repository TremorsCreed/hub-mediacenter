import { useState } from 'react'
import { RefreshCw, WandSparkles, AlertCircle, Clapperboard } from 'lucide-react'
import type { RecoCard, RecoVerdict } from '../api'
import { Rail, RailLoading } from '../components/Rail'
import { RecoDetail, RecoFeaturedCard, RecoPosterCard, RecoUndoBar, FeaturedSkeletons } from '../components/RecoCards'
import Toast from '../components/Toast'
import { FAMILY_META, FAMILY_ORDER, useReco, useRecoWatch } from '../lib/reco'

// Page « Pour toi » : peu de propositions, belles, chacune avec sa raison.
// La une (3 grandes affiches), puis une rangée par famille non vide.
export default function ForYou() {
  const { data, loadError, undo, sendFeedback, undoFeedback, refresh } = useReco()
  const [open, setOpen] = useState<RecoCard | null>(null)
  const [watching, setWatching] = useState(false)
  const [toast, setToast] = useState<{ msg: string; ok: boolean } | null>(null)
  const flash = (msg: string, ok: boolean) => { setToast({ msg, ok }); setTimeout(() => setToast(null), 3500) }
  const watch = useRecoWatch(flash)

  const rows = data?.rows ?? null
  const families = FAMILY_ORDER.filter(f => (rows?.[f]?.length ?? 0) > 0)
  const hasContent = families.length > 0
  const computing = data?.status === 'computing'
  const initialLoading = !data && !loadError

  const onFeedback = async (card: RecoCard, verdict: RecoVerdict) => {
    setOpen(null)
    try { await sendFeedback(card, verdict) } catch (e) { flash(`Échec : ${(e as Error).message}`, false) }
  }
  const onWatch = async (card: RecoCard) => {
    setWatching(true)
    try { await watch(card) } finally { setWatching(false) }
    if (card.kind === 'movie') setOpen(null)
  }
  const onRefresh = () => { refresh().catch(e => flash(`Échec : ${(e as Error).message}`, false)) }

  const skeleton = (
    <>
      <section aria-hidden>
        <div className="h-4 w-24 rounded bg-zinc-800 mb-3" />
        <div className="flex gap-3 overflow-hidden md:grid md:grid-cols-3 md:gap-4 md:max-w-3xl"><FeaturedSkeletons /></div>
      </section>
      <div aria-hidden className="flex gap-3 overflow-hidden"><RailLoading /></div>
    </>
  )

  return (
    <div className="space-y-7 w-full">
      {/* En-tête */}
      <div className="flex items-center gap-3">
        <div className="mr-auto min-w-0">
          <h1 className="text-2xl font-semibold leading-tight">Pour toi</h1>
          <div className="text-xs text-zinc-500 italic">par L'Algorithme</div>
        </div>
        <button onClick={onRefresh} disabled={computing || initialLoading}
          title="Recalculer les suggestions"
          className="inline-flex items-center gap-1.5 min-h-11 px-3 rounded-full text-sm text-zinc-400 hover:text-amber-400 hover:bg-zinc-800/70 disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-zinc-400 transition-colors">
          <RefreshCw size={15} className={computing ? 'animate-spin' : ''} aria-hidden />
          <span>Actualiser</span>
        </button>
      </div>

      {initialLoading && skeleton}

      {loadError && !data && (
        <div role="alert" className="flex items-start gap-3 rounded-xl border border-red-900/60 bg-red-950/30 px-4 py-3 text-sm text-red-200">
          <AlertCircle size={18} className="shrink-0 mt-0.5" aria-hidden />
          <span>Impossible de charger tes suggestions : {loadError}</span>
        </div>
      )}

      {/* Premier calcul : rien à montrer encore. */}
      {computing && !hasContent && (
        <>
          <p className="text-sm text-zinc-300" role="status" aria-live="polite">L'Algorithme apprend tes goûts…</p>
          {skeleton}
        </>
      )}

      {data?.status === 'empty' && (
        <div className="flex flex-col items-center text-center gap-3 py-16 px-4">
          <Clapperboard size={36} className="text-zinc-700" aria-hidden />
          <p className="text-sm text-zinc-400 max-w-sm">Tes suggestions arriveront dès que tu auras regardé quelques films ou séries.</p>
        </div>
      )}

      {data?.status === 'error' && !hasContent && (
        <div role="alert" className="flex flex-col items-start gap-3 rounded-xl border border-red-900/60 bg-red-950/30 px-4 py-4 text-sm text-red-200">
          <div className="flex items-start gap-3">
            <AlertCircle size={18} className="shrink-0 mt-0.5" aria-hidden />
            <span>L'Algorithme n'a pas pu calculer tes suggestions{data.error ? ` : ${data.error}` : '.'}</span>
          </div>
          <button onClick={onRefresh}
            className="min-h-11 px-4 rounded-full bg-zinc-800 border border-zinc-700 text-zinc-200 hover:border-zinc-500 transition-colors">
            Réessayer
          </button>
        </div>
      )}

      {data?.status === 'ready' && !hasContent && (
        <p className="text-sm text-zinc-400 py-10 text-center">Rien de nouveau à te proposer pour le moment.</p>
      )}

      {hasContent && (
        <>
          {computing && (
            <p className="text-xs text-zinc-500 -mt-4" role="status" aria-live="polite">L'Algorithme met à jour tes suggestions…</p>
          )}
          {data?.status === 'error' && data.error && (
            <p className="text-xs text-red-300 -mt-4" role="alert">Dernière mise à jour impossible : {data.error}</p>
          )}

          {data!.featured.length > 0 && (
            <section aria-labelledby="pourtoi-une">
              <div className="flex items-center gap-2 mb-3">
                <WandSparkles size={15} className="text-amber-400" aria-hidden />
                <h2 id="pourtoi-une" className="text-sm font-medium uppercase tracking-widest text-zinc-400">À la une</h2>
              </div>
              <div className="flex gap-3 overflow-x-auto snap-x snap-mandatory scroll-px-4 scrollbar-thin -mx-4 px-4 pb-2 md:mx-0 md:px-0 md:pb-0 md:scroll-px-0 md:grid md:grid-cols-3 md:gap-4 md:max-w-3xl md:overflow-visible">
                {data!.featured.map(c => <RecoFeaturedCard key={`${c.kind}:${c.tmdb_id}`} card={c} onOpen={setOpen} />)}
              </div>
            </section>
          )}

          {families.map(f => (
            <Rail key={f} icon={FAMILY_META[f].icon} title={FAMILY_META[f].label} count={rows![f].length}>
              {rows![f].map(c => <RecoPosterCard key={`${c.kind}:${c.tmdb_id}`} card={c} onOpen={setOpen} />)}
            </Rail>
          ))}
        </>
      )}

      {open && <RecoDetail card={open} busy={watching} onClose={() => setOpen(null)} onWatch={onWatch} onFeedback={onFeedback} />}
      {undo && <RecoUndoBar undo={undo} onUndo={undoFeedback} />}
      {toast && <Toast msg={toast.msg} ok={toast.ok} />}
    </div>
  )
}
