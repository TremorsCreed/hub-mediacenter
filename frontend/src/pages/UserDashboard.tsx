import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, gameCoverUrl, GameApiError, type GameRom, Device, Favorite, ProgressItem, PlexOnDeckItem, DashboardPrefs, AppsPrefs, TraktDiscover, TraktDiscoverItem, CompanionInboxItem, Playlist, PlaylistItem, playbackTargets, CATALOGS_CHANGED, type CatalogKey } from '../api'
import CompanionFicheCard from '../components/CompanionFicheCard'
import Artwork from '../components/Artwork'
import { ArtworkRef, ownArtworkUrl, useDominantColor, rgba } from '../lib/artwork'
import { useAppMeta, appName, AppLogo, AppMeta, appIconUrl, useDeviceApps, launchApp, orderApps, isAppVisible, isAmazonSystemApp, isDefaultSystemApp, moveAppOrder, toggleAppVisible } from '../lib/apps'
import { usePersistentDevice } from '../usePersistentDevice'
import { useUser, initials } from '../UserContext'
import { useFavorites } from '../FavoritesContext'
import { useCurrent } from '../CurrentContext'
import Toast from '../components/Toast'
import { Rail, RailLoading } from '../components/Rail'
import { RecoDetail, RecoPosterCard, RecoUndoBar } from '../components/RecoCards'
import { FAMILY_META, recoTopMix, useReco, useRecoWatch } from '../lib/reco'
import type { RecoCard, RecoFamily, RecoVerdict } from '../api'
import {
  Heart, Play, Loader2, Tv, Film, Gamepad2, MonitorPlay, Radio, Compass, ListMusic,
  RotateCcw, Settings2, ArrowUp, ArrowDown, X, Youtube, Bookmark, TrendingUp, Dices, LayoutGrid, Eye, EyeOff, WandSparkles, ArrowRight, ChevronDown, ChevronUp,
} from 'lucide-react'

// ── Rangées disponibles + ordre par défaut ───────────────────────────────────
type RailId = 'current' | 'resume' | 'reco_top' | 'reco_suite' | 'reco_series' | 'reco_films' | 'games' | 'apps' | 'favorites' | 'default_playlist' | 'ondeck' | 'quick'
const RAIL_META: Record<RailId, { label: string }> = {
  current: { label: 'En cours' },
  resume: { label: 'Reprendre' },
  reco_top: { label: 'Pour toi' },
  reco_suite: { label: 'La suite est sortie' },
  reco_series: { label: 'Séries pour toi' },
  reco_films: { label: 'Films pour toi' },
  games: { label: 'Reprendre une partie' },
  apps: { label: 'Applications' },
  favorites: { label: 'Mes favoris' },
  default_playlist: { label: 'Playlist par défaut' },
  ondeck: { label: 'À suivre sur Jellyfin' },
  quick: { label: 'Accès rapide' },
}
// Ordre des profils sans préférences enregistrées. Suggestions « Pour toi » : le mélange
// court est actif par défaut, les rangées par famille sont proposées dans la
// personnalisation (désactivées, en fin de liste).
const DEFAULT_RAILS: { id: RailId; on: boolean }[] = [
  { id: 'current', on: true }, { id: 'resume', on: true }, { id: 'reco_top', on: true },
  { id: 'ondeck', on: true }, { id: 'games', on: true }, { id: 'favorites', on: true },
  { id: 'default_playlist', on: true }, { id: 'quick', on: true }, { id: 'apps', on: true },
  { id: 'reco_suite', on: false }, { id: 'reco_series', on: false }, { id: 'reco_films', on: false },
]
// Rangée précédente pour l'insertion d'une rangée absente des préférences d'un profil
// (par défaut, celle qui la précède dans DEFAULT_RAILS). Les rangées de famille restent
// groupées derrière « Pour toi ».
const INSERT_AFTER: Partial<Record<RailId, RailId>> = { reco_suite: 'reco_top', reco_series: 'reco_suite', reco_films: 'reco_series' }
// Taille de la rangée « Applications » avant « Tout afficher ».
const APPS_COLLAPSED = 12

const KIND_LABEL: Record<string, string> = { series: 'Série', show: 'Série', playlist: 'Playlist', movie: 'Film', vod: 'Film' }

// Fondus du hero. Le halo (jaquette floutée) s'efface complètement vers la gauche ;
// l'affiche nette ne se dissout que sur son tiers gauche, pour rester lisible tout en
// se raccordant au halo sans arête.
const HERO_HALO_FADE = 'linear-gradient(to left, #000 0%, rgba(0,0,0,0.75) 45%, transparent 100%)'
const HERO_POSTER_FADE = 'linear-gradient(to left, #000 0%, #000 72%, transparent 100%)'

// Fusionne les prefs stockées avec la liste par défaut (ids inconnus ignorés, manquants ajoutés).
function normalizeRails(prefs: DashboardPrefs | null | undefined): { id: RailId; on: boolean }[] {
  const valid = new Set<string>(Object.keys(RAIL_META))
  const stored = (prefs?.rails ?? []).filter(r => valid.has(r.id)) as { id: RailId; on: boolean }[]
  const seen = new Set(stored.map(r => r.id))
  const out = stored.length ? stored : [...DEFAULT_RAILS]
  const added = new Set<RailId>(stored.length ? DEFAULT_RAILS.filter(d => !seen.has(d.id)).map(d => d.id) : DEFAULT_RAILS.map(d => d.id))
  // « Reprendre » (lecture en cours) est prioritaire : en tête de l'Accueil pour les profils
  // qui ont des préférences. Sans préférences, l'ordre par défaut s'applique tel quel.
  const ri = out.findIndex(r => r.id === 'resume')
  if (stored.length && ri > 0) { const [r] = out.splice(ri, 1); out.unshift(r) }
  // Rangée ajoutée depuis (ex. « Applications ») : placée juste après celle qui la
  // précède dans l'ordre par défaut, pas en bout de page, sinon les profils qui ont
  // déjà réordonné leurs rangées ne la trouveraient pas.
  if (stored.length) DEFAULT_RAILS.forEach((d, i) => {
    if (seen.has(d.id)) return
    const prevId = INSERT_AFTER[d.id] ?? (i > 0 ? DEFAULT_RAILS[i - 1].id : undefined)
    const prevIdx = prevId ? out.findIndex(r => r.id === prevId) : -1
    out.splice(prevIdx + 1, 0, d)
  })
  // « Pour toi » arrive juste après « Reprendre » quand le profil la découvre (nouveau
  // profil ou rangée ajoutée depuis) ; ensuite, l'ordre choisi par le profil prime.
  if (added.has('reco_top')) {
    const ti = out.findIndex(r => r.id === 'reco_top')
    const [t] = out.splice(ti, 1)
    out.splice(out.findIndex(r => r.id === 'resume') + 1, 0, t)
  }
  return out
}

// Rangées de suggestions de l'accueil et famille affichée par chacune.
const RECO_RAIL_FAMILY: Partial<Record<RailId, RecoFamily>> = { reco_suite: 'suite', reco_series: 'series', reco_films: 'films' }

function fmt(ms: number): string {
  if (!isFinite(ms) || ms < 0) ms = 0
  const t = Math.floor(ms / 1000)
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60)
  return h > 0 ? `${h} h ${String(m).padStart(2, '0')}` : `${m} min`
}

// `catalog` relie la tuile à un catalogue de la sidebar : désactivé là-bas (œil),
// l'accès rapide disparaît aussi. Les tuiles sans clé (Playlists) restent toujours là.
const QUICK_TILES: { label: string; to: string; icon: typeof Tv; grad: string; catalog?: CatalogKey }[] = [
  { label: 'IPTV', to: '/catalog/iptv', icon: Radio, grad: 'from-emerald-600/30 to-emerald-900/5', catalog: 'iptv' },
  { label: 'Jellyfin', to: '/catalog/plex', icon: Film, grad: 'from-amber-600/30 to-amber-900/5', catalog: 'plex' },
  { label: 'Jeux', to: '/catalog/launchbox', icon: Gamepad2, grad: 'from-cyan-600/30 to-cyan-900/5', catalog: 'launchbox' },
  { label: 'Découvrir', to: '/catalog/discover', icon: Compass, grad: 'from-violet-600/30 to-violet-900/5', catalog: 'discover' },
  { label: 'Playlists', to: '/playlists', icon: ListMusic, grad: 'from-rose-600/30 to-rose-900/5' },
]

