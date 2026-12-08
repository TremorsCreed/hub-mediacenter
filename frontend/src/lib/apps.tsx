// Nom lisible et logo des apps des devices, remontés par l'agent (table app_meta côté
// backend). Évite d'afficher « com.crunchyroll.crunchyroid » : on montre « Crunchyroll »
// et son logo, comme l'accueil Android TV.
import { useEffect, useState } from 'react'
import type { AppsPrefs } from '../api'

export interface AppMeta { package: string; label: string; has_icon: boolean; has_banner: boolean; v: number }

// Labels courts que l'agent envoie déjà pour les apps qu'il connaît (packageToAppLabel).
const SHORT_LABEL: Record<string, string> = {
  plex: 'Jellyfin', youtube: 'YouTube', netflix: 'Netflix', tivimate: 'TiviMate', vlc: 'VLC',
  justplayer: 'Just Player', mxplayer: 'MX Player', spotify: 'Spotify', disney: 'Disney+',
  kodi: 'Kodi', iptv: 'IPTV', app: 'App',
}

// Chargé une seule fois par page : la liste change rarement (installation d'une app).
let cache: Promise<Map<string, AppMeta>> | null = null
function load(): Promise<Map<string, AppMeta>> {
  if (!cache) {
    cache = fetch('/api/apps')
      .then(r => (r.ok ? r.json() : []))
      .then((list: AppMeta[]) => new Map(list.map(a => [a.package, a])))
      .catch(() => { cache = null; return new Map<string, AppMeta>() })
  }
  return cache
}

export function useAppMeta(): Map<string, AppMeta> {
  const [meta, setMeta] = useState<Map<string, AppMeta>>(new Map())
  useEffect(() => { let on = true; load().then(m => { if (on) setMeta(m) }); return () => { on = false } }, [])
  return meta
}

// Nom à afficher. `app` est le label de l'agent (court, ou le package brut quand il ne
// connaît pas l'app), `pkg` le package quand on l'a : on préfère le nom réel de l'app.
export function appName(meta: Map<string, AppMeta>, app?: string | null, pkg?: string | null): string {
  const byPkg = (pkg && meta.get(pkg)?.label) || (app && meta.get(app)?.label)
  if (byPkg) return byPkg
  if (app && SHORT_LABEL[app]) return SHORT_LABEL[app]
  const raw = app || pkg
  if (!raw) return 'Lecture'
  // Package inconnu : on garde le dernier segment, capitalisé, plutôt que le nom brut.
  if (raw.includes('.')) {
    const last = raw.split('.').filter(Boolean).pop() ?? raw
    return last.charAt(0).toUpperCase() + last.slice(1)
  }
  return raw
}

// Apps installées sur un device, les plus utilisées récemment d'abord.
export function useDeviceApps(deviceId?: string | null): { apps: AppMeta[]; loading: boolean } {
  const [apps, setApps] = useState<AppMeta[]>([])
  const [loading, setLoading] = useState(false)
  useEffect(() => {
    if (!deviceId) { setApps([]); return }
    let on = true
    setLoading(true)
    fetch(`/api/apps?device_id=${encodeURIComponent(deviceId)}`)
      .then(r => (r.ok ? r.json() : []))
      .then((list: AppMeta[]) => { if (on) setApps(list) })
      .catch(() => { if (on) setApps([]) })
      .finally(() => { if (on) setLoading(false) })
    return () => { on = false }
  }, [deviceId])
  return { apps, loading }
}

export async function launchApp(pkg: string, deviceId: string): Promise<{ ok: boolean; label?: string; error?: string }> {
  const r = await fetch(`/api/apps/${encodeURIComponent(pkg)}/launch`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device_id: deviceId }),
  })
  const j = await r.json().catch(() => ({}))
  return r.ok ? { ok: true, label: j.label } : { ok: false, error: j.error || `HTTP ${r.status}` }
}

export function appIconUrl(meta: Map<string, AppMeta>, pkg?: string | null, variant: 'icon' | 'banner' = 'icon'): string | null {
  const a = pkg ? meta.get(pkg) : undefined
  if (!a || !a.has_icon) return null
  return `/api/apps/${encodeURIComponent(a.package)}/icon?${variant === 'banner' ? 'variant=banner&' : ''}v=${a.v}`
}

// Petit logo carré de l'app (rien si on ne l'a pas encore).
export function AppLogo({ meta, pkg, size = 16, className = '' }: {
  meta: Map<string, AppMeta>; pkg?: string | null; size?: number; className?: string
}) {
  const url = appIconUrl(meta, pkg)
  if (!url) return null
  return <img src={url} alt="" width={size} height={size} loading="lazy"
    className={`rounded-[22%] object-contain shrink-0 ${className}`} style={{ width: size, height: size }} />
}

