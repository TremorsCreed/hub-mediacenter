import { useCallback, useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from 'react'
import {
  Gamepad2, Joystick, Search, Play, Loader2, AlertCircle, Library, ChevronLeft, ChevronRight, ChevronDown,
  X, MonitorPlay, Users, Square, Check, Link2, History, Heart, FolderHeart,
} from 'lucide-react'
import {
  api, gameCoverUrl, GameApiError, GameAccount, GameCollection, GamePlatform, GameRom, GameRomDetail, GameTarget, GameRequest,
} from '../api'
import { useUser } from '../UserContext'
import { usePersistedState } from '../usePersistedState'
import { useCurrentDeviceId } from '../usePersistentDevice'
import { useModalA11y } from '../useModalA11y'
import { PosterSkeletons } from '../components/Skeleton'
import MobileSheet from '../components/MobileSheet'
import RommLinkModal from '../components/RommLinkModal'
import Toast from '../components/Toast'
import { useModuleLabel } from '../useModules'

const PAGE_SIZE = 48

// ── Jaquette avec repli ──────────────────────────────────────────────────────
// Cadrage repris de FrontStation (lui-même calqué sur la galerie de RomM) : hauteur fixe,
// largeur = hauteur x proportions réelles de l'image, mesurées au chargement (l'API ne donne
// pas les dimensions). Rien n'est rogné : une boîte SNES reste en paysage, un boîtier DS
// reste presque carré.
const DEFAULT_RATIO = 2 / 3
const clampRatio = (r: number) => Math.min(1.8, Math.max(0.5, r))
const ratioCache = new Map<string, number>()

const ratioOf = (path: string | null) => (path && ratioCache.get(path)) || DEFAULT_RATIO

function useCoverRatio(path: string | null, onMeasured?: () => void) {
  const [ratio, setRatio] = useState(() => ratioOf(path))
  useEffect(() => { setRatio(ratioOf(path)) }, [path])
  const onLoad = (e: SyntheticEvent<HTMLImageElement>) => {
    const { naturalWidth: w, naturalHeight: h } = e.currentTarget
    if (!path || !w || !h) return
    const r = clampRatio(w / h)
    const changed = Math.abs(r - ratioOf(path)) > 0.01
    ratioCache.set(path, r)
    setRatio(r)
    if (changed) onMeasured?.()
  }
  return { ratio, onLoad }
}

function Cover({ path, alt, className = '', onLoad }: {
  path: string | null; alt: string; className?: string; onLoad?: (e: SyntheticEvent<HTMLImageElement>) => void
}) {
  const [err, setErr] = useState(false)
  if (!path || err) {
    return <div className={`flex items-center justify-center bg-surface-2 text-zinc-600 ${className}`}><Gamepad2 size={32} /></div>
  }
  return <img src={gameCoverUrl(path)} alt={alt} loading="lazy" onLoad={onLoad} onError={() => setErr(true)} className={`object-contain ${className}`} />
}

// Tuile : la jaquette à ses proportions, le titre dessous. Hauteur donnée par la classe
// (rangée qui défile) ou en pixels par la grille justifiée ; la largeur suit les proportions.
function GameCard({ game, onOpen, heightClass = 'h-44 md:h-52', height, onMeasured }: {
  game: GameRom; onOpen: (g: GameRom) => void; heightClass?: string; height?: number; onMeasured?: () => void
}) {
  const { ratio, onLoad } = useCoverRatio(game.cover_small, onMeasured)
  return (
    <button
      onClick={() => onOpen(game)}
      title={game.name}
      className="group shrink-0 flex flex-col text-left transition active:scale-[0.97]"
    >
      <div className={`relative ${height ? '' : heightClass} rounded-lg overflow-hidden bg-surface-2 ring-1 ring-border group-hover:ring-accent/70 group-focus-visible:ring-2 group-focus-visible:ring-accent`}
        style={height ? { height, width: height * ratio } : { aspectRatio: ratio }}>
        <Cover path={game.cover_small} alt="" className="w-full h-full" onLoad={onLoad} />
        <div className="absolute inset-0 bg-black/60 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity flex items-center justify-center">
          <Play size={28} className="text-white fill-white" />
        </div>
      </div>
      {/* Largeur 0 + min-w-full : le titre prend la largeur de la jaquette sans l'élargir. */}
      <div className="w-0 min-w-full pt-1.5">
        <p className="text-xs font-medium text-zinc-200 truncate leading-tight">{game.name}</p>
        <p className="text-[10px] text-muted truncate mt-0.5">{game.platform_name}</p>
      </div>
    </button>
  )
}

// ── Grille justifiée ─────────────────────────────────────────────────────────
// Comme une galerie photo : espace fixe entre les jaquettes, et chaque rangée pleine prend
// la hauteur qui la fait finir pile au bord droit (proche de la hauteur visée). Toutes les
// rangées sont donc alignées des deux côtés ; la dernière garde la hauteur visée.
const GRID_GAP = 12
const MAX_STRETCH = 1.25   // une rangée ne grandit pas au-delà de 125 % de la hauteur visée

// Rangée horizontale (favoris, derniers joués) : masquée quand elle est vide.
function GameRow({ label, icon, games, named, onOpen }: { label: string; icon: ReactNode; games: GameRom[] | null; named: (g: GameRom) => GameRom; onOpen: (g: GameRom) => void }) {
  if (games !== null && games.length === 0) return null
  return (
    <section aria-label={label}>
      <h2 className="flex items-center gap-1.5 text-xs uppercase tracking-widest text-muted mb-2">{icon} {label}</h2>
      {games === null ? (
        <div className="flex gap-3 overflow-hidden">{Array.from({ length: 8 }).map((_, i) => <div key={i} className="h-36 md:h-40 shrink-0 aspect-[2/3] rounded-lg bg-surface-2 animate-pulse" />)}</div>
      ) : (
        <div className="flex items-start gap-3 overflow-x-auto pb-2 -mx-1 px-1">
          {games.map(g => <GameCard key={g.id} game={named(g)} onOpen={onOpen} heightClass="h-36 md:h-40" />)}
        </div>
      )}
    </section>
  )
}

function JustifiedGrid({ games, onOpen, dim }: { games: GameRom[]; onOpen: (g: GameRom) => void; dim?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [, setTick] = useState(0)
  const raf = useRef(0)
  // Une jaquette mesurée change sa largeur : on recalcule les rangées (une fois par image).
  const remeasure = useCallback(() => {
    cancelAnimationFrame(raf.current)
    raf.current = requestAnimationFrame(() => setTick(t => t + 1))
  }, [])
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => setWidth(Math.floor(e.contentRect.width)))
    ro.observe(el)
    return () => { ro.disconnect(); cancelAnimationFrame(raf.current) }
  }, [])

  const target = width < 640 ? 150 : 200
  const rows: { items: GameRom[]; height: number }[] = []
  if (width > 0) {
    let row: GameRom[] = []
    let sum = 0
    const fit = (n: number, s: number) => (width - GRID_GAP * (n - 1)) / s
    for (const g of games) {
      const r = ratioOf(g.cover_small)
      if (row.length && (sum + r) * target + GRID_GAP * row.length > width) {
        // Rangée pleine : on garde la version (avec ou sans cette jaquette) dont la hauteur
        // est la plus proche de la hauteur visée.
        const hWithout = fit(row.length, sum)
        const hWith = fit(row.length + 1, sum + r)
        if (Math.abs(hWith - target) < Math.abs(hWithout - target)) {
          rows.push({ items: [...row, g], height: hWith }); row = []; sum = 0; continue
        }
        rows.push({ items: row, height: Math.min(hWithout, target * MAX_STRETCH) }); row = []; sum = 0
      }
      row.push(g); sum += r
    }
    if (row.length) rows.push({ items: row, height: Math.min(target, fit(row.length, sum)) })
  }

  return (
    <div ref={ref} className={`flex flex-col gap-4 ${dim ? 'opacity-60' : ''}`}>
      {rows.map((r, i) => (
        <div key={i} className="flex items-start" style={{ gap: GRID_GAP }}>
          {r.items.map(g => <GameCard key={g.id} game={g} onOpen={onOpen} height={r.height} onMeasured={remeasure} />)}
        </div>
      ))}
    </div>
  )
}