const APP_ICON: Record<string, typeof Tv> = { iptv: Radio, plex: Film, launchbox: Gamepad2, catalog: MonitorPlay, companion: Compass }
// Libellé de la source d'un favori (Plex / IPTV / Jeu …), affiché en badge sur la carte.
const SOURCE_LABEL: Record<string, string> = { iptv: 'IPTV', plex: 'Jellyfin', launchbox: 'Jeu', catalog: 'Catalogue', companion: 'Fiche' }
// Nom lisible d'une app repérée via MediaSession. L'agent envoie déjà un label pour
// les apps qu'il connaît et retombe sur le package brut sinon : on rattrape ici les
// plus courantes, puis on se contente du dernier segment du package.
const PKG_LABEL: Record<string, string> = {
  'com.crunchyroll.crunchyroid': 'Crunchyroll',
  'com.netflix.ninja': 'Netflix',
  'com.amazon.amazonvideo.livingroom': 'Prime Video',
  'com.google.android.youtube.tv': 'YouTube',
  'com.google.android.videos': 'Play Films',
  'com.plexapp.android': 'Plex',
  'org.jellyfin.androidtv': 'Jellyfin',
  'com.spotify.tv.android': 'Spotify',
  'com.zattoo.player': 'Zattoo',
  'ar.tvplayer.tv': 'TiviMate',
}
// Apps dont l'agent sait ouvrir un épisode précis à partir du media_id qu'elles
// publient (lien profond vérifié). Pour elles, « Reprendre » est une vraie reprise :
// le bon épisode, puis saut à la position. Garder en phase avec AppLauncher.DEEP_LINKS.
const DEEP_LINK_PKGS = new Set(['com.crunchyroll.crunchyroid'])
// Jeux dans « Reprendre » : ceux du mois, les plus récents d'abord.
const GAME_RESUME_MAX_AGE_MS = 30 * 24 * 3600 * 1000
const GAME_RESUME_MAX = 8

function playedAgo(iso: string | null): string {
  const t = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(t)) return 'Joué récemment'
  const min = Math.max(0, Math.round((Date.now() - t) / 60000))
  if (min < 60) return min <= 1 ? "Joué à l'instant" : `Joué il y a ${min} min`
  const h = Math.round(min / 60)
  if (h < 24) return `Joué il y a ${h} h`
  const d = Math.round(h / 24)
  return d === 1 ? 'Joué hier' : `Joué il y a ${d} jours`
}

// Carte d'un jeu dans « Reprendre » : même gabarit 16:9 que les vidéos. La jaquette garde
// ses proportions (boîte SNES en paysage, boîtier DS presque carré) sur un fond flouté
// tiré d'elle-même, au lieu d'être rognée.
function GameResumeCard({ g, busy, onPlay }: { g: GameRom; busy: boolean; onPlay: () => void }) {
  const cover = gameCoverUrl(g.cover_small ?? g.cover_large)
  return (
    <div className="hover-pop group relative w-60 shrink-0 snap-start">
      <button onClick={onPlay} disabled={busy} className="w-full text-left disabled:opacity-50 block">
        <div className="relative w-full aspect-video bg-zinc-900 border border-zinc-800 rounded-lg overflow-hidden group-hover:border-amber-500/60 transition-colors">
          {cover ? (
            <>
              <img src={cover} alt="" aria-hidden className="absolute inset-0 w-full h-full object-cover blur-xl scale-110 opacity-50" />
              <img src={cover} alt="" className="relative w-full h-full object-contain py-2" />
            </>
          ) : <div className="w-full h-full flex items-center justify-center text-zinc-700"><Gamepad2 size={28} /></div>}
          <div className="absolute top-1.5 left-1.5 bg-black/65 backdrop-blur-sm rounded px-1.5 py-0.5 flex items-center gap-1 max-w-[85%]">
            <Gamepad2 size={11} className="text-white/90 shrink-0" />
            <span className="text-[9px] font-bold uppercase tracking-wide text-white/90 truncate">{g.platform_name || 'Jeu'}</span>
          </div>
          <div className="absolute inset-0 bg-black/0 group-hover:bg-black/30 transition-colors flex items-center justify-center">
            <div className="w-11 h-11 rounded-full bg-amber-500/90 text-zinc-950 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
              <Play size={18} fill="currentColor" />
            </div>
          </div>
          {busy && <div className="absolute inset-0 bg-black/70 flex items-center justify-center"><Loader2 size={20} className="animate-spin text-amber-400" /></div>}
        </div>
        <div className="text-sm mt-1.5 truncate">{g.name}</div>
        <div className="text-[11px] text-zinc-500">{playedAgo(g.last_played)}</div>
      </button>
      <div className="flex gap-1.5 mt-1.5">
        <button onClick={onPlay} disabled={busy}
          title="Lance le jeu dans FrontStation sur le lecteur choisi"
          className="flex-1 inline-flex items-center justify-center gap-1.5 px-2 py-1.5 min-h-11 md:min-h-0 rounded bg-amber-500 text-zinc-950 text-xs font-semibold hover:bg-amber-400 disabled:opacity-40">
          <Play size={13} fill="currentColor" /> Jouer
        </button>
      </div>
    </div>
  )
}

function targetsMedia(it: ProgressItem): boolean {
  return !!it.media_uri || (!!it.media_id && !!it.package && DEEP_LINK_PKGS.has(it.package))
}

// Épisode suivant enchaîné par l'app et pas encore vraiment commencé.
function isNextUp(it: ProgressItem): boolean {
  return Number(it.next_up) === 1 && it.position < it.duration * 0.02
}

// Nom de l'app : celui remonté par l'agent quand on l'a, sinon la table locale, sinon
// le dernier segment du package.
function appLabel(meta: Map<string, AppMeta>, pkg?: string): string {
  if (!pkg) return "l'app"
  return meta.get(pkg)?.label || PKG_LABEL[pkg] || appName(meta, pkg, pkg)
}