// ── Personnalisation de la rangée « Applications » ──────────────────────────────
// Prime Video est un service qu'on regarde, pas une app système : le filtre le garde.
const AMAZON_KEEP = new Set(['com.amazon.amazonvideo.livingroom', 'com.amazon.avod.thirdpartyclient'])

export function isAmazonSystemApp(a: AppMeta): boolean {
  if (AMAZON_KEEP.has(a.package)) return false
  return a.package.startsWith('com.amazon.') || a.package.startsWith('amazon.') || /^amazon/i.test(a.label)
}

// Outils système et installateurs, masqués par défaut dans la rangée « Applications ».
// Le test porte sur le nom (sans accents ni majuscules) ou sur le paquet. Les noms courts
// et génériques (Fichiers, Téléchargements, Downloader) sont comparés en entier pour ne pas
// attraper une vraie appli qui les contiendrait.
const SYSTEM_APP_EXACT = new Set(['fichiers', 'telechargements', 'downloader', 'appstore', 'filelinked', 'apktime'])
const SYSTEM_APP_PATTERNS: RegExp[] = [
  /background apps/, /process list/, /economiseur d'?ecran/, /screen ?saver/, /launch on boot/,
  /appstarter/, /verification (de l')?etat systeme/, /interface utilisateur du profil/,
  /search\+? toolbar/, /kftv launcher/,
]
const SYSTEM_APP_PACKAGES: RegExp[] = [/\.appstarter/, /kftv/, /\.filelinked/, /apktime/, /\.downloader$/]
const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()

export function isDefaultSystemApp(a: AppMeta): boolean {
  const name = fold(a.label || '')
  if (SYSTEM_APP_EXACT.has(name)) return true
  if (SYSTEM_APP_PATTERNS.some(r => r.test(name))) return true
  const pkg = (a.package || '').toLowerCase()
  return SYSTEM_APP_PACKAGES.some(r => r.test(pkg))
}

// Filtres automatiques : outils système (sauf si le profil les veut) et Amazon sur demande.
function hiddenByFilter(a: AppMeta, p: AppsPrefs | undefined): boolean {
  if (!p?.show_system && isDefaultSystemApp(a)) return true
  return !!(p?.hide_amazon && isAmazonSystemApp(a))
}

// Un choix explicite du profil (affichée, puis masquée) l'emporte sur les filtres.
export function isAppVisible(a: AppMeta, p: AppsPrefs | undefined): boolean {
  if (p?.shown?.includes(a.package)) return true
  if (p?.hidden?.includes(a.package)) return false
  return !hiddenByFilter(a, p)
}

// Applique l'ordre choisi : les apps listées d'abord dans cet ordre, puis les autres dans
// l'ordre reçu (usage récent puis nom, calculé par le backend).
export function orderApps(apps: AppMeta[], p: AppsPrefs | undefined): AppMeta[] {
  const idx = new Map((p?.order ?? []).map((pkg, i) => [pkg, i]))
  return apps
    .map((a, i) => ({ a, i }))
    .sort((x, y) => {
      const ox = idx.get(x.a.package), oy = idx.get(y.a.package)
      if (ox != null && oy != null) return ox - oy
      if (ox != null) return -1
      if (oy != null) return 1
      return x.i - y.i
    })
    .map(x => x.a)
}

// Déplace une app dans la liste affichée et renvoie le nouvel ordre complet : celui
// de ce device d'abord, puis les packages des autres devices déjà ordonnés.
export function moveAppOrder(list: AppMeta[], i: number, dir: number, p: AppsPrefs | undefined): string[] {
  const j = i + dir
  const pkgs = list.map(a => a.package)
  if (j < 0 || j >= pkgs.length) return p?.order ?? pkgs
  ;[pkgs[i], pkgs[j]] = [pkgs[j], pkgs[i]]
  const here = new Set(pkgs)
  return [...pkgs, ...(p?.order ?? []).filter(x => !here.has(x))]
}

export function toggleAppVisible(a: AppMeta, p: AppsPrefs | undefined): AppsPrefs {
  const hidden = new Set(p?.hidden ?? []), shown = new Set(p?.shown ?? [])
  if (isAppVisible(a, p)) { hidden.add(a.package); shown.delete(a.package) }
  else {
    hidden.delete(a.package)
    // Encore masquée par un filtre (système ou Amazon) : on la force visible.
    if (hiddenByFilter(a, p)) shown.add(a.package)
  }
  return { ...p, hidden: [...hidden], shown: [...shown] }
}