// ── Suivi d'une demande de lancement ─────────────────────────────────────────
const STATE_LABEL: Record<string, string> = {
  sent: 'Lancement…',
  starting: 'Préparation du jeu…',
  playing: 'En jeu',
  ended: 'Partie terminée',
  error: 'Échec du lancement',
}

function RequestStatus({ req, deviceName, deviceId, onQuit }: { req: string; deviceName: string; deviceId: string; onQuit: () => void }) {
  const [r, setR] = useState<GameRequest | null>(null)
  const [lost, setLost] = useState(false)
  const [quitting, setQuitting] = useState(false)

  useEffect(() => {
    let alive = true
    let t: ReturnType<typeof setTimeout>
    const tick = async () => {
      try {
        const s = await api.games.request(req)
        if (!alive) return
        setR(s)
        if (s.state === 'ended' || s.state === 'error') return
      } catch (e) {
        if (!alive) return
        if (e instanceof GameApiError && e.code.startsWith('http_404')) { setLost(true); return }
      }
      t = setTimeout(tick, 1500)
    }
    tick()
    return () => { alive = false; clearTimeout(t) }
  }, [req])

  const state = r?.state ?? 'sent'
  const active = state === 'sent' || state === 'starting' || state === 'playing'
  const quit = async () => {
    setQuitting(true)
    try { await api.games.quit(deviceId); onQuit() } catch { /* le statut reflétera l'état réel */ } finally { setQuitting(false) }
  }

  if (lost) return <div className="text-sm text-muted">Cette demande n'est plus suivie.</div>
  return (
    <div className="space-y-2" role="status" aria-live="polite">
      <div className={`flex items-center gap-2 text-sm font-medium ${state === 'error' ? 'text-danger' : state === 'playing' ? 'text-success' : 'text-zinc-200'}`}>
        {active && state !== 'playing' && <Loader2 size={15} className="animate-spin" />}
        {state === 'playing' && <Check size={15} />}
        {state === 'error' && <AlertCircle size={15} />}
        <span>{STATE_LABEL[state]} sur {deviceName}</span>
      </div>
      {state === 'error' && r?.message && <p className="text-xs text-danger/90">{r.message}</p>}
      {state === 'ended' && r?.minutes != null && <p className="text-xs text-muted">{Math.max(1, Math.round(r.minutes))} min de jeu.</p>}
      {state === 'ended' && r?.message && <p className="text-xs text-muted">{r.message}</p>}
      {(state === 'starting' || state === 'playing') && (
        <button onClick={quit} disabled={quitting}
          className="inline-flex items-center gap-2 min-h-11 px-3 rounded border border-border text-sm text-zinc-200 hover:border-danger hover:text-danger transition-colors disabled:opacity-50">
          {quitting ? <Loader2 size={14} className="animate-spin" /> : <Square size={14} fill="currentColor" />} Quitter la partie
        </button>
      )}
    </div>
  )
}