export default function UserDashboard() {
  const appMeta = useAppMeta()
  const { currentUser, adminUnlocked } = useUser()
  const { favorites, toggle } = useFavorites()
  const { picks } = useCurrent()
  const navigate = useNavigate()
  const [devices, setDevices] = useState<Device[]>([])
  const { deviceId, setDeviceId, reconcile } = usePersistentDevice()
  const { apps: deviceApps, loading: appsLoading } = useDeviceApps(deviceId)
  const [resume, setResume] = useState<ProgressItem[]>([])
  // Jeux RomM joués récemment (FrontStation) : ils rejoignent « Reprendre ».
  const [recentGames, setRecentGames] = useState<GameRom[]>([])
  const [resumeLoading, setResumeLoading] = useState(true)
  const [onDeck, setOnDeck] = useState<PlexOnDeckItem[]>([])
  const [onDeckLoading, setOnDeckLoading] = useState(true)
  const [launching, setLaunching] = useState<string | null>(null)
  const [toast, setToast] = useState<{ msg: string; ok: boolean } | null>(null)
  const [discover, setDiscover] = useState<TraktDiscover | null>(null)
  const [discoverLoading, setDiscoverLoading] = useState(true)
  const [ficheItem, setFicheItem] = useState<CompanionInboxItem | null>(null)
  const [defaultPlaylist, setDefaultPlaylist] = useState<Playlist | null>(null)
  const [defaultPlaylistLoading, setDefaultPlaylistLoading] = useState(true)
  const [editing, setEditing] = useState(false)
  const [rails, setRails] = useState(() => normalizeRails(currentUser?.dashboard_prefs))
  const [appsPrefs, setAppsPrefs] = useState<AppsPrefs | undefined>(() => currentUser?.dashboard_prefs?.apps)
  const [editingApps, setEditingApps] = useState(false)
  const [appsExpanded, setAppsExpanded] = useState(false)
  const [autoplay, setAutoplay] = useState(currentUser?.autoplay_next ?? true)
  // URL réellement affichée par le hero : sert à en extraire la teinte dominante (le
  // repli généré est une image comme une autre, donc le hero reste coloré sans visuel).
  const [heroImg, setHeroImg] = useState<string>()
  const heroTint = useDominantColor(heroImg)
  // Catalogues désactivés depuis la sidebar : leurs accès rapides sautent aussi.
  const [hiddenCatalogs, setHiddenCatalogs] = useState<CatalogKey[]>([])
  const quickTiles = QUICK_TILES.filter(t => !t.catalog || !hiddenCatalogs.includes(t.catalog))

  useEffect(() => {
    const load = () => api.catalogs.hidden().then(r => setHiddenCatalogs(r.hidden)).catch(() => {})
    load()
    window.addEventListener(CATALOGS_CHANGED, load)
    return () => window.removeEventListener(CATALOGS_CHANGED, load)
  }, [])

  useEffect(() => { api.devices.list().then(all => { const ds = playbackTargets(all); setDevices(ds); reconcile(ds) }).catch(() => {}) }, [])
  // Rafraîchit « Reprendre »/« On Deck » au montage, au retour sur l'onglet et
  // périodiquement (le dashboard reste ouvert en permanence).
  useEffect(() => {
    const refresh = () => {
      api.state.progress().then(setResume).catch(() => {}).finally(() => setResumeLoading(false))
      api.games.recent()
        .then(gs => setRecentGames(gs.filter(g => g.last_played && Date.now() - Date.parse(g.last_played) < GAME_RESUME_MAX_AGE_MS).slice(0, GAME_RESUME_MAX)))
        .catch(() => setRecentGames([]))
      api.plex.onDeck(20).then(setOnDeck).catch(() => setOnDeck([])).finally(() => setOnDeckLoading(false))
    }
    refresh()
    const onFocus = () => refresh()
    window.addEventListener('focus', onFocus)
    const id = setInterval(refresh, 20000)
    return () => { window.removeEventListener('focus', onFocus); clearInterval(id) }
  }, [currentUser])

  const flash = (msg: string, ok: boolean) => { setToast({ msg, ok }); setTimeout(() => setToast(null), 3000) }

  // Suggestions « Pour toi » : chargées seulement si une de leurs rangées est affichée
  // (sinon aucun calcul n'est déclenché pour ce profil).
  const recoEnabled = rails.some(r => r.on && (r.id === 'reco_top' || !!RECO_RAIL_FAMILY[r.id]))
  const reco = useReco(recoEnabled)
  const [recoOpen, setRecoOpen] = useState<RecoCard | null>(null)
  const [recoWatching, setRecoWatching] = useState(false)
  const recoWatch = useRecoWatch(flash)
  const onRecoWatch = async (card: RecoCard) => {
    setRecoWatching(true)
    try { await recoWatch(card) } finally { setRecoWatching(false) }
    if (card.kind === 'movie') setRecoOpen(null)
  }
  const onRecoFeedback = async (card: RecoCard, verdict: RecoVerdict) => {
    setRecoOpen(null)
    try { await reco.sendFeedback(card, verdict) } catch (e) { flash(`Échec : ${(e as Error).message}`, false) }
  }

  // Découverte Trakt (tendances).
  useEffect(() => {
    api.trakt.discover().then(setDiscover).catch(() => {}).finally(() => setDiscoverLoading(false))
  }, [])

  // Playlist par défaut du profil (rangée « inspiration » sur l'Accueil).
  useEffect(() => {
    const plId = currentUser?.default_playlist_id
    if (!plId) { setDefaultPlaylist(null); setDefaultPlaylistLoading(false); return }
    setDefaultPlaylistLoading(true)
    let alive = true
    api.playlists.get(plId)
      .then(p => { if (alive) setDefaultPlaylist(p) })
      .catch(() => { if (alive) setDefaultPlaylist(null) })
      .finally(() => { if (alive) setDefaultPlaylistLoading(false) })
    return () => { alive = false }
  }, [currentUser?.default_playlist_id])

  // Clic sur une tendance : on n'auto-lance plus rien. On ouvre la fiche (détail +
  // disponibilité) avec un candidat synthétique dérivé de la tendance Trakt ;
  // l'utilisateur décide ensuite (lecture / playlist) depuis la fiche.
  const discoverPlay = (item: TraktDiscoverItem) => {
    const candType: 'movie' | 'series' = item.type === 'show' ? 'series' : 'movie'
    const synthetic: CompanionInboxItem = {
      id: -1, // pas d'item d'inbox réel : la fiche est en contexte 'detail'.
      status: 'detail',
      thumb: item.poster ?? null,
      resolved_title: item.title,
      candidates: [{ type: candType, title: item.title, year: item.year, ids: item.ids }],
    }
    setFicheItem(synthetic)
  }

  const removeProgress = async (mediaKey: string) => {
    setResume(prev => prev.filter(r => r.media_key !== mediaKey))
    await api.state.removeProgress(mediaKey).catch(() => {})
  }

  // ── Persistance perso (self-service) ───────────────────────────────────────
  const saveRails = (next: { id: RailId; on: boolean }[]) => {
    setRails(next)
    // Les prefs d'accueil sont enregistrées d'un bloc : on renvoie aussi celles des apps,
    // sinon réordonner une rangée effacerait l'ordre des applications.
    if (currentUser) api.users.savePrefs(currentUser.id, { dashboard_prefs: { rails: next, apps: appsPrefs } }).catch(() => {})
  }
  const saveAppsPrefs = (next: AppsPrefs) => {
    setAppsPrefs(next)
    if (currentUser) api.users.savePrefs(currentUser.id, { dashboard_prefs: { rails, apps: next } }).catch(() => {})
  }
  const orderedApps = orderApps(deviceApps, appsPrefs)
  const visibleApps = orderedApps.filter(a => isAppVisible(a, appsPrefs))
  const hasAmazonApps = deviceApps.some(isAmazonSystemApp)
  const hasSystemApps = deviceApps.some(isDefaultSystemApp)
  const moveRail = (i: number, dir: number) => {
    const j = i + dir
    if (j < 0 || j >= rails.length) return
    const next = [...rails];[next[i], next[j]] = [next[j], next[i]]; saveRails(next)
  }
  const toggleRail = (id: RailId) => saveRails(rails.map(r => r.id === id ? { ...r, on: !r.on } : r))
  const toggleAutoplay = () => {
    const v = !autoplay; setAutoplay(v)
    if (currentUser) api.users.savePrefs(currentUser.id, { autoplay_next: v }).catch(() => {})
  }

  // ── Lancements ─────────────────────────────────────────────────────────────
  const resumePlay = async (it: ProgressItem, fromStart = false) => {
    if (!deviceId) { flash('Choisis un device', false); return }
    // Média lancé hors Hub (Netflix, Crunchyroll, YouTube…) : aucune source pilotée,
    // mais la MediaSession nous a donné l'app. On rouvre l'app, et son URI de média
    // quand elle en publie une. Sans package non plus, il n'y a vraiment rien à faire.
    const viaApp = !it.plex_id && !it.iptv_stream_id
    if (viaApp && !it.package) { flash('Reprise non disponible pour ce contenu (source inconnue)', false); return }
    setLaunching(`resume:${it.media_key}`)
    try {
      const r = await api.play({
        plex_id: it.plex_id || undefined,
        iptv_stream_id: it.iptv_stream_id || undefined,
        iptv_type: (it.iptv_type as 'live' | 'vod' | 'series' | undefined) || undefined,
        iptv_ext: it.iptv_ext || undefined,
        target_package: viaApp ? it.package : undefined,
        // URI ou media_id : l'agent ouvre l'épisode lui-même puis saute à la position
        // (ou reste à 0 pour « depuis le début »).
        media_uri: viaApp ? it.media_uri : undefined,
        media_id: viaApp ? it.media_id : undefined,
        title: it.title, thumb: it.thumb,
        // fromStart : relance à 0 (« depuis le début ») ; sinon reprend à la position.
        resume: fromStart ? false : true,
        resume_position_ms: fromStart ? 0 : it.position,
        app: viaApp ? 'app' : (it.plex_id ? 'plex' : 'iptv'),
        device_id: deviceId, requester: 'manual',
      })
      // Hors Hub, on ne garantit que la réouverture : le dire plutôt que de laisser
      // croire à une reprise à la seconde près.
      if (viaApp && !targetsMedia(it)) flash(`▶ ${appLabel(appMeta, it.package)} ouvert`, true)
      else flash(fromStart ? `▶ ${r.title}` : `⟲ ${r.title}`, true)
    } catch (e: any) { flash(`Échec : ${e.message}`, false) } finally { setLaunching(null) }
  }

  const playGame = async (g: GameRom) => {
    if (!deviceId) { flash('Choisis un lecteur', false); return }
    setLaunching(`game:${g.id}`)
    try {
      await api.games.play({ device_id: deviceId, rom_id: g.id })
      flash(`▶ ${g.name}`, true)
    } catch (e) {
      flash(e instanceof GameApiError ? e.message : `Échec : ${(e as Error).message}`, false)
    } finally { setLaunching(null) }
  }

  const onDeckPlay = async (it: PlexOnDeckItem) => {
    if (!deviceId) { flash('Choisis un device', false); return }
    setLaunching(`ondeck:${it.ratingKey}`)
    try {
      const title = `${it.grandparentTitle ?? it.title}${it.parentIndex != null && it.index != null ? ` — S${it.parentIndex}E${it.index}` : ''}`
      const r = await api.play({ plex_id: it.ratingKey, title, thumb: it.thumb, resume: (it.viewOffset ?? 0) > 0, app: 'plex', device_id: deviceId, requester: 'manual' })
      flash(`▶ ${r.title}`, true)
    } catch (e: any) { flash(`Échec : ${e.message}`, false) } finally { setLaunching(null) }
  }

  const launchFav = async (f: Favorite) => {
    if (f.app === 'iptv' && f.ref_type === 'series') { navigate('/catalog/iptv'); return }
    if (f.app === 'plex' && f.ref_type === 'show') { navigate('/catalog/plex'); return }
    if (f.app !== 'launchbox' && !deviceId) { flash('Choisis un device', false); return }
    setLaunching(`${f.app}:${f.ref_id}`)
    try {
      if (f.app === 'launchbox') {
        const r = await fetch('/api/launchbox/launch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(currentUser ? { 'X-User-Id': String(currentUser.id) } : {}) },
          body: JSON.stringify({ game_id: f.ref_id }),
        })
        if (!r.ok) throw new Error('échec du lancement')
        flash(`▶ ${f.title}`, true)
      } else if (f.app === 'iptv') {
        const r = await api.play({ iptv_stream_id: f.ref_id, iptv_type: (f.ref_type as any) ?? 'live', title: f.title, thumb: f.thumb, app: 'iptv', device_id: deviceId, requester: 'manual' })
        flash(`▶ ${r.title}`, true)
      } else if (f.app === 'plex') {
        const r = await api.play({ plex_id: f.ref_id, title: f.title, thumb: f.thumb, app: 'plex', device_id: deviceId, requester: 'manual' })
        flash(`▶ ${r.title}`, true)
      }
    } catch (e: any) { flash(`Échec : ${e.message}`, false) } finally { setLaunching(null) }
  }

  // Lance un item de la playlist par défaut (films/épisodes directement, séries → module).
  // Inspiré de PlaylistDetail.play, version « inspiration » sans reprise de position.
  const playlistPlayable = (defaultPlaylist?.items ?? []).filter(it => it.status !== 'missing' && it.app !== 'unresolved' && it.ref_id)
  const launchPlaylistItem = async (it: PlaylistItem) => {
    // Item « companion » (issu d'un partage, pas encore relié à une source streamable) :
    // on ouvre sa fiche de disponibilité (comme une tendance) plutôt que de tenter une
    // lecture impossible. L'utilisateur y choisit Plex/IPTV puis lance.
    if (it.app !== 'plex' && it.app !== 'iptv' && it.app !== 'launchbox') {
      const candType: 'movie' | 'series' = it.ref_type === 'show' || it.ref_type === 'series' ? 'series' : 'movie'
      const ids = it.ref_id ? (it.ref_id.startsWith('tt') ? { imdb: it.ref_id } : { trakt: Number(it.ref_id) || undefined }) : undefined
      setFicheItem({ id: -1, status: 'detail', thumb: it.thumb ?? null, resolved_title: it.title, candidates: [{ type: candType, title: it.title, year: it.year, ids }] })
      return
    }
    if (it.app === 'iptv' && it.ref_type === 'series' && !it.ext) { navigate('/catalog/iptv'); return }
    if (it.app === 'plex' && it.ref_type === 'show') { navigate('/catalog/plex'); return }
    if (it.app !== 'launchbox' && !deviceId) { flash('Choisis un device', false); return }
    if (!it.ref_id) return
    setLaunching(`pl:${it.id}`)
    try {
      if (it.app === 'launchbox') {
        const r = await fetch('/api/launchbox/launch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(currentUser ? { 'X-User-Id': String(currentUser.id) } : {}) },
          body: JSON.stringify({ game_id: it.ref_id }),
        })
        if (!r.ok) throw new Error('échec du lancement')
        flash(`▶ ${it.title}`, true)
      } else if (it.app === 'iptv') {
        const r = await api.play({ iptv_stream_id: it.ref_id, iptv_type: (it.ref_type as any) ?? 'vod', iptv_ext: it.ext ?? undefined, title: it.title, thumb: it.thumb, app: 'iptv', device_id: deviceId, requester: 'manual', work_id: it.work_id, year: it.year, iptv_season: it.season, iptv_episode: it.episode, preferred_lang: it.lang ?? undefined })
        flash(`▶ ${r.title}`, true)
      } else if (it.app === 'plex') {
        const r = await api.play({ plex_id: it.ref_id, title: it.title, thumb: it.thumb, app: 'plex', device_id: deviceId, requester: 'manual' })
        flash(`▶ ${r.title}`, true)
      }
    } catch (e: any) { flash(`Échec : ${e.message}`, false) } finally { setLaunching(null) }
  }
  // « Au hasard » : pioche un titre jouable au pif et le lance (zéro réflexion).
  const surprise = () => {
    if (!playlistPlayable.length) { flash('Playlist par défaut vide', false); return }
    launchPlaylistItem(playlistPlayable[Math.floor(Math.random() * playlistPlayable.length)])
  }

  // « En cours » (favori du moment) : image résolue selon la source, ouverture ciblée.
  const pickImg = (p: typeof picks[number]): string =>
    p.kind === 'playlist' ? (p.thumb ?? '') : ownArtworkUrl({ thumb: p.thumb, app: p.app })
  const openPick = (p: typeof picks[number]) => {
    if (p.kind === 'playlist' && p.playlist_id != null) { navigate(`/playlists/${p.playlist_id}`); return }
    navigate(p.app === 'plex' ? '/catalog/plex' : '/catalog/iptv')
  }

  // ── Hero : le dernier média en cours, sinon le 1er « à suivre » Plex ────────
  const heroResume = resume[0]
  // Rien à reprendre : la première carte « à la une » de Pour toi (déjà chargée par les
  // rangées de suggestions, aucun appel en plus), sinon le 1er « à suivre ».
  const heroReco = !heroResume && !resumeLoading ? reco.data?.featured?.[0] : undefined
  const heroOnDeck = !heroResume && !heroReco ? onDeck[0] : undefined
  // Le titre du bandeau n'est pas répété en tête de « Reprendre » ; « À suivre » ne montre
  // pas non plus ce qui est déjà repris (bandeau compris).
  const resumeRail = heroResume ? resume.slice(1) : resume
  const normTitle = (t?: string | null) => (t ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim()
  const resumeTitles = resume.map(r => normTitle(r.title)).filter(t => t.length > 1)
  const onDeckRail = onDeck.filter(it => {
    const show = normTitle(it.grandparentTitle ?? it.title)
    return !(show.length > 1 && resumeTitles.some(t => t === show || t.startsWith(`${show} `) || t.startsWith(`${show}:`) || t.startsWith(`${show} -`)))
  })
  const hero = heroResume
    ? {
        art: { thumb: heroResume.thumb, app: heroResume.app, title: heroResume.title, kind: heroResume.iptv_type, mediaId: heroResume.media_id, mediaUri: heroResume.media_uri } as ArtworkRef,
        kicker: isNextUp(heroResume) ? 'Épisode suivant' : 'Reprendre la lecture', title: heroResume.title ?? 'Lecture', percent: heroResume.percent,
        remain: heroResume.duration - heroResume.position, cta: isNextUp(heroResume) ? 'Regarder' : 'Reprendre', action: () => resumePlay(heroResume),
      }
    : heroReco
    ? {
        art: { thumb: heroReco.poster, title: heroReco.title, kind: heroReco.kind === 'tv' ? 'series' : 'movie' } as ArtworkRef,
        kicker: 'Pour toi', title: heroReco.title, percent: 0, remain: 0, cta: 'Découvrir', action: () => navigate('/pour-toi'),
      }
    : heroOnDeck
      ? {
          art: { thumb: heroOnDeck.thumb, app: 'plex', title: heroOnDeck.grandparentTitle ?? heroOnDeck.title, kind: 'series' } as ArtworkRef,
          kicker: 'À suivre sur Jellyfin',
          title: `${heroOnDeck.grandparentTitle ?? heroOnDeck.title}${heroOnDeck.parentIndex != null && heroOnDeck.index != null ? ` · S${heroOnDeck.parentIndex}E${heroOnDeck.index}` : ''}`,
          percent: 0, remain: 0, cta: 'Regarder', action: () => onDeckPlay(heroOnDeck),
        }
      : null

  const enabled = rails.filter(r => r.on).map(r => r.id)

  return (
    <div className="space-y-7 w-full max-w-full pb-24 md:pb-0">
      {/* En-tête */}
      <div className="flex items-center gap-3 flex-wrap">
        {currentUser && (
          <div className="w-10 h-10 rounded-lg flex items-center justify-center text-sm font-semibold text-black/80 shrink-0" style={{ backgroundColor: currentUser.avatar_color }}>
            {initials(currentUser.name)}
          </div>
        )}
        <h1 className="text-2xl font-light mr-auto">Bonjour <span className="font-semibold">{currentUser?.name}</span></h1>
        <button onClick={() => setEditing(true)} title="Personnaliser le dashboard"
          className="inline-flex items-center justify-center min-w-11 min-h-11 rounded text-zinc-500 hover:text-amber-400 transition-colors">
          <Settings2 size={18} />
        </button>
      </div>

      {/* Hero cinématique : l'affiche est posée à droite et sa couleur se diffuse vers
          la gauche (halo flou de la jaquette + dégradé teinté), pour que le bloc entier
          paraisse habillé par l'image sans jamais montrer de bord net. */}
      {hero && (
        <div className="relative overflow-hidden rounded-2xl border border-zinc-800 h-52 sm:h-72">
          <div className="absolute inset-0" style={{
            background: `linear-gradient(100deg, #09090b 0%, ${rgba(heroTint, 0.10)} 40%, ${rgba(heroTint, 0.38)} 72%, ${rgba(heroTint, 0.68)} 100%)`,
          }} />
          {/* Halo : la jaquette elle-même, floutée et étalée — c'est elle qui colore le fond. */}
          {heroImg && (
            <img src={heroImg} alt="" aria-hidden
              className="absolute inset-y-0 right-0 h-full w-3/4 object-cover blur-3xl scale-150 opacity-70 pointer-events-none"
              style={{ maskImage: HERO_HALO_FADE, WebkitMaskImage: HERO_HALO_FADE }} />
          )}
          {/* Affiche nette, bord gauche fondu dans le halo. */}
          <Artwork {...hero.art} variant="poster" loading="eager" onResolved={setHeroImg} alt=""
            className="absolute inset-y-0 right-0 h-full aspect-[2/3] object-cover pointer-events-none"
            style={{ maskImage: HERO_POSTER_FADE, WebkitMaskImage: HERO_POSTER_FADE }} />
          {/* Voile de lisibilité côté texte (transparent à droite : l'affiche reste nette). */}
          <div className="absolute inset-0 bg-gradient-to-r from-zinc-950 via-zinc-950/70 to-transparent" />
          <div className="relative h-full flex items-center p-5 sm:p-7">
            <div className="min-w-0 max-w-[calc(100%-7rem)] sm:max-w-[calc(100%-13rem)]">
              <div className="text-[11px] uppercase tracking-widest text-amber-400 font-semibold mb-1.5">{hero.kicker}</div>
              <h2 className="text-2xl sm:text-3xl font-bold leading-tight line-clamp-2 drop-shadow-lg">{hero.title}</h2>
              {hero.percent > 0 && (
                <div className="mt-3 max-w-md">
                  <div className="h-1.5 bg-white/15 rounded-full overflow-hidden">
                    <div className="h-full bg-amber-500 rounded-full" style={{ width: `${hero.percent}%` }} />
                  </div>
                  <div className="text-xs text-zinc-300 mt-1.5">Il te reste {fmt(hero.remain)}</div>
                </div>
              )}
              <button onClick={hero.action}
                className="mt-4 inline-flex items-center gap-2 px-5 min-h-11 rounded-full bg-amber-500 text-zinc-950 font-semibold hover:bg-amber-400 transition-colors">
                <Play size={16} fill="currentColor" /> {hero.cta}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Rangées (ordre + visibilité selon les prefs du profil) */}
      {enabled.map(id => {
        if (id === 'current') {
          if (!picks.length) return null
          return (
            <Rail key={id} icon={Bookmark} title={RAIL_META.current.label} count={picks.length}>
              {picks.map(p => (
                <button key={p.key} onClick={() => openPick(p)}
                  className="hover-pop group relative w-44 shrink-0 snap-start text-left">
                  <div className="relative w-full aspect-video bg-zinc-900 border border-zinc-800 rounded-lg overflow-hidden group-hover:border-amber-500/60 transition-colors">
                    {p.kind === 'playlist' && !pickImg(p)
                      ? <div className="w-full h-full flex items-center justify-center text-zinc-700"><ListMusic size={26} /></div>
                      : <Artwork variant="backdrop" className="w-full h-full object-cover"
                          thumb={p.thumb} app={p.app} title={p.title} kind={p.kind} />}
                    <div className="absolute top-1.5 left-1.5 bg-black/65 backdrop-blur-sm rounded px-1.5 py-0.5 flex items-center gap-1">
                      <Bookmark size={10} className="text-amber-300" fill="currentColor" />
                      <span className="text-[9px] font-bold uppercase tracking-wide text-amber-300">{KIND_LABEL[p.kind] ?? p.kind}</span>
                    </div>
                  </div>
                  <div className="text-sm mt-1.5 truncate">{p.title}</div>
                </button>
              ))}
            </Rail>
          )
        }
        if (id === 'resume') {
          if (!resumeRail.length) {
            if (!resumeLoading || resume.length) return null
            return <Rail key={id} icon={RotateCcw} title={RAIL_META.resume.label}><RailLoading wide /></Rail>
          }
          return (
            <Rail key={id} icon={RotateCcw} title={RAIL_META.resume.label} count={resumeRail.length}>
              {resumeRail.map(it => {
                const busy = launching === `resume:${it.media_key}`
                // Hors Hub : relançable dès qu'on connaît l'app. « Depuis le début »
                // reste impossible, on ne pilote pas le lecteur de ces apps.
                const viaApp = !it.plex_id && !it.iptv_stream_id
                const noResume = viaApp && !it.package
                return (
                  <div key={it.media_key} className="hover-pop group relative w-60 shrink-0 snap-start">
                  <button onClick={() => resumePlay(it)} disabled={busy}
                    className="w-full text-left disabled:opacity-50 block">
                    <div className="relative w-full aspect-video bg-zinc-900 border border-zinc-800 rounded-lg overflow-hidden group-hover:border-amber-500/60 transition-colors">
                      <Artwork variant="backdrop" className="w-full h-full object-cover"
                        thumb={it.thumb} app={it.app} title={it.title} kind={it.iptv_type}
                        mediaId={it.media_id} mediaUri={it.media_uri} />
                      {/* Logo de l'app d'origine (comme « Reprendre » sur l'accueil Android TV) ;
                          à défaut, l'ancien badge YouTube. */}
                      {it.package && appIconUrl(appMeta, it.package) ? (
                        <div className="absolute top-1.5 left-1.5 bg-black/65 backdrop-blur-sm rounded px-1 py-0.5 flex items-center gap-1" title={appLabel(appMeta, it.package)}>
                          <AppLogo meta={appMeta} pkg={it.package} size={14} />
                          <span className="text-[9px] font-bold uppercase tracking-wide text-white/90">{appLabel(appMeta, it.package)}</span>
                        </div>
                      ) : it.app === 'youtube' && (
                        <div className="absolute top-1.5 left-1.5 bg-black/65 backdrop-blur-sm rounded px-1.5 py-0.5">
                          <Youtube size={12} className="text-red-500" />
                        </div>
                      )}
                      <div className="absolute inset-0 bg-black/0 group-hover:bg-black/30 transition-colors flex items-center justify-center">
                        <div className="w-11 h-11 rounded-full bg-amber-500/90 text-zinc-950 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                          <Play size={18} fill="currentColor" />
                        </div>
                      </div>
                      <div className="absolute bottom-0 inset-x-0 h-1 bg-black/40">
                        <div className="h-full bg-amber-500" style={{ width: `${it.percent}%` }} />
                      </div>
                      {busy && <div className="absolute inset-0 bg-black/70 flex items-center justify-center"><Loader2 size={20} className="animate-spin text-amber-400" /></div>}
                    </div>
                    <div className="text-sm mt-1.5 truncate">{it.title}</div>
                    <div className="text-[11px] text-zinc-500">{isNextUp(it) ? 'Épisode suivant' : `${fmt(it.duration - it.position)} restantes`}</div>
                  </button>
                  {/* Boutons explicites : reprendre à la position / relancer depuis le début */}
                  <div className="flex gap-1.5 mt-1.5">
                    <button onClick={() => resumePlay(it)} disabled={busy || noResume}
                      title={viaApp && !targetsMedia(it) ? `Rouvre ${appLabel(appMeta, it.package)} : l'app reprend là où elle en était` : undefined}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 px-2 py-1.5 min-h-11 md:min-h-0 rounded bg-amber-500 text-zinc-950 text-xs font-semibold hover:bg-amber-400 disabled:opacity-40">
                      <Play size={13} fill="currentColor" /> {viaApp && !targetsMedia(it) ? `Ouvrir ${appLabel(appMeta, it.package)}` : 'Reprendre'}
                    </button>
                    <button onClick={() => resumePlay(it, true)} disabled={busy || (viaApp && !targetsMedia(it))} title="Relancer depuis le début"
                      className="inline-flex items-center justify-center px-2 py-1.5 min-h-11 min-w-11 md:min-h-0 md:min-w-0 rounded bg-zinc-800 border border-zinc-700 text-zinc-300 text-xs hover:border-zinc-500 disabled:opacity-40">
                      <RotateCcw size={13} />
                    </button>
                  </div>
                  <button onClick={() => removeProgress(it.media_key)} title="Retirer de Reprendre"
                    className="reveal tap-target absolute top-1.5 right-1.5 w-11 h-11 md:w-7 md:h-7 flex items-center justify-center rounded-full bg-black/55 backdrop-blur-sm hover:bg-black/75">
                    <X size={14} className="text-white/90" />
                  </button>
                  </div>
                )
              })}
            </Rail>
          )
        }
        if (id === 'reco_top' || RECO_RAIL_FAMILY[id]) {
          // Vide ou premier calcul en cours : la rangée ne s'affiche pas du tout.
          const fam = RECO_RAIL_FAMILY[id]
          const cards = fam ? (reco.data?.rows?.[fam] ?? []).slice(0, 20) : recoTopMix(reco.data, 10)
          if (!cards.length) return null
          const seeAll = (
            <button onClick={() => navigate('/pour-toi')}
              className="inline-flex items-center gap-1 px-3 h-11 md:h-8 rounded-full bg-amber-500/15 text-amber-300 text-xs font-semibold hover:bg-amber-500/25 transition-colors">
              Tout voir <ArrowRight size={13} aria-hidden />
            </button>
          )
          return (
            <Rail key={id} icon={fam ? FAMILY_META[fam].icon : WandSparkles} title={RAIL_META[id].label}
              count={fam ? cards.length : undefined} headerExtra={seeAll}>
              {cards.map(c => <RecoPosterCard key={`${c.kind}:${c.tmdb_id}`} card={c} onOpen={setRecoOpen} />)}
              {!fam && (
                <button onClick={() => navigate('/pour-toi')}
                  className="hover-pop shrink-0 w-32 md:w-36 aspect-[2/3] snap-start rounded-lg border border-dashed border-zinc-700 hover:border-amber-500/60 text-zinc-500 hover:text-amber-400 flex flex-col items-center justify-center gap-2 transition-colors self-start">
                  <WandSparkles size={22} aria-hidden />
                  <span className="text-xs font-medium">Tout voir</span>
                </button>
              )}
            </Rail>
          )
        }
        if (id === 'games') {
          // Jeux RomM du profil (FrontStation). Masquée si le catalogue Jeux est caché ou
          // si rien n'a été joué ce mois.
          if (hiddenCatalogs.includes('games') || !recentGames.length) return null
          return (
            <Rail key={id} icon={Gamepad2} title={RAIL_META.games.label} count={recentGames.length}>
              {recentGames.map(g => <GameResumeCard key={g.id} g={g} busy={launching === `game:${g.id}`} onPlay={() => playGame(g)} />)}
            </Rail>
          )
        }
        if (id === 'favorites') {
          if (!favorites.length) return null
          return (
            <Rail key={id} icon={Heart} title={RAIL_META.favorites.label} count={favorites.length}>
              {favorites.map(f => {
                const busy = launching === `${f.app}:${f.ref_id}`
                const Icon = APP_ICON[f.app] ?? Tv
                return (
                  <div key={`${f.app}:${f.ref_id}`} className="hover-pop group relative w-32 shrink-0 snap-start">
                    <button onClick={() => launchFav(f)} disabled={busy}
                      className="w-full aspect-[2/3] bg-zinc-900 border border-zinc-800 rounded-lg overflow-hidden hover:border-amber-500/60 transition-colors text-left disabled:opacity-50 block">
                      <Artwork className="w-full h-full object-cover"
                        thumb={f.thumb} app={f.app} title={f.title} kind={f.ref_type} />
                      <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/20 to-transparent opacity-0 group-hover:opacity-100 transition-opacity flex flex-col justify-end p-2">
                        <div className="text-xs font-medium line-clamp-2">{f.title}</div>
                        <div className="flex items-center gap-1 mt-1 text-amber-400 text-xs">
                          <Play size={11} fill="currentColor" /> {f.ref_type === 'series' || f.ref_type === 'show' ? 'Ouvrir' : 'Lancer'}
                        </div>
                      </div>
                      {busy && <div className="absolute inset-0 bg-black/70 flex items-center justify-center"><Loader2 size={18} className="animate-spin text-amber-400" /></div>}
                      <div className="absolute top-1.5 left-1.5 bg-black/65 backdrop-blur-sm rounded px-1.5 py-0.5 flex items-center gap-1">
                        <Icon size={11} className="text-white/90" />
                        <span className="text-[9px] font-bold uppercase tracking-wide text-white/90">{SOURCE_LABEL[f.app] ?? f.app}</span>
                      </div>
                    </button>
                    <button onClick={() => toggle(f)} title="Retirer des favoris"
                      className="tap-target reveal absolute top-1.5 right-1.5 w-11 h-11 md:w-7 md:h-7 flex items-center justify-center rounded-full bg-black/55 backdrop-blur-sm hover:bg-black/75">
                      <Heart size={14} className="text-red-500" fill="currentColor" />
                    </button>
                  </div>
                )
              })}
            </Rail>
          )
        }
        if (id === 'default_playlist') {
          if (!currentUser?.default_playlist_id) return null
          if (defaultPlaylistLoading && !defaultPlaylist) {
            return <Rail key={id} icon={ListMusic} title={RAIL_META.default_playlist.label}><RailLoading /></Rail>
          }
          if (!defaultPlaylist || playlistPlayable.length === 0) return null
          const dpId = defaultPlaylist.id
          const surpriseBtn = (
            <button onClick={surprise} title="Lancer un titre au hasard"
              className="inline-flex items-center gap-1.5 px-3 h-11 md:h-8 rounded-full bg-amber-500/15 text-amber-300 text-xs font-semibold hover:bg-amber-500/25 transition-colors">
              <Dices size={14} /> Au hasard
            </button>
          )
          return (
            <Rail key={id} icon={ListMusic} title={defaultPlaylist.name} count={playlistPlayable.length} headerExtra={surpriseBtn}>
              {playlistPlayable.map(it => {
                const busy = launching === `pl:${it.id}`
                const Icon = APP_ICON[it.app] ?? Tv
                return (
                  <button key={it.id} onClick={() => launchPlaylistItem(it)} disabled={busy}
                    className="hover-pop group relative w-32 shrink-0 snap-start text-left disabled:opacity-50">
                    <div className="relative w-full aspect-[2/3] bg-zinc-900 border border-zinc-800 rounded-lg overflow-hidden group-hover:border-amber-500/60 transition-colors">
                      <Artwork className="w-full h-full object-cover"
                        thumb={it.thumb} app={it.app} title={it.title} kind={it.ref_type} />
                      <div className="absolute inset-0 bg-black/0 group-hover:bg-black/30 transition-colors flex items-center justify-center">
                        <div className="w-11 h-11 rounded-full bg-amber-500/90 text-zinc-950 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                          <Play size={18} fill="currentColor" />
                        </div>
                      </div>
                      <div className="absolute top-1.5 left-1.5 bg-black/65 backdrop-blur-sm rounded px-1.5 py-0.5 flex items-center gap-1">
                        <Icon size={11} className="text-white/90" />
                        <span className="text-[9px] font-bold uppercase tracking-wide text-white/90">{SOURCE_LABEL[it.app] ?? it.app}</span>
                      </div>
                      {busy && <div className="absolute inset-0 bg-black/70 flex items-center justify-center"><Loader2 size={18} className="animate-spin text-amber-400" /></div>}
                    </div>
                    <div className="text-xs mt-1.5 truncate">{it.title}</div>
                    {it.year && <div className="text-[10px] text-zinc-500">{it.year}</div>}
                  </button>
                )
              })}
              {/* Accès à la playlist complète */}
              <button onClick={() => navigate(`/playlists/${dpId}`)}
                className="hover-pop shrink-0 w-32 aspect-[2/3] snap-start rounded-lg border border-dashed border-zinc-700 hover:border-amber-500/60 text-zinc-500 hover:text-amber-400 flex flex-col items-center justify-center gap-2 transition-colors self-start">
                <ListMusic size={22} />
                <span className="text-xs font-medium">Tout voir</span>
              </button>
            </Rail>
          )
        }
        if (id === 'ondeck') {
          if (!onDeckRail.length) {
            if (!onDeckLoading || onDeck.length) return null
            return <Rail key={id} icon={Film} title={RAIL_META.ondeck.label}><RailLoading wide /></Rail>
          }
          return (
            <Rail key={id} icon={Film} title={RAIL_META.ondeck.label} count={onDeckRail.length}>
              {onDeckRail.map(it => {
                const busy = launching === `ondeck:${it.ratingKey}`
                // Un film n'a pas de saison : le sous-titre répéterait le titre.
                const epPrefix = it.parentIndex != null && it.index != null ? `S${it.parentIndex}E${it.index} · ` : ''
                const mainTitle = it.grandparentTitle ?? it.title
                const subTitle = `${epPrefix}${it.title}`
                const showSub = !!epPrefix || normTitle(it.title) !== normTitle(mainTitle)
                return (
                  <button key={it.ratingKey} onClick={() => onDeckPlay(it)} disabled={busy}
                    className="hover-pop group relative w-60 shrink-0 snap-start text-left disabled:opacity-50">
                    <div className="relative w-full aspect-video bg-zinc-900 border border-zinc-800 rounded-lg overflow-hidden group-hover:border-amber-500/60 transition-colors">
                      <Artwork variant="backdrop" className="w-full h-full object-cover"
                        thumb={it.thumb} app="plex" title={it.grandparentTitle ?? it.title} kind="series" />
                      <div className="absolute inset-0 bg-black/0 group-hover:bg-black/30 transition-colors flex items-center justify-center">
                        <div className="w-11 h-11 rounded-full bg-amber-500/90 text-zinc-950 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                          <Play size={18} fill="currentColor" />
                        </div>
                      </div>
                      {(it.viewOffset ?? 0) > 0 && (it.duration ?? 0) > 0 && (
                        <div className="absolute bottom-0 inset-x-0 h-1 bg-black/40"><div className="h-full bg-amber-500" style={{ width: `${Math.min(100, Math.round((it.viewOffset! / it.duration!) * 100))}%` }} /></div>
                      )}
                      {busy && <div className="absolute inset-0 bg-black/70 flex items-center justify-center"><Loader2 size={20} className="animate-spin text-amber-400" /></div>}
                    </div>
                    <div className="text-sm mt-1.5 truncate">{mainTitle}</div>
                    {showSub && <div className="text-[11px] text-zinc-500 truncate">{subTitle}</div>}
                  </button>
                )
              })}
            </Rail>
          )
        }
        if (id === 'apps') {
          if (appsLoading && !deviceApps.length) return <Rail key={id} icon={LayoutGrid} title={RAIL_META.apps.label}><RailLoading wide /></Rail>
          if (!deviceApps.length) return null
          const appsHeader = (
            <div className="flex items-center gap-1.5">
              {hasAmazonApps && (
                <button onClick={() => saveAppsPrefs({ ...appsPrefs, hide_amazon: !appsPrefs?.hide_amazon })}
                  title="Masquer les apps système Amazon (Prime Video reste affichée)"
                  className={`inline-flex items-center gap-1.5 px-3 h-11 md:h-8 rounded-full text-xs font-semibold transition-colors ${appsPrefs?.hide_amazon ? 'bg-amber-500/25 text-amber-200' : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'}`}>
                  {appsPrefs?.hide_amazon ? <EyeOff size={14} /> : <Eye size={14} />} {appsPrefs?.hide_amazon ? 'Amazon masquées' : 'Masquer Amazon'}
                </button>
              )}
              <button onClick={() => setEditingApps(true)} title="Ordre et apps affichées"
                aria-label="Ordre et apps affichées"
                className="w-11 h-11 md:w-8 md:h-8 inline-flex items-center justify-center rounded-full bg-zinc-800 text-zinc-300 hover:bg-zinc-700">
                <Settings2 size={14} />
              </button>
            </div>
          )
          return (
            <Rail key={id} icon={LayoutGrid} title={RAIL_META.apps.label} count={visibleApps.length} headerExtra={appsHeader}>
              {!visibleApps.length && <div className="text-sm text-zinc-500 py-6">Toutes les apps sont masquées : la roue permet d'en réafficher.</div>}
              {(appsExpanded ? visibleApps : visibleApps.slice(0, APPS_COLLAPSED)).map(a => {
                const busy = launching === `app:${a.package}`
                const banner = a.has_banner ? appIconUrl(appMeta, a.package, 'banner') ?? `/api/apps/${encodeURIComponent(a.package)}/icon?variant=banner&v=${a.v}` : null
                const icon = `/api/apps/${encodeURIComponent(a.package)}/icon?v=${a.v}`
                return (
                  <button key={a.package} title={a.label} disabled={busy}
                    onClick={async () => {
                      if (!deviceId) { flash('Choisis un device', false); return }
                      setLaunching(`app:${a.package}`)
                      try {
                        const r = await launchApp(a.package, deviceId)
                        flash(r.ok ? `▶ ${a.label} ouvert` : `Échec : ${r.error}`, r.ok)
                      } finally { setLaunching(null) }
                    }}
                    className="hover-pop group relative w-44 shrink-0 snap-start text-left">
                    <div className="relative w-full aspect-video rounded-lg overflow-hidden border border-zinc-800 bg-zinc-900 group-hover:border-amber-500/60 transition-colors">
                      {/* Bannière Android TV (16:9, comme l'écran d'accueil) ; à défaut,
                          l'icône centrée sur un fond neutre. */}
                      {banner
                        ? <img src={banner} alt="" loading="lazy" className="w-full h-full object-cover" />
                        : <div className="w-full h-full flex items-center justify-center bg-gradient-to-br from-zinc-800 to-zinc-900">
                            {a.has_icon && <img src={icon} alt="" loading="lazy" className="w-14 h-14 rounded-[22%] object-contain" />}
                          </div>}
                      {busy && <div className="absolute inset-0 bg-black/70 flex items-center justify-center"><Loader2 size={18} className="animate-spin text-amber-400" /></div>}
                    </div>
                    <div className="text-xs mt-1.5 truncate text-zinc-300">{a.label}</div>
                  </button>
                )
              })}
              {visibleApps.length > APPS_COLLAPSED && (
                <button onClick={() => setAppsExpanded(v => !v)} aria-expanded={appsExpanded}
                  className="hover-pop shrink-0 w-44 aspect-video snap-start rounded-lg border border-dashed border-zinc-700 hover:border-amber-500/60 text-zinc-400 hover:text-amber-400 flex flex-col items-center justify-center gap-1.5 transition-colors self-start">
                  {appsExpanded ? <ChevronUp size={20} aria-hidden /> : <ChevronDown size={20} aria-hidden />}
                  <span className="text-xs font-medium">{appsExpanded ? 'Réduire' : `Tout afficher (${visibleApps.length - APPS_COLLAPSED} de plus)`}</span>
                </button>
              )}
            </Rail>
          )
        }
        if (id === 'quick') {
          return (
            <section key={id}>
              <div className="flex items-center gap-2 mb-3">
                <MonitorPlay size={15} className="text-amber-400" />
                <h2 className="text-sm font-medium uppercase tracking-widest text-zinc-400">{RAIL_META.quick.label}</h2>
              </div>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-3">
                {quickTiles.map(t => (
                  <button key={t.to} onClick={() => navigate(t.to)}
                    className={`hover-pop relative h-24 rounded-xl border border-zinc-800 bg-gradient-to-br ${t.grad} hover:border-amber-500/50 flex flex-col items-start justify-end p-3 text-left group`}>
                    <t.icon size={22} className="absolute top-3 right-3 text-white/70 group-hover:text-white transition-colors" />
                    <span className="font-semibold">{t.label}</span>
                  </button>
                ))}
              </div>
            </section>
          )
        }
        return null
      })}

      {/* Tendances Trakt — spinner pendant le chargement, puis films + séries du moment */}
      {discoverLoading && !discover && (
        <Rail icon={TrendingUp} title="Tendances Trakt"><RailLoading /></Rail>
      )}
      {discover && (discover.movies.length > 0 || discover.shows.length > 0) && (
        <Rail icon={TrendingUp} title="Tendances Trakt">
          {[...discover.movies.slice(0, 12), ...discover.shows.slice(0, 12)].map((item, i) => {
            const busy = launching === `disc:${item.type}:${item.title}`
            return (
              <button key={`${item.type}-${item.ids?.trakt ?? item.title}-${i}`} onClick={() => discoverPlay(item)}
                className="hover-pop group relative w-32 shrink-0 snap-start text-left">
                <div className="relative w-full aspect-[2/3] bg-zinc-900 border border-zinc-800 rounded-lg overflow-hidden group-hover:border-amber-500/60 transition-colors">
                  <Artwork className="w-full h-full object-cover"
                    thumb={item.poster} title={item.title} kind={item.type === 'show' ? 'series' : 'movie'} />
                  <div className="absolute top-1.5 left-1.5 bg-black/65 backdrop-blur-sm rounded px-1.5 py-0.5">
                    <span className="text-[9px] font-bold uppercase tracking-wide text-amber-300">{item.type === 'show' ? 'Série' : 'Film'}</span>
                  </div>
                  {busy && <div className="absolute inset-0 bg-black/60 flex items-center justify-center"><Loader2 size={18} className="animate-spin text-amber-400" /></div>}
                </div>
                <div className="text-xs mt-1.5 truncate">{item.title}</div>
                {item.year && <div className="text-[10px] text-zinc-500">{item.year}</div>}
              </button>
            )
          })}
        </Rail>
      )}

      {/* Modale de personnalisation */}
      {editing && (
        <div className="fixed inset-0 z-[100] bg-black/70 backdrop-blur-md flex items-center justify-center p-4" onClick={() => setEditing(false)}>
          <div role="dialog" aria-label="Personnaliser le dashboard"
            className="bg-zinc-900 border border-zinc-700 rounded-xl w-full max-w-md shadow-2xl" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-5 py-4 border-b border-zinc-800">
              <h3 className="font-semibold">Personnaliser</h3>
              <button onClick={() => setEditing(false)} aria-label="Fermer" className="inline-flex items-center justify-center min-w-11 min-h-11 md:min-w-0 md:min-h-0 text-zinc-500 hover:text-white"><X size={18} /></button>
            </div>
            <div className="p-5 space-y-2">
              <div className="text-[11px] uppercase tracking-wider text-zinc-500 font-semibold mb-1">Rangées (ordre + visibilité)</div>
              {rails.map((r, i) => (
                <div key={r.id} className="flex items-center gap-2 bg-zinc-800/60 rounded-lg px-3 py-2">
                  <div className="flex-1 min-w-0">
                    <div className="text-sm">{RAIL_META[r.id].label}</div>
                    {r.id === 'favorites' && <div className="text-[11px] text-zinc-500">Vide, la rangée est masquée. Ajoute des chaînes, films ou jeux avec le ♥ dans le catalogue.</div>}
                  </div>
                  <button onClick={() => moveRail(i, -1)} disabled={i === 0} aria-label="Monter"
                    className="w-11 h-11 md:w-8 md:h-8 inline-flex items-center justify-center rounded text-zinc-400 hover:text-white hover:bg-zinc-700 disabled:opacity-30"><ArrowUp size={15} /></button>
                  <button onClick={() => moveRail(i, 1)} disabled={i === rails.length - 1} aria-label="Descendre"
                    className="w-11 h-11 md:w-8 md:h-8 inline-flex items-center justify-center rounded text-zinc-400 hover:text-white hover:bg-zinc-700 disabled:opacity-30"><ArrowDown size={15} /></button>
                  <button onClick={() => toggleRail(r.id)} role="switch" aria-checked={r.on} aria-label={`Afficher ${RAIL_META[r.id].label}`}
                    className={`relative w-10 h-6 shrink-0 rounded-full transition-colors max-md:before:absolute max-md:before:-inset-2.5 max-md:before:content-[''] ${r.on ? 'bg-amber-500' : 'bg-zinc-600'}`}>
                    <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white transition-transform ${r.on ? 'translate-x-4' : 'translate-x-0.5'}`} />
                  </button>
                </div>
              ))}
              <div className="text-[11px] uppercase tracking-wider text-zinc-500 font-semibold pt-3 mb-1">Lecture</div>
              <div className="flex items-center gap-2 bg-zinc-800/60 rounded-lg px-3 py-2">
                <div className="flex-1">
                  <div className="text-sm">Épisode suivant auto</div>
                  <div className="text-[11px] text-zinc-500">Lance l'épisode suivant en fin de série (compte à rebours)</div>
                </div>
                <button onClick={toggleAutoplay} role="switch" aria-checked={autoplay} aria-label="Autoplay épisode suivant"
                  className={`relative w-10 h-6 rounded-full transition-colors shrink-0 max-md:before:absolute max-md:before:-inset-2.5 max-md:before:content-[''] ${autoplay ? 'bg-amber-500' : 'bg-zinc-600'}`}>
                  <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white transition-transform ${autoplay ? 'translate-x-4' : 'translate-x-0.5'}`} />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Réglage de la rangée « Applications » : ordre + visibilité, apps du device choisi. */}
      {editingApps && (
        <div className="fixed inset-0 z-[100] bg-black/70 backdrop-blur-md flex items-center justify-center p-4" onClick={() => setEditingApps(false)}>
          <div role="dialog" aria-label="Applications affichées"
            className="bg-zinc-900 border border-zinc-700 rounded-xl w-full max-w-md shadow-2xl flex flex-col max-h-[85vh]" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-5 py-4 border-b border-zinc-800">
              <div>
                <h3 className="font-semibold">Applications</h3>
                <div className="text-[11px] text-zinc-500">Ordre et visibilité, pour ton profil</div>
              </div>
              <button onClick={() => setEditingApps(false)} aria-label="Fermer" className="inline-flex items-center justify-center min-w-11 min-h-11 md:min-w-0 md:min-h-0 text-zinc-500 hover:text-white"><X size={18} /></button>
            </div>
            {hasAmazonApps && (
              <div className="flex items-center gap-2 mx-5 mt-4 bg-zinc-800/60 rounded-lg px-3 py-2">
                <div className="flex-1">
                  <div className="text-sm">Masquer les apps Amazon</div>
                  <div className="text-[11px] text-zinc-500">Apps système des Fire TV ; Prime Video reste affichée</div>
                </div>
                <button onClick={() => saveAppsPrefs({ ...appsPrefs, hide_amazon: !appsPrefs?.hide_amazon })} role="switch" aria-checked={!!appsPrefs?.hide_amazon} aria-label="Masquer les apps Amazon"
                  className={`relative w-10 h-6 rounded-full transition-colors shrink-0 max-md:before:absolute max-md:before:-inset-2.5 max-md:before:content-[''] ${appsPrefs?.hide_amazon ? 'bg-amber-500' : 'bg-zinc-600'}`}>
                  <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white transition-transform ${appsPrefs?.hide_amazon ? 'translate-x-4' : 'translate-x-0.5'}`} />
                </button>
              </div>
            )}
            {hasSystemApps && (
              <div className="flex items-center gap-2 mx-5 mt-4 bg-zinc-800/60 rounded-lg px-3 py-2">
                <div className="flex-1">
                  <div className="text-sm">Afficher les apps système</div>
                  <div className="text-[11px] text-zinc-500">Outils masqués par défaut (Fichiers, Téléchargements, Downloader, économiseur d'écran…)</div>
                </div>
                <button onClick={() => saveAppsPrefs({ ...appsPrefs, show_system: !appsPrefs?.show_system })} role="switch" aria-checked={!!appsPrefs?.show_system} aria-label="Afficher les apps système"
                  className={`relative w-10 h-6 rounded-full transition-colors shrink-0 max-md:before:absolute max-md:before:-inset-2.5 max-md:before:content-[''] ${appsPrefs?.show_system ? 'bg-amber-500' : 'bg-zinc-600'}`}>
                  <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white transition-transform ${appsPrefs?.show_system ? 'translate-x-4' : 'translate-x-0.5'}`} />
                </button>
              </div>
            )}
            <div className="p-5 space-y-1.5 overflow-y-auto">
              {orderedApps.map((a, i) => {
                const on = isAppVisible(a, appsPrefs)
                return (
                  <div key={a.package} className={`flex items-center gap-2 bg-zinc-800/60 rounded-lg px-3 py-1.5 ${on ? '' : 'opacity-50'}`}>
                    <AppLogo meta={appMeta} pkg={a.package} size={22} />
                    <span className="flex-1 text-sm truncate" title={a.package}>{a.label}</span>
                    <button onClick={() => saveAppsPrefs({ ...appsPrefs, order: moveAppOrder(orderedApps, i, -1, appsPrefs) })} disabled={i === 0} aria-label={`Monter ${a.label}`}
                      className="w-11 h-11 md:w-8 md:h-8 inline-flex items-center justify-center rounded text-zinc-400 hover:text-white hover:bg-zinc-700 disabled:opacity-30"><ArrowUp size={15} /></button>
                    <button onClick={() => saveAppsPrefs({ ...appsPrefs, order: moveAppOrder(orderedApps, i, 1, appsPrefs) })} disabled={i === orderedApps.length - 1} aria-label={`Descendre ${a.label}`}
                      className="w-11 h-11 md:w-8 md:h-8 inline-flex items-center justify-center rounded text-zinc-400 hover:text-white hover:bg-zinc-700 disabled:opacity-30"><ArrowDown size={15} /></button>
                    <button onClick={() => saveAppsPrefs(toggleAppVisible(a, appsPrefs))} role="switch" aria-checked={on} aria-label={`Afficher ${a.label}`}
                      className={`relative w-10 h-6 rounded-full transition-colors shrink-0 max-md:before:absolute max-md:before:-inset-2.5 max-md:before:content-[''] ${on ? 'bg-amber-500' : 'bg-zinc-600'}`}>
                      <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white transition-transform ${on ? 'translate-x-4' : 'translate-x-0.5'}`} />
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      )}

      {/* Fiche d'une tendance Trakt (contexte 'detail' : lecture + playlist, pas de décision inbox). */}
      {ficheItem && (
        <CompanionFicheCard
          item={ficheItem}
          context="detail"
          deviceId={deviceId}
          onClose={() => setFicheItem(null)}
          onDecided={() => setFicheItem(null)}
        />
      )}

      {/* Fiche d'une suggestion « Pour toi » */}
      {recoOpen && (
        <RecoDetail card={recoOpen} busy={recoWatching} onClose={() => setRecoOpen(null)}
          onWatch={onRecoWatch} onFeedback={onRecoFeedback} />
      )}
      {reco.undo && <RecoUndoBar undo={reco.undo} onUndo={reco.undoFeedback} />}

      {toast && <Toast msg={toast.msg} ok={toast.ok} />}
    </div>
  )
}
