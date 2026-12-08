import { useCallback, useEffect, useState } from 'react'
import { NavLink, Outlet, useLocation } from 'react-router-dom'
import { Library, History, Film, Radio, Compass, Gamepad2, Joystick, ChevronLeft, ChevronRight, ShieldCheck, Headphones, Puzzle, Home, ListVideo, Sparkles, WandSparkles, Menu, Eye, EyeOff } from 'lucide-react'
import { api, CATALOGS_CHANGED, type CatalogKey } from '../api'
import { useModules, refreshModules as refreshModuleList } from '../useModules'
import PoweredBy from './PoweredBy'
import { useUser, initials } from '../UserContext'
import { usePersistedState } from '../usePersistedState'
import { useIsMobile } from '../useMediaQuery'
import NowPlayingBar, { type Dock } from './NowPlayingBar'
import RemoteScreen from './RemoteScreen'
import SharedGameAlert from './SharedGameAlert'

// Horodatage de build compact (UTC) : "MM-DD HH:mm" depuis un ISO.
const fmtBuild = (iso?: string) => (iso ? iso.slice(5, 16).replace('T', ' ') : '…')

// Catalogues de la sidebar, dans l'ordre d'affichage. `module` est la clé de l'état
// `modules` qui dit si la source répond (credentials posées, plateformes trouvées…) :
// un catalogue absent n'apparaît pas, un catalogue masqué apparaît seulement en mode
// gestion. Ajouter un catalogue = une ligne ici + la clé dans api.ts/routes/catalogs.ts.
const CATALOGS: { key: CatalogKey; label: string; to: string; icon: typeof Compass }[] = [
  { key: 'discover', label: 'Découvrir', to: '/catalog/discover', icon: Compass },
  { key: 'iptv', label: 'IPTV', to: '/catalog/iptv', icon: Radio },
  { key: 'plex', label: 'Jellyfin', to: '/catalog/plex', icon: Film },
  { key: 'launchbox', label: 'LaunchBox', to: '/catalog/launchbox', icon: Gamepad2 },
  { key: 'games', label: 'Jeux', to: '/catalog/games', icon: Joystick },
]

// Icônes des modules venus du registre (le serveur donne un nom, l'écran le dessine).
const MODULE_ICONS: Record<string, typeof Compass> = { compass: Compass, radio: Radio, film: Film, gamepad: Gamepad2, joystick: Joystick, headphones: Headphones }