// ── Fiche d'un jeu ───────────────────────────────────────────────────────────
function GameDetail({ game, onClose, onAccountError }: { game: GameRom; onClose: () => void; onAccountError: (e: unknown) => boolean }) {
  const { currentUser } = useUser()
  const ref = useModalA11y(true, onClose)
  const [detail, setDetail] = useState<GameRomDetail | null>(null)
  const [targets, setTargets] = useState<GameTarget[] | null>(null)
  // Lecteur choisi dans la barre « lecture en cours », la référence pour tout le Hub.
  const deviceId = useCurrentDeviceId()
  const [host, setHost] = useState(false)
  const [launching, setLaunching] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [launched, setLaunched] = useState<{ req: string; deviceId: string } | null>(null)

  useEffect(() => {
    let alive = true
    api.games.rom(game.id).then(d => { if (alive) setDetail(d) }).catch(e => { if (alive) onAccountError(e) })
    api.games.devices().then(({ devices }) => { if (alive) setTargets(devices) })
      .catch(() => { if (alive) setTargets([]) })
    return () => { alive = false }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [game.id])

  const chosen = targets?.find(t => t.id === deviceId)
  const g = detail ?? game
  const meta = detail ? [
    detail.first_release_date ? String(new Date(Number(detail.first_release_date) < 1e11 ? Number(detail.first_release_date) * 1000 : detail.first_release_date).getFullYear()) : '',
    ...(detail.genres ?? []).slice(0, 3),
  ].filter(Boolean) : []

  const play = async () => {
    if (!chosen || launching) return
    setLaunching(true); setError(null)
    try {
      const { req } = await api.games.play({ device_id: chosen.id, rom_id: game.id, ...(host ? { mode: 'host' as const } : {}) })
      setLaunched({ req, deviceId: chosen.id })
    } catch (e) {
      if (!onAccountError(e)) setError((e as Error).message || 'Lancement impossible')
    } finally { setLaunching(false) }
  }

  return (
    <div className="fixed inset-0 z-[100] bg-black/70 backdrop-blur-sm flex items-end md:items-center justify-center md:p-4" onClick={onClose}>
      <div ref={ref} role="dialog" aria-modal="true" aria-label={game.name}
        className="bg-surface border border-border md:rounded-xl rounded-t-xl w-full max-w-2xl max-h-[92dvh] overflow-y-auto relative"
        onClick={e => e.stopPropagation()}>
        <button onClick={onClose} aria-label="Fermer" className="absolute top-2 right-2 z-10 w-11 h-11 flex items-center justify-center text-muted hover:text-white"><X size={20} /></button>

        <div className="flex flex-col sm:flex-row gap-4 p-4 sm:p-5">
          {/* Jaquette entière, à ses proportions, dans un cadre de 176 x 240 px au plus. */}
          <div className="shrink-0 mx-auto sm:mx-0 flex items-start justify-center sm:w-44">
            <Cover path={g.cover_large ?? g.cover_small} alt={game.name}
              className="max-w-[176px] max-h-[240px] w-auto h-auto rounded-lg ring-1 ring-border bg-surface-2" />
          </div>
          <div className="min-w-0 flex-1 space-y-3">
            <div className="pr-8">
              <h2 className="text-lg font-bold text-white leading-tight">{game.name}</h2>
              <p className="text-xs text-muted mt-1">{[game.platform_name, ...meta].join(' · ')}</p>
            </div>
            {g.summary && <p className="text-xs text-zinc-300 leading-relaxed line-clamp-6">{g.summary}</p>}
            {detail && (detail.companies.length > 0 || detail.player_count) && (
              <p className="text-[11px] text-muted">
                {detail.companies.slice(0, 2).join(', ')}{detail.companies.length > 0 && detail.player_count ? ' · ' : ''}{detail.player_count ? `${detail.player_count} joueur(s)` : ''}
              </p>
            )}
          </div>
        </div>

        <div className="border-t border-border p-4 sm:p-5 space-y-4">
          {launched ? (
            <>
              <RequestStatus req={launched.req} deviceId={launched.deviceId}
                deviceName={targets?.find(t => t.id === launched.deviceId)?.name ?? 'l\'appareil'} onQuit={() => { /* l'état se met à jour via le suivi */ }} />
              <button onClick={() => setLaunched(null)} className="text-xs text-muted hover:text-white underline underline-offset-2">Relancer ou changer d'appareil</button>
            </>
          ) : (
            <>
              <div className="flex items-center gap-2 min-h-11 text-sm">
                <MonitorPlay size={15} className="shrink-0 text-muted" />
                {targets === null ? (
                  <span className="h-4 w-40 rounded bg-surface-2 animate-pulse" />
                ) : chosen ? (
                  <span className="min-w-0">
                    <span className="text-zinc-200">Jouer sur <span className="font-semibold text-white">{chosen.name}</span></span>
                    {!chosen.supported && <span className="block text-xs text-danger/90">{chosen.reason}</span>}
                    {chosen.supported && !chosen.online && <span className="block text-xs text-danger/90">Ce lecteur est hors ligne.</span>}
                  </span>
                ) : (
                  <span className="text-muted">Aucun lecteur choisi.</span>
                )}
              </div>
              {targets !== null && (!chosen || !chosen.supported || !chosen.online) && (
                <p className="text-xs text-muted -mt-2">Change de lecteur dans la barre de lecture{targets.some(t => t.supported && t.online) ? ` (possible : ${targets.filter(t => t.supported && t.online).map(t => t.name).join(', ')})` : ''}.</p>
              )}

              <label className="flex items-center gap-2 min-h-11 cursor-pointer w-fit">
                <input type="checkbox" className="accent-amber-500 w-4 h-4" checked={host} onChange={e => setHost(e.target.checked)} />
                <Users size={15} className="text-muted" />
                <span className="text-sm text-zinc-200">Jouer à plusieurs</span>
                <span className="text-[11px] text-muted">(ouvre une partie réseau)</span>
              </label>

              {error && <div role="alert" className="flex items-center gap-2 text-xs text-danger bg-danger/10 border border-danger/30 rounded p-2"><AlertCircle size={14} className="shrink-0" />{error}</div>}
              {!currentUser && <p className="text-xs text-muted">Choisis un profil pour jouer.</p>}

              <button onClick={play} disabled={!chosen || !chosen.supported || !chosen.online || launching}
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 min-h-11 px-6 rounded bg-accent text-black text-sm font-semibold hover:bg-accent-hover disabled:opacity-40 disabled:cursor-not-allowed transition-colors">
                {launching ? <Loader2 size={16} className="animate-spin" /> : <Play size={16} fill="currentColor" />} Jouer
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

// ── Page ─────────────────────────────────────────────────────────────────────
export default function Games() {
  const { currentUser } = useUser()
  const [account, setAccount] = useState<GameAccount | null>(null)
  const [linkOpen, setLinkOpen] = useState(false)
  const [platforms, setPlatforms] = useState<GamePlatform[]>([])
  const [platformId, setPlatformId] = usePersistedState<number>('hub.games.platform', 0) // 0 = toutes
  // Collections du joueur dans RomM ; 0 = aucune choisie. Console et collection s'excluent.
  const [collections, setCollections] = useState<GameCollection[]>([])
  const [collectionId, setCollectionId] = useState(0)
  const moduleLabel = useModuleLabel('games', 'RomM')
  const [q, setQ] = useState('')
  const [debouncedQ, setDebouncedQ] = useState('')
  const [items, setItems] = useState<GameRom[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [recent, setRecent] = useState<GameRom[] | null>(null)
  const [favorites, setFavorites] = useState<GameRom[] | null>(null)
  const [opened, setOpened] = useState<GameRom | null>(null)
  const [toast, setToast] = useState<{ msg: string; ok: boolean } | null>(null)
  const [platformsCollapsed, setPlatformsCollapsed] = useState(false)
  const [platSheetOpen, setPlatSheetOpen] = useState(false)
  const sentinelRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const fetchedRef = useRef(0)
  const seqRef = useRef(0)

  const flash = (msg: string, ok: boolean) => { setToast({ msg, ok }); setTimeout(() => setToast(null), 3500) }

  // Erreurs liées au compte (non associé / jeton expiré) : on bascule sur l'invitation.
  // Retourne vrai si l'erreur a été prise en charge.
  const handleAccountError = useCallback((e: unknown): boolean => {
    if (e instanceof GameApiError && (e.code === 'not_linked' || e.code === 'token_expired')) {
      setAccount(a => ({ ...(a ?? { linked: false }), linked: e.code === 'token_expired' ? true : false, expired: e.code === 'token_expired' }))
      return true
    }
    return false
  }, [])

  const loadAccount = useCallback(() => {
    api.games.account().then(setAccount).catch(() => setAccount({ linked: false }))
  }, [])
  useEffect(() => { loadAccount() }, [loadAccount, currentUser?.id])

  const ready = !!account?.linked && !account.expired
  const acctKey = account?.username ?? ''

  // Consoles + derniers joués
  useEffect(() => {
    if (!ready) return
    api.games.platforms().then(p => {
      setPlatforms(p)
      if (platformId && !p.some(x => x.id === platformId)) setPlatformId(0)
    }).catch(e => { if (!handleAccountError(e)) setError((e as Error).message) })
    api.games.collections().then(c => { setCollections(c); setCollectionId(id => (c.some(x => x.id === id) ? id : 0)) }).catch(() => setCollections([]))
    setRecent(null)
    api.games.recent().then(setRecent).catch(e => { if (!handleAccountError(e)) setRecent([]) })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, acctKey])

  // Favoris de la console choisie (ou de toutes), comme la rangée de FrontStation.
  useEffect(() => {
    if (!ready) return
    let alive = true
    setFavorites(null)
    api.games.roms({ platform_id: platformId || undefined, favorite: true, limit: 200, offset: 0 })
      .then(r => { if (alive) setFavorites(r.items) })
      .catch(() => { if (alive) setFavorites([]) })
    return () => { alive = false }
  }, [ready, acctKey, platformId])

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q.trim()), 300)
    return () => clearTimeout(t)
  }, [q])

  // Liste (réinitialisée quand les filtres changent)
  useEffect(() => {
    if (!ready) return
    const seq = ++seqRef.current
    setLoading(true); setError(null); setItems([]); setTotal(0); fetchedRef.current = 0
    api.games.roms({ platform_id: platformId || undefined, collection_id: collectionId || undefined, q: debouncedQ || undefined, limit: PAGE_SIZE, offset: 0 })
      .then(r => {
        if (seq !== seqRef.current) return
        setItems(r.items); setTotal(r.total); fetchedRef.current = r.offset + r.limit
      })
      .catch(e => { if (seq === seqRef.current && !handleAccountError(e)) setError((e as Error).message) })
      .finally(() => { if (seq === seqRef.current) setLoading(false) })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, acctKey, platformId, collectionId, debouncedQ])

  const hasMore = fetchedRef.current < total
  const loadMore = useCallback(() => {
    if (loadingMore || loading || fetchedRef.current >= total) return
    const seq = seqRef.current
    const offset = fetchedRef.current
    setLoadingMore(true)
    api.games.roms({ platform_id: platformId || undefined, collection_id: collectionId || undefined, q: debouncedQ || undefined, limit: PAGE_SIZE, offset })
      .then(r => {
        if (seq !== seqRef.current) return
        setItems(prev => [...prev, ...r.items]); fetchedRef.current = offset + r.limit
      })
      .catch(() => { /* la prochaine intersection réessaiera */ })
      .finally(() => setLoadingMore(false))
  }, [loadingMore, loading, total, platformId, collectionId, debouncedQ])

  useEffect(() => {
    const el = sentinelRef.current
    if (!el) return
    const obs = new IntersectionObserver(([e]) => { if (e.isIntersecting) loadMore() }, { root: contentRef.current, rootMargin: '300px' })
    obs.observe(el)
    return () => obs.disconnect()
  }, [loadMore, ready])

  const current = platforms.find(p => p.id === platformId)
  const currentCollection = collections.find(c => c.id === collectionId)
  // Nom de console distingué par le Hub (Arcade CPS1, CPS2...) plutôt que celui du jeu.
  const platformNames = new Map(platforms.map(p => [p.id, p.name]))
  const named = (g: GameRom): GameRom => ({ ...g, platform_name: (g.platform_id != null && platformNames.get(g.platform_id)) || g.platform_name })

  const platformsList = (collapsed: boolean) => (
    <nav className="flex-1 py-1 overflow-y-auto" aria-label="Consoles et collections">
      {[{ id: 0, name: 'Toutes les consoles', rom_count: 0 }, ...platforms].map(p => {
        const active = platformId === p.id && !collectionId
        return (
          <button key={p.id}
            onClick={() => { setPlatformId(p.id); setCollectionId(0); setPlatSheetOpen(false) }}
            title={collapsed ? p.name : undefined}
            aria-current={active ? 'true' : undefined}
            className={`w-full flex items-center py-3 text-sm transition-colors text-left border-l-2 ${collapsed ? 'justify-center px-0' : 'gap-2.5 px-4'} ${
              active ? 'bg-surface-2 text-white border-accent' : 'text-muted hover:text-zinc-200 hover:bg-surface-2/50 border-transparent'
            }`}>
            {p.id === 0 ? <Library size={15} strokeWidth={1.8} /> : <Gamepad2 size={15} strokeWidth={1.8} />}
            {!collapsed && <span className="truncate flex-1">{p.name}</span>}
            {!collapsed && p.rom_count > 0 && <span className="text-[10px] text-zinc-600 tabular-nums">{p.rom_count}</span>}
          </button>
        )
      })}
      {collections.length > 0 && (
        <>
          {collapsed
            ? <div className="border-t border-border mx-2 my-2" />
            : <div className="px-4 pt-4 pb-1 text-[10px] uppercase tracking-widest text-zinc-600 font-medium">Collections</div>}
          {collections.map(c => {
            const active = collectionId === c.id
            return (
              <button key={`c${c.id}`}
                onClick={() => { setCollectionId(c.id); setPlatformId(0); setPlatSheetOpen(false) }}
                title={collapsed ? c.name : (c.description || undefined)}
                aria-current={active ? 'true' : undefined}
                className={`w-full flex items-center py-3 text-sm transition-colors text-left border-l-2 ${collapsed ? 'justify-center px-0' : 'gap-2.5 px-4'} ${
                  active ? 'bg-surface-2 text-white border-accent' : 'text-muted hover:text-zinc-200 hover:bg-surface-2/50 border-transparent'
                }`}>
                <FolderHeart size={15} strokeWidth={1.8} />
                {!collapsed && <span className="truncate flex-1">{c.name}</span>}
                {!collapsed && <span className="text-[10px] text-zinc-600 tabular-nums">{c.rom_count}</span>}
              </button>
            )
          })}
        </>
      )}
    </nav>
  )

  // ── Compte non associé / expiré ─────────────────────────────────────────────
  if (account && !ready) {
    return (
      <div className="h-full overflow-y-auto flex items-center justify-center p-6">
        <div className="max-w-sm w-full text-center space-y-4">
          <div className="mx-auto w-14 h-14 rounded-full bg-accent/15 text-accent flex items-center justify-center"><Joystick size={26} /></div>
          <h1 className="text-xl font-bold">{account.expired ? 'Compte RomM à renouveler' : 'Associe ton compte RomM'}</h1>
          <p className="text-sm text-muted">
            {account.expired
              ? `Le jeton RomM de ${currentUser?.name ?? 'ce profil'} a expiré. Réassocie le compte pour retrouver tes jeux.`
              : `Pour parcourir ta bibliothèque et lancer des jeux, ${currentUser?.name ?? 'ce profil'} doit être relié à son compte RomM.`}
          </p>
          {currentUser ? (
            <button onClick={() => setLinkOpen(true)}
              className="inline-flex items-center justify-center gap-2 min-h-11 px-5 rounded bg-accent text-black text-sm font-semibold hover:bg-accent-hover transition-colors">
              <Link2 size={16} /> Associer un compte RomM
            </button>
          ) : <p className="text-xs text-muted">Choisis d'abord un profil.</p>}
        </div>
        {linkOpen && currentUser && (
          <RommLinkModal userId={currentUser.id} name={currentUser.name}
            onClose={() => setLinkOpen(false)}
            onLinked={() => { setLinkOpen(false); loadAccount(); flash('Compte RomM associé', true) }} />
        )}
        {toast && <Toast msg={toast.msg} ok={toast.ok} />}
      </div>
    )
  }

  return (
    <div className="flex h-full">
      {/* Sidebar consoles (desktop) */}
      <aside
        className={`hidden md:flex ${platformsCollapsed ? 'w-14 cursor-pointer' : 'w-52'} shrink-0 bg-base/60 border-r border-border flex-col transition-[width] duration-200 overflow-hidden`}
        onClick={e => { if (platformsCollapsed && !(e.target as HTMLElement).closest('button')) setPlatformsCollapsed(false) }}
      >
        <div className="h-[53px] shrink-0 border-b border-border flex items-center px-3">
          {platformsCollapsed
            ? <Joystick size={16} strokeWidth={1.8} className="mx-auto text-muted" />
            : <span className="text-sm font-semibold text-white truncate">{moduleLabel}</span>}
        </div>
        {platformsList(platformsCollapsed)}
        <div className="h-[45px] shrink-0 border-t border-border flex items-center px-3">
          <button onClick={() => setPlatformsCollapsed(v => !v)} title={platformsCollapsed ? 'Agrandir' : 'Réduire'}
            aria-label={platformsCollapsed ? 'Agrandir la liste des consoles' : 'Réduire la liste des consoles'}
            className={`text-zinc-600 hover:text-zinc-300 transition-colors ${platformsCollapsed ? 'mx-auto' : 'ml-auto'}`}>
            {platformsCollapsed ? <ChevronRight size={14} /> : <ChevronLeft size={14} />}
          </button>
        </div>
      </aside>

      <MobileSheet open={platSheetOpen} onClose={() => setPlatSheetOpen(false)} title="Consoles">
        {platformsList(false)}
      </MobileSheet>

      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        {/* Barre de contrôles */}
        <div className="flex items-center gap-2 px-3 md:px-4 py-2 md:py-0 md:min-h-[53px] border-b border-border shrink-0 flex-wrap">
          <button onClick={() => setPlatSheetOpen(true)}
            className="md:hidden flex items-center gap-2 h-11 px-3 bg-surface border border-border rounded text-sm text-zinc-200 shrink-0">
            <Gamepad2 size={15} strokeWidth={1.8} />
            <span className="truncate max-w-[34vw]">{currentCollection?.name || current?.name || 'Consoles'}</span>
            <ChevronDown size={14} className="text-muted" />
          </button>
          <div className="relative basis-full order-last md:order-none md:basis-auto md:flex-1 md:min-w-[180px] md:max-w-sm">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
            <input type="search" placeholder="Rechercher un jeu…" aria-label="Rechercher un jeu" value={q} onChange={e => setQ(e.target.value)}
              className="w-full bg-surface border border-border rounded pl-8 pr-3 py-2.5 md:py-1.5 text-sm text-zinc-200 placeholder-zinc-500" />
          </div>
          {total > 0 && <span className="text-xs text-muted shrink-0">{total} jeu{total !== 1 ? 'x' : ''}</span>}
          {account?.username && <span className="ml-auto text-[11px] text-muted truncate max-w-[40vw]" title="Compte RomM du profil">RomM : {account.username}</span>}
        </div>

        <div ref={contentRef} className="flex-1 overflow-y-auto p-4 space-y-6">
          {error && (
            <div role="alert" className="flex items-center gap-2 text-sm text-danger bg-danger/10 border border-danger/30 rounded p-3">
              <AlertCircle size={15} /> {error}
            </div>
          )}

          {!debouncedQ && !collectionId && (
            <>
              <GameRow label="Favoris" icon={<Heart size={13} />} games={favorites} named={named} onOpen={setOpened} />
              <GameRow label="Derniers joués" icon={<History size={13} />} named={named} onOpen={setOpened}
                games={recent && platformId ? recent.filter(g => g.platform_id === platformId) : recent} />
            </>
          )}

          <section aria-label="Jeux">
            {(!debouncedQ && !collectionId && ((recent?.length ?? 0) > 0 || (favorites?.length ?? 0) > 0)) && <h2 className="text-xs uppercase tracking-widest text-muted mb-2">{current?.name ?? 'Tous les jeux'}</h2>}
            {currentCollection && (
              <div className="mb-3">
                <h2 className="text-xs uppercase tracking-widest text-muted">Collection · {currentCollection.name}</h2>
                {currentCollection.description && <p className="text-sm text-muted mt-1 max-w-3xl">{currentCollection.description}</p>}
              </div>
            )}
            {loading && items.length === 0 && <PosterSkeletons count={18} />}
            {items.length > 0 && (
              <JustifiedGrid games={items.map(named)} onOpen={setOpened} dim={loading} />
            )}
            {!loading && !error && items.length === 0 && <div className="text-center py-16 text-muted text-sm">Aucun jeu trouvé</div>}
            <div ref={sentinelRef} className="h-4" />
            {loadingMore && hasMore && <div className="flex justify-center py-4 text-muted"><Loader2 size={18} className="animate-spin" /></div>}
          </section>
        </div>
      </div>

      {opened && <GameDetail game={opened} onClose={() => setOpened(null)} onAccountError={handleAccountError} />}
      {toast && <Toast msg={toast.msg} ok={toast.ok} />}
    </div>
  )
}