export default function Layout() {
  // Modules du registre qui ne font pas partie des catalogues d'origine (Livres audio…).
  const allModules = useModules()
  const extraModules = allModules.filter(m => !m.legacy && m.available)
  // Nom choisi par l'admin pour un catalogue d'origine (sinon celui de la liste ci-dessus).
  const labelOf = (key: string, fallback: string) => allModules.find(m => m.id === key)?.label ?? fallback
  const [modules, setModules] = useState<{ plex: boolean; iptv: boolean; discover: boolean; launchbox: boolean; games: boolean }>({ plex: false, iptv: false, discover: false, launchbox: false, games: true })
  const [inboxCount, setInboxCount] = useState(0)
  // Catalogues masqués (réglage global) + mode gestion qui révèle les masqués et
  // épingle les yeux (indispensable sur mobile, où il n'y a pas de survol).
  const [hiddenCatalogs, setHiddenCatalogs] = useState<CatalogKey[]>([])
  const [manageCatalogs, setManageCatalogs] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [dock, setDock] = usePersistedState<Dock>('hub.nowplaying.dock', 'bottom')
  const [backBuild, setBackBuild] = useState<{ version: string; buildTime: string } | null>(null)
  const location = useLocation()
  const { currentUser, switchProfile } = useUser()
  const isMobile = useIsMobile()
  // Sur téléphone, le panneau ancré à droite couvrirait tout l'écran et masquerait
  // le contenu : on force la barre du bas, sans toucher à la préférence enregistrée.
  const effectiveDock: Dock = isMobile ? 'bottom' : dock
  // Modules « immersifs » qui gèrent leur propre layout interne (sidebars latérales)
  const IMMERSIVE_PATHS = ['/catalog/iptv', '/catalog/plex', '/catalog/launchbox', '/catalog/games']
  const isImmersive = IMMERSIVE_PATHS.includes(location.pathname) || location.pathname.startsWith('/admin')

  // Programme derrière le catalogue affiché, pour la mention en bas de page.
  const currentProduct = allModules.find(m => m.product && (location.pathname === m.route || location.pathname.startsWith(m.route + '/')))?.product ?? null

  // Sur mobile, la sidebar est un drawer (toujours « étendue » dedans). Le mode
  // réduit (w-14) ne concerne que le desktop.
  const showCollapsed = collapsed && !isMobile

  // Cascade : la sidebar système se réduit en entrant dans un module immersif,
  // et se redéveloppe en revenant sur une route classique.
  useEffect(() => {
    setCollapsed(isImmersive)
  }, [isImmersive])

  // Le drawer mobile se referme à chaque changement de route.
  useEffect(() => { setMobileNavOpen(false) }, [location.pathname])

  // Version/build du backend (pour vérifier l'alignement front/back dans le footer).
  useEffect(() => { fetch('/api/version').then(r => r.json()).then(setBackBuild).catch(() => {}) }, [])

  const refreshModules = useCallback(() => {
    Promise.all([
      api.plex.status().catch(() => ({ connected: false })),
      api.plex.plexStatus().catch(() => ({ connected: false })),
      api.iptv.credentials().catch(() => []),
      fetch('/api/launchbox/platforms').then(r => r.json()).catch(() => []),
    ]).then(([plex, plexAccount, iptv, lbPlatforms]) => {
      // plex = médiathèque Jellyfin ; Découvertes s'appuie encore sur le compte Plex.
      setModules({ plex: plex.connected, iptv: iptv.length > 0, discover: plexAccount.connected, launchbox: lbPlatforms.length > 0, games: true })
    })
    refreshModuleList()
  }, [])

  useEffect(() => { refreshModules() }, [location.pathname, refreshModules])
  useEffect(() => {
    const onFocus = () => refreshModules()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshModules])

  // Catalogues masqués : lus au montage puis à chaque changement (même onglet).
  const refreshHiddenCatalogs = useCallback(() => {
    api.catalogs.hidden()
      .then(r => setHiddenCatalogs(r.hidden))
      .catch(() => { /* backend pas encore à jour : tout reste visible */ })
  }, [])
  useEffect(() => { refreshHiddenCatalogs() }, [refreshHiddenCatalogs])
  useEffect(() => {
    const onChanged = () => { refreshHiddenCatalogs(); refreshModules() }
    window.addEventListener(CATALOGS_CHANGED, onChanged)
    return () => window.removeEventListener(CATALOGS_CHANGED, onChanged)
  }, [refreshHiddenCatalogs, refreshModules])
  // Plus rien de masqué : le bouton de gestion disparaît, on sort du mode pour ne
  // pas laisser les yeux épinglés sans moyen de les replier.
  useEffect(() => { if (hiddenCatalogs.length === 0) setManageCatalogs(false) }, [hiddenCatalogs])

  // Masquer / réafficher un catalogue. Optimiste : la sidebar réagit tout de suite,
  // et on revient à l'état du serveur si le PUT échoue.
  const toggleCatalog = useCallback((key: CatalogKey) => {
    setHiddenCatalogs(prev => {
      const next = prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key]
      api.catalogs.setHidden(next)
        .then(() => window.dispatchEvent(new Event(CATALOGS_CHANGED)))
        .catch(() => setHiddenCatalogs(prev)) // PUT refusé/backend absent : on remet l'état connu
      return next
    })
  }, [])

  // Badge Découvertes : nombre d'items 'pending' dans la boîte de réception.
  const refreshInbox = useCallback(() => {
    api.companion.inbox()
      .then(list => setInboxCount(list.filter(i => i.status === 'pending').length))
      .catch(() => { /* route absente / hors-ligne : pas de badge */ })
  }, [])
  useEffect(() => { refreshInbox() }, [location.pathname, refreshInbox])
  useEffect(() => {
    const onChanged = () => refreshInbox()
    window.addEventListener('hub:inbox-changed', onChanged)
    window.addEventListener('focus', onChanged)
    const t = setInterval(refreshInbox, 60000)
    return () => {
      window.removeEventListener('hub:inbox-changed', onChanged)
      window.removeEventListener('focus', onChanged)
      clearInterval(t)
    }
  }, [refreshInbox])

  const linkClass = ({ isActive }: { isActive: boolean }) =>
    `flex items-center text-sm transition-colors ${
      showCollapsed ? 'justify-center px-0 py-2.5' : 'gap-3 px-5 py-3 md:py-2.5'
    } ${
      isActive ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/50'
    }`

  const subLinkClass = ({ isActive }: { isActive: boolean }) =>
    `flex items-center transition-colors ${
      showCollapsed ? 'justify-center px-0 py-1.5 text-xs' : 'gap-2 pl-12 pr-5 py-2.5 md:py-1.5 text-sm md:text-xs'
    } ${
      isActive ? 'bg-zinc-800 text-white' : 'text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800/40'
    }`

  return (
    <div className="flex flex-col h-[100dvh] overflow-hidden">
      <div className="flex flex-1 min-h-0">
      {/* Scrim du drawer mobile */}
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/60 md:hidden animate-[fadein_150ms_ease-out]"
          onClick={() => setMobileNavOpen(false)}
          aria-hidden
        />
      )}
      <aside
        className={`bg-zinc-900 border-r border-zinc-800 flex flex-col overflow-hidden shrink-0
          fixed inset-y-0 left-0 z-50 w-64 max-w-[82vw] transition-transform duration-200
          ${mobileNavOpen ? 'translate-x-0' : '-translate-x-full'}
          md:static md:z-auto md:translate-x-0 md:max-w-none md:transition-[width] md:duration-200
          ${showCollapsed ? 'md:w-14 md:cursor-pointer' : 'md:w-52'}`}
        // Vue élargie d'un simple clic (desktop) : quand la sidebar est réduite, cliquer
        // n'importe où (hors lien/bouton, qui gardent leur action) la développe.
        onClick={e => {
          if (!isMobile && collapsed && !(e.target as HTMLElement).closest('a, button')) setCollapsed(false)
        }}
      >
        {/* Header */}
        <div className="h-[53px] shrink-0 border-b border-zinc-800 flex items-center px-3">
          {showCollapsed
            ? <Library size={16} strokeWidth={1.8} className="mx-auto text-zinc-500" />
            : <span className="text-sm font-semibold tracking-widest uppercase text-zinc-400 truncate">Hub MediaCenter</span>
          }
        </div>

        {/* Navigation */}
        <nav className="flex-1 py-3 overflow-y-auto overflow-x-hidden">
          <NavLink to="/" end title={showCollapsed ? 'Accueil' : undefined} className={linkClass}>
            <Home size={15} strokeWidth={1.8} />
            {!showCollapsed && 'Accueil'}
          </NavLink>

          <NavLink to="/pour-toi" title={showCollapsed ? 'Pour toi' : undefined} className={linkClass}>
            <WandSparkles size={15} strokeWidth={1.8} />
            {!showCollapsed && 'Pour toi'}
          </NavLink>

          {showCollapsed
            ? <div className="border-t border-zinc-800/60 mx-2 my-2" />
            : <div className="flex items-center gap-3 px-5 pt-3 pb-1 text-[10px] uppercase tracking-widest text-zinc-600 font-medium">
                <Library size={11} strokeWidth={2} />
                Catalogue
                {hiddenCatalogs.length > 0 && (
                  <button
                    onClick={() => setManageCatalogs(v => !v)}
                    title={manageCatalogs ? 'Masquer les catalogues désactivés' : `${hiddenCatalogs.length} catalogue(s) désactivé(s) — afficher pour réactiver`}
                    aria-pressed={manageCatalogs}
                    className={`ml-auto -mr-1 px-1 py-0.5 rounded flex items-center gap-1 transition-colors ${
                      manageCatalogs ? 'text-zinc-300 bg-zinc-800' : 'text-zinc-600 hover:text-zinc-300 hover:bg-zinc-800/60'
                    }`}
                  >
                    <EyeOff size={11} strokeWidth={2} />
                    <span className="text-[10px] leading-none">{hiddenCatalogs.length}</span>
                  </button>
                )}
              </div>
          }

          {[...CATALOGS.map(c => ({ ...c, label: labelOf(c.key, c.label) })), ...extraModules.map(m => ({ key: m.id, label: m.label, to: m.route, icon: MODULE_ICONS[m.icon] ?? Puzzle }))].map(({ key, label, to, icon: Icon }) => {
            if (key in modules && !(modules as Record<string, boolean>)[key]) return null
            const isHidden = hiddenCatalogs.includes(key)
            // Un catalogue masqué ne réapparaît qu'en mode gestion, et seulement en
            // sidebar étendue (réduite, il n'y a pas la place pour l'œil).
            if (isHidden && (!manageCatalogs || showCollapsed)) return null
            return (
              <div key={key} className={`relative group ${isHidden ? 'opacity-50' : ''}`}>
                <NavLink to={to} title={showCollapsed ? label : undefined} className={subLinkClass}>
                  <Icon size={showCollapsed ? 15 : 12} strokeWidth={1.8} />
                  {!showCollapsed && label}
                </NavLink>
                {!showCollapsed && (
                  <button
                    onClick={() => toggleCatalog(key)}
                    title={isHidden ? `Réactiver ${label}` : `Désactiver ${label}`}
                    aria-label={isHidden ? `Réactiver le catalogue ${label}` : `Désactiver le catalogue ${label}`}
                    className={`absolute right-1.5 top-1/2 -translate-y-1/2 p-1.5 md:p-1 rounded text-zinc-500 hover:text-zinc-100 hover:bg-zinc-700/70 transition
                      ${manageCatalogs || isHidden ? '' : 'md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100'}`}
                  >
                    {isHidden ? <Eye size={13} strokeWidth={1.8} /> : <EyeOff size={13} strokeWidth={1.8} />}
                  </button>
                )}
              </div>
            )
          })}

          <div className="h-3" />

          <NavLink to="/playlists" title={showCollapsed ? 'Playlists' : undefined} className={linkClass}>
            <ListVideo size={15} strokeWidth={1.8} />
            {!showCollapsed && 'Playlists'}
          </NavLink>

          <NavLink to="/discoveries" title={showCollapsed ? 'Découvertes' : undefined} className={linkClass}>
            <div className="relative">
              <Sparkles size={15} strokeWidth={1.8} />
              {inboxCount > 0 && (
                <span className="absolute -top-1.5 -right-1.5 min-w-[15px] h-[15px] px-0.5 rounded-full bg-amber-500 text-black text-[9px] font-bold flex items-center justify-center leading-none">
                  {inboxCount > 99 ? '99+' : inboxCount}
                </span>
              )}
            </div>
            {!showCollapsed && (
              <span className="flex-1 flex items-center justify-between">
                Découvertes
                {inboxCount > 0 && (
                  <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-amber-500 text-black text-[10px] font-bold flex items-center justify-center leading-none">
                    {inboxCount > 99 ? '99+' : inboxCount}
                  </span>
                )}
              </span>
            )}
          </NavLink>

          <NavLink to="/history" title={showCollapsed ? 'Historique' : undefined} className={linkClass}>
            <History size={15} strokeWidth={1.8} />
            {!showCollapsed && 'Historique'}
          </NavLink>

          <NavLink to="/admin" title={showCollapsed ? 'Admin' : undefined} className={linkClass}>
            <ShieldCheck size={15} strokeWidth={1.8} />
            {!showCollapsed && 'Admin'}
          </NavLink>
        </nav>

        {/* Profil courant + switch */}
        {currentUser && (
          <button
            onClick={switchProfile}
            title={showCollapsed ? `${currentUser.name} — changer de profil` : 'Changer de profil'}
            className={`shrink-0 border-t border-zinc-800 flex items-center py-2.5 hover:bg-zinc-800/50 transition-colors ${showCollapsed ? 'justify-center px-0' : 'gap-2.5 px-4'}`}
          >
            <div className="w-7 h-7 rounded-lg flex items-center justify-center text-[11px] font-semibold text-black/80 shrink-0" style={{ backgroundColor: currentUser.avatar_color }}>
              {initials(currentUser.name)}
            </div>
            {!showCollapsed && (
              <div className="flex-1 min-w-0 text-left">
                <div className="text-xs font-medium text-zinc-200 truncate">{currentUser.name}</div>
                <div className="text-[10px] text-zinc-500">Changer de profil</div>
              </div>
            )}
          </button>
        )}

        {/* Footer toggle (réduction = desktop uniquement) */}
        <div className="h-[45px] shrink-0 border-t border-zinc-800 hidden md:flex items-center px-3">
          {!showCollapsed && (
            <div className="mr-auto flex flex-col leading-tight text-[10px] text-zinc-600"
              title={`front build ${__BUILD_TIME__}\nback build ${backBuild?.buildTime ?? '?'} (UTC)`}>
              <span>front v{__APP_VERSION__} · {fmtBuild(__BUILD_TIME__)}</span>
              <span>back v{backBuild?.version ?? '…'} · {fmtBuild(backBuild?.buildTime)}</span>
            </div>
          )}
          <button
            onClick={() => setCollapsed(v => !v)}
            title={showCollapsed ? 'Agrandir la sidebar' : 'Réduire la sidebar'}
            className={`text-zinc-600 hover:text-zinc-300 transition-colors ${showCollapsed ? 'mx-auto' : ''}`}
          >
            {showCollapsed ? <ChevronRight size={14} /> : <ChevronLeft size={14} />}
          </button>
        </div>
      </aside>

      {/* Colonne contenu : barre du haut mobile + zone principale.
          Ancré à droite en fenêtre étroite, on masque complètement cette colonne
          pour que le panneau de contrôle occupe 100 % (sinon un liseré d'accueil
          reste visible et inutilisable). On y revient via le bouton « ancrer en bas ». */}
      <div className={`flex-1 flex-col min-w-0 ${effectiveDock === 'right' ? 'hidden md:flex' : 'flex'}`}>
        {/* Barre d'app mobile (hamburger + titre + profil) */}
        <header className="md:hidden h-12 shrink-0 bg-zinc-900 border-b border-zinc-800 flex items-center gap-1 px-1">
          <button
            onClick={() => setMobileNavOpen(true)}
            aria-label="Ouvrir le menu"
            className="w-11 h-11 flex items-center justify-center text-zinc-300 hover:text-white shrink-0"
          >
            <Menu size={22} strokeWidth={1.8} />
          </button>
          <span className="text-sm font-semibold tracking-widest uppercase text-zinc-400 truncate">Hub MediaCenter</span>
          <div className="flex-1" />
          {currentUser && (
            <button
              onClick={switchProfile}
              aria-label={`${currentUser.name} — changer de profil`}
              className="w-11 h-11 flex items-center justify-center shrink-0"
            >
              <span className="w-8 h-8 rounded-lg flex items-center justify-center text-[12px] font-semibold text-black/80" style={{ backgroundColor: currentUser.avatar_color }}>
                {initials(currentUser.name)}
              </span>
            </button>
          )}
        </header>

        <main className={`flex-1 ${isImmersive ? 'overflow-hidden' : 'overflow-y-auto p-4 md:p-6'}`}>
          <Outlet />
        </main>
        {currentProduct && (
          <div className="shrink-0 h-7 px-4 border-t border-zinc-800/70 bg-zinc-950 flex items-center justify-end">
            <PoweredBy product={currentProduct} />
          </div>
        )}
      </div>

      {/* Contrôle média ancré à droite (panneau vertical riche) */}
      {effectiveDock === 'right' && <NowPlayingBar dock="right" onToggleDock={() => setDock(d => d === 'right' ? 'bottom' : 'right')} />}
      </div>

      {/* …ou ancré en bas (barre horizontale). Se masque si rien ne joue. */}
      {effectiveDock === 'bottom' && <NowPlayingBar dock="bottom" onToggleDock={() => setDock(d => d === 'right' ? 'bottom' : 'right')} />}

      {/* Modale miroir d'écran (ws-scrcpy), ouverte par les boutons « Remote » */}
      <RemoteScreen />

      {/* Annonce des parties à plusieurs ouvertes dans FrontStation */}
      <SharedGameAlert />
    </div>
  )
}
