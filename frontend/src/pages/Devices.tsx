import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { createPortal } from 'react-dom'
import { QRCodeSVG } from 'qrcode.react'
import { api, Credential, Device, DeviceConfig } from '../api'
import { Wifi, WifiOff, Trash2, ChevronDown, ChevronUp, Save, MonitorPlay, Radar, Loader2, CheckCircle2, Download, Upload, Smartphone, X } from 'lucide-react'
import { launchRemote, canRemote } from '../remote'
import { useModalA11y } from '../useModalA11y'
import type { DiscoverResult } from '../api'

// Modale d'appairage : un QR encode l'URL de base du Hub, à scanner depuis l'app
// companion du téléphone. Repli texte sous le QR si le scan échoue.
function PairModal({ onClose }: { onClose: () => void }) {
  const url = window.location.origin
  const ref = useModalA11y(true, onClose)
  return createPortal(
    <div className="fixed inset-0 z-[120] bg-black/75 backdrop-blur-md flex items-center justify-center p-4" onClick={onClose}>
      <div ref={ref} className="bg-zinc-900 border border-zinc-700 rounded-xl w-full max-w-sm p-6 relative text-center" onClick={e => e.stopPropagation()}>
        <button onClick={onClose} aria-label="Fermer" className="absolute top-1 right-1 w-11 h-11 flex items-center justify-center text-zinc-500 hover:text-white"><X size={18} /></button>
        <h3 className="text-sm font-semibold flex items-center justify-center gap-2 mb-1"><Smartphone size={16} className="text-amber-400" /> Relier un téléphone</h3>
        <p className="text-xs text-zinc-500 mb-4">Scanne ce code depuis l'appli du Hub sur le téléphone pour la relier à ce Hub.</p>
        <div className="inline-block bg-white rounded-lg p-3">
          <QRCodeSVG value={url} size={196} level="M" />
        </div>
        <div className="mt-4">
          <div className="text-[11px] text-zinc-500 mb-1">Ou saisis cette adresse dans l'appli :</div>
          <code className="text-sm text-amber-300 break-all">{url}</code>
        </div>
        <a href={`${url}/api/companion/apk`} download
          className="mt-5 inline-flex items-center justify-center gap-2 w-full rounded-lg bg-amber-500 hover:bg-amber-400 text-black text-sm font-semibold h-11 transition-colors">
          <Smartphone size={15} /> Télécharger l'appli (.apk)
        </a>
        <p className="text-[11px] text-zinc-500 mt-2">Installe-la, puis ouvre-la une fois pour la relier à ce Hub.</p>
      </div>
    </div>,
    document.body,
  )
}

const CONTENT_TYPES: { key: string; label: string }[] = [
  { key: 'movie', label: 'Films' },
  { key: 'episode', label: 'Épisodes' },
  { key: 'music', label: 'Musique' },
  { key: 'live_channel', label: 'TV en direct' },
  { key: 'vod', label: 'Films et séries IPTV' },
]
// « plex » est l'identifiant historique de la bibliothèque, servie par Jellyfin.
const APP_NAMES: Record<string, string> = { iptv: 'IPTV', plex: 'Jellyfin', kodi: 'Kodi' }
// Ce qu'un appareil sait lancer, en clair (capacités annoncées par son appli).
const CAP_NAMES: Record<string, string> = { plex: 'Jellyfin', iptv: 'IPTV', app: 'applications', external: 'liens web', launchbox: 'LaunchBox', kodi: 'Kodi' }
const PLATFORM_NAMES: Record<string, string> = { fire_tv: 'Fire TV', shield: 'Shield', android_tv: 'Android TV', pc_windows: 'PC Windows', android: 'Android', companion: 'Téléphone' }
const platformName = (p: string) => PLATFORM_NAMES[p] ?? p
const DEFAULT_CONFIG: DeviceConfig = { xtream_server: '', xtream_user: '', xtream_pass: '', xtream_ext: 'ts', plex_server_id: '', app_mappings: {}, xtream_credential_id: null, tvoverlay_enabled: false, overlay_player_duration: 0, iptv_player: 'auto' }

const STALE_MS = 30 * 24 * 60 * 60 * 1000
// Champs : 44 px de haut au doigt, plus compacts à la souris.
const CONTROL = 'bg-zinc-800 border border-zinc-700 rounded px-2 h-11 sm:h-9 text-sm text-white focus:outline-none focus:border-zinc-500'
const SECTION = 'text-xs text-zinc-400 font-medium uppercase tracking-wide mb-2'

// « il y a 3 min », « il y a 5 j » : plus parlant qu'une date pour juger si un appareil est vivant.
function ago(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (s < 90) return "à l'instant"
  if (s < 3600) return `il y a ${Math.round(s / 60)} min`
  if (s < 86400) return `il y a ${Math.round(s / 3600)} h`
  if (s < 60 * 86400) return `il y a ${Math.round(s / 86400)} j`
  return `il y a ${Math.round(s / (30 * 86400))} mois`
}

// Réglages d'un appareil. La source IPTV se choisit parmi celles d'Identifiants ; sans
// choix, le Hub prend la première source active. Les anciens champs saisis à la main
// (serveur, compte) ne sont plus proposés.
function ConfigPanel({ deviceId, credentials }: { deviceId: string; credentials: Credential[] }) {
  const [cfg, setCfg] = useState<DeviceConfig>(DEFAULT_CONFIG)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    api.devices.getConfig(deviceId).then(setCfg).catch(() => {})
  }, [deviceId])

  const setMapping = (type: string, app: string) =>
    setCfg(prev => ({ ...prev, app_mappings: { ...prev.app_mappings, [type]: app } }))

  const sources = credentials.filter(c => c.type === 'xtream' && c.enabled !== false)

  const save = async () => {
    setSaving(true); setErr(null)
    try {
      await api.devices.saveConfig(deviceId, cfg)
      setSaved(true)
      setTimeout(() => setSaved(false), 2000)
    } catch (e: any) {
      setErr(e?.message || 'Enregistrement impossible.')
    } finally {
      setSaving(false)
    }
  }

  const appOptions = ['', 'plex', 'iptv', 'kodi']

  return (
    <div className="mt-3 pt-3 border-t border-zinc-800 space-y-5">
      <div>
        <div className={SECTION}>Source IPTV</div>
        {sources.length === 0 ? (
          <p className="text-xs text-zinc-500">
            Aucune source IPTV active. <Link to="/admin/credentials" className="text-amber-400 hover:underline">En ajouter une dans Identifiants</Link>.
          </p>
        ) : (
          <select
            aria-label="Source IPTV de cet appareil"
            className={`${CONTROL} w-full sm:w-auto sm:min-w-64`}
            value={cfg.xtream_credential_id ?? ''}
            onChange={e => setCfg(p => e.target.value
              ? { ...p, xtream_credential_id: Number(e.target.value) }
              // Sans source choisie, d'anciens champs saisis à la main primeraient : on les vide.
              : { ...p, xtream_credential_id: null, xtream_server: '', xtream_user: '', xtream_pass: '' })}
          >
            <option value="">Automatique (première source active)</option>
            {sources.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        )}
      </div>

      <div>
        <div className={SECTION}>Application par type de contenu</div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {CONTENT_TYPES.map(t => (
            <label key={t.key} className="flex items-center gap-2">
              <span className="text-xs text-zinc-400 w-36 shrink-0">{t.label}</span>
              <select
                className={`${CONTROL} flex-1 min-w-0`}
                value={cfg.app_mappings[t.key] ?? ''}
                onChange={e => setMapping(t.key, e.target.value)}
              >
                {appOptions.map(a => <option key={a} value={a}>{a ? (APP_NAMES[a] ?? a) : 'Automatique'}</option>)}
              </select>
            </label>
          ))}
        </div>
      </div>

      <div>
        <div className={SECTION}>Lecture</div>
        <label className="flex items-center gap-2 flex-wrap">
          <span className="text-xs text-zinc-400 w-36 shrink-0">Lecteur IPTV</span>
          <select
            className={`${CONTROL} flex-1 min-w-0 sm:flex-none`}
            value={cfg.iptv_player ?? 'auto'}
            onChange={e => setCfg(prev => ({ ...prev, iptv_player: e.target.value as DeviceConfig['iptv_player'] }))}
          >
            <option value="auto">Automatique (conseillé)</option>
            <option value="justplayer">Just Player</option>
            <option value="mxplayer">MX Player</option>
            <option value="vlc">VLC</option>
            <option value="tivimate">TiviMate</option>
          </select>
        </label>
        <p className="text-[11px] text-zinc-600 mt-1">Automatique : MX Player pour le direct, Just Player pour les films et séries.</p>

        <label className="flex items-center gap-2 cursor-pointer select-none min-h-11 mt-2">
          <input
            type="checkbox"
            className="accent-amber-500 w-4 h-4"
            checked={cfg.tvoverlay_enabled}
            onChange={e => setCfg(prev => ({ ...prev, tvoverlay_enabled: e.target.checked }))}
          />
          <span className="text-sm text-zinc-200">Bandeau du Hub à l'écran</span>
        </label>
        <p className="text-[11px] text-zinc-600">Affiche le titre et l'affiche sur le téléviseur au lancement d'une lecture.</p>
        {cfg.tvoverlay_enabled && (
          <label className="flex items-center gap-2 flex-wrap mt-2">
            <span className="text-xs text-zinc-400 w-36 shrink-0">Masquer après</span>
            <input
              type="number" min={0} max={600} inputMode="numeric"
              className={`${CONTROL} w-20`}
              value={cfg.overlay_player_duration}
              onChange={e => setCfg(prev => ({ ...prev, overlay_player_duration: Math.max(0, Math.min(600, parseInt(e.target.value || '0'))) }))}
            />
            <span className="text-xs text-zinc-500">secondes (0 = reste affiché)</span>
          </label>
        )}
      </div>

      <div className="flex items-center gap-3 flex-wrap">
        <button
          onClick={save}
          disabled={saving}
          className="h-11 flex items-center gap-1.5 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-black text-sm font-medium px-4 rounded transition-colors"
        >
          {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
          {saved ? 'Envoyé' : saving ? 'Envoi…' : 'Enregistrer et envoyer à l\'appareil'}
        </button>
        {err && <span role="alert" className="text-xs text-red-400">{err}</span>}
        <span className="text-[11px] text-zinc-600 font-mono ml-auto" title="Identifiant interne de l'appareil">{deviceId}</span>
      </div>
    </div>
  )
}

export default function Devices() {
  const [devices, setDevices] = useState<Device[]>([])
  const [credentials, setCredentials] = useState<Credential[]>([])
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [scan, setScan] = useState<DiscoverResult | null>(null)
  const [scanning, setScanning] = useState(false)
  const [apkPresent, setApkPresent] = useState<boolean | null>(null)
  const [uploading, setUploading] = useState(false)
  const [deploying, setDeploying] = useState<string | null>(null)
  const [deployMsg, setDeployMsg] = useState<{ ip: string; ok: boolean; text: string } | null>(null)
  const [players, setPlayers] = useState<{ id: string; label: string; size: number }[]>([])
  const [playerBusy, setPlayerBusy] = useState(false)
  const [pairOpen, setPairOpen] = useState(false)

  const load = async () => setDevices(await api.devices.list())
  const refreshApk = () => api.discover.apkStatus().then(s => setApkPresent(s.present)).catch(() => setApkPresent(null))
  const refreshPlayers = () => api.discover.players().then(setPlayers).catch(() => setPlayers([]))

  const fetchJP = async () => {
    setPlayerBusy(true)
    try { const r = await api.discover.fetchJustPlayer(); await refreshPlayers(); alert(`Just Player ${r.version} récupéré (${(r.size/1e6).toFixed(1)} Mo)`) }
    catch (e: any) { alert(e.message || 'Échec') }
    finally { setPlayerBusy(false) }
  }
  const uploadPlayer = async (file?: File) => {
    if (!file) return
    const label = prompt('Nom du lecteur (ex. MX Player, VLC) :', file.name.replace(/\.apk$/i, ''))
    if (!label) return
    setPlayerBusy(true)
    try { await api.discover.uploadPlayer(file, label); await refreshPlayers() }
    catch (e: any) { alert(e.message || 'Envoi impossible') }
    finally { setPlayerBusy(false) }
  }
  const removePlayer = async (id: string) => {
    if (!confirm('Retirer ce lecteur de la liste ?')) return
    try { await api.discover.removePlayer(id); await refreshPlayers() } catch (e: any) { alert(e.message) }
  }

  // Extrait une app déjà installée (ex. MX Player) depuis un appareil → magasin
  const pullApp = async (ip: string) => {
    const pkg = prompt('Nom de paquet de l\'appli à copier depuis cet appareil :', 'com.mxtech.videoplayer.ad')
    if (!pkg) return
    const label = prompt('Nom à lui donner dans la liste :', 'MX Player')
    if (!label) return
    setDeploying(ip); setDeployMsg(null)
    try {
      const r = await api.discover.pullPlayer(ip, pkg.trim(), label)
      if (r.status === 'authorize') setDeployMsg({ ip, ok: false, text: r.message || '' })
      else { await refreshPlayers(); setDeployMsg({ ip, ok: true, text: `« ${label} » copié (${r.files} fichier(s)) et ajouté à la liste.` }) }
    } catch (e: any) { setDeployMsg({ ip, ok: false, text: e.message || 'Copie impossible' }) }
    finally { setDeploying(null) }
  }

  const runScan = async () => {
    setScanning(true)
    try { setScan(await api.discover.scan()) }
    catch (e: any) { alert(e.message || 'Recherche impossible') }
    finally { setScanning(false) }
  }

  const uploadApk = async (file?: File) => {
    if (!file) return
    setUploading(true)
    try { await api.discover.uploadApk(file); await refreshApk() }
    catch (e: any) { alert(e.message || 'Envoi impossible') }
    finally { setUploading(false) }
  }

  const deploy = async (ip: string) => {
    setDeploying(ip); setDeployMsg(null)
    try {
      const r = await api.discover.deploy(ip)
      setDeployMsg({ ip, ok: r.status === 'ok', text: r.message })
      if (r.status === 'ok') { setTimeout(load, 3000); setTimeout(runScan, 4000) }
    } catch (e: any) {
      setDeployMsg({ ip, ok: false, text: e.message || 'Installation impossible' })
    } finally { setDeploying(null) }
  }

  const installPlayers = async (ip: string) => {
    setDeploying(ip); setDeployMsg(null)
    try {
      const r = await api.discover.installPlayers(ip)
      setDeployMsg({ ip, ok: r.status === 'ok', text: r.message })
    } catch (e: any) {
      setDeployMsg({ ip, ok: false, text: e.message || 'Échec de l\'installation' })
    } finally { setDeploying(null) }
  }

  useEffect(() => {
    load()
    api.credentials.list().then(setCredentials).catch(() => {})
    refreshApk()
    refreshPlayers()
    const t = setInterval(load, 5000)
    return () => clearInterval(t)
  }, [])

  const remove = async (id: string, name: string) => {
    if (!confirm(`Retirer « ${name} » du Hub ?\nIl réapparaîtra s'il se reconnecte.`)) return
    await api.devices.remove(id)
    load()
  }

  // Inactif : hors ligne et pas vu depuis 30 jours (même seuil que le serveur).
  const isStale = (d: Device) => !d.ws_connected && Date.now() - d.last_seen > STALE_MS
  const staleCount = devices.filter(isStale).length
  const removeStale = async () => {
    if (!confirm(`Retirer les ${staleCount} appareil(s) inactif(s) du Hub ?\nUn appareil réapparaît s'il se reconnecte.`)) return
    await api.admin.removeStaleDevices()
    load()
  }

  const toggle = (id: string) =>
    setExpanded(prev => { const s = new Set(prev); s.has(id) ? s.delete(id) : s.add(id); return s })

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h1 className="text-2xl font-bold tracking-tight">Appareils</h1>
        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={() => setPairOpen(true)}
            className="h-11 flex items-center gap-1.5 text-sm bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded px-3 transition-colors"
            title="Affiche un code à scanner pour relier un téléphone au Hub"
          >
            <Smartphone size={14} /> Relier un téléphone
          </button>
          <button
            onClick={runScan}
            disabled={scanning}
            className="h-11 flex items-center gap-1.5 text-sm bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-zinc-200 rounded px-3 transition-colors"
            title="Cherche sur le réseau les téléviseurs et boîtiers Android dont le débogage réseau (ADB) est activé"
          >
            {scanning ? <Loader2 size={14} className="animate-spin" /> : <Radar size={14} />}
            {scanning ? 'Recherche…' : 'Chercher des appareils Android'}
          </button>
        </div>
      </div>

      {pairOpen && <PairModal onClose={() => setPairOpen(false)} />}
      <p className="text-sm text-zinc-500">
        Un appareil apparaît ici dès que l'appli du Hub y est installée et lancée. Pour en ajouter un, cherche-le sur le réseau (téléviseurs et boîtiers Android) ou relie un téléphone. Ses réglages lui sont envoyés à chaque connexion.
      </p>

      {/* Résultats du scan réseau ADB */}
      {scan && (
        <div className="bg-zinc-900 border border-zinc-800 rounded-lg p-4 space-y-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="text-xs text-zinc-500">
              Sous-réseau {scan.subnet}.0/24 · {scan.devices.length} appareil(s) Android trouvé(s) sur {scan.scanned} adresses
            </div>
            {/* État de l'APK agent (requis pour déployer) */}
            <label className="flex items-center gap-1.5 text-xs cursor-pointer text-zinc-400 hover:text-zinc-200">
              {uploading
                ? <Loader2 size={12} className="animate-spin" />
                : apkPresent
                  ? <CheckCircle2 size={12} className="text-emerald-500" />
                  : <Download size={12} className="text-amber-400" />}
              {uploading ? 'Envoi…' : apkPresent ? 'Appli du Hub prête (cliquer pour la remplacer)' : 'Envoyer l\'APK de l\'appli du Hub'}
              <input type="file" accept=".apk" className="hidden"
                onChange={e => uploadApk(e.target.files?.[0])} disabled={uploading} />
            </label>
          </div>

          {/* Magasin de lecteurs à sideloader (Fire TV sans Play Store…) */}
          <div className="bg-zinc-950/40 border border-zinc-800/70 rounded p-2.5 space-y-1.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-[11px] uppercase tracking-wider text-zinc-500">Lecteurs vidéo installés avec l'appli</span>
              <div className="flex items-center gap-2">
                <button onClick={fetchJP} disabled={playerBusy}
                  className="flex items-center gap-1 text-[11px] text-sky-400 hover:text-sky-300 disabled:opacity-50">
                  {playerBusy ? <Loader2 size={11} className="animate-spin" /> : <Download size={11} />} Récupérer Just Player
                </button>
                <label className="flex items-center gap-1 text-[11px] text-zinc-400 hover:text-zinc-200 cursor-pointer">
                  <Upload size={11} /> Envoyer un lecteur
                  <input type="file" accept=".apk" className="hidden" disabled={playerBusy} onChange={e => uploadPlayer(e.target.files?.[0])} />
                </label>
              </div>
            </div>
            {players.length === 0
              ? <div className="text-[11px] text-zinc-600">Aucun lecteur. Récupère Just Player (libre), ou envoie l'APK de MX Player, de VLC…</div>
              : <div className="flex flex-wrap gap-1.5">
                  {players.map(p => (
                    <span key={p.id} className="flex items-center gap-1.5 bg-zinc-800 rounded px-2 py-0.5 text-[11px] text-zinc-300">
                      {p.label} <span className="text-zinc-600">{(p.size/1e6).toFixed(1)}Mo</span>
                      <button onClick={() => removePlayer(p.id)} className="text-zinc-600 hover:text-red-400"><Trash2 size={10} /></button>
                    </span>
                  ))}
                </div>}
          </div>

          {scan.devices.length === 0 && (
            <div className="text-sm text-zinc-600 py-2">
              Aucun appareil trouvé. Active le « débogage réseau » (ADB) dans les options pour développeurs de tes téléviseurs et boîtiers Android.
            </div>
          )}
          {scan.devices.map(d => (
            <div key={d.ip} className="py-2 border-t border-zinc-800/60 first:border-t-0">
              <div className="flex items-center gap-3">
                <Radar size={14} className="text-zinc-500 shrink-0" />
                <div className="flex-1 min-w-0">
                  <div className="text-sm text-zinc-200">{d.ip}<span className="text-zinc-600">:{d.adb_port}</span></div>
                  {d.agent && <div className="text-[11px] text-emerald-500 flex items-center gap-1"><CheckCircle2 size={11} /> Appli du Hub installée : {d.agent.name}</div>}
                </div>
                {d.agent
                  ? <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        onClick={() => pullApp(d.ip)}
                        disabled={deploying === d.ip}
                        title="Copie une appli déjà installée sur cet appareil (MX Player par exemple) pour pouvoir l'installer sur les autres"
                        className="flex items-center gap-1.5 text-xs text-zinc-400 hover:text-zinc-200 border border-zinc-700 hover:border-zinc-500 disabled:opacity-40 rounded px-2 py-1 transition-colors"
                      >
                        <Upload size={12} /> Copier une appli
                      </button>
                      <button
                        onClick={() => installPlayers(d.ip)}
                        disabled={deploying === d.ip || players.length === 0}
                        title={players.length ? 'Installe les lecteurs vidéo de la liste sur cet appareil' : 'Aucun lecteur dans la liste'}
                        className="flex items-center gap-1.5 text-xs text-sky-400 hover:text-sky-300 border border-sky-900/50 hover:border-sky-700 disabled:opacity-40 disabled:cursor-not-allowed rounded px-2 py-1 transition-colors"
                      >
                        {deploying === d.ip ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
                        {deploying === d.ip ? 'Installation…' : 'Installer les lecteurs'}
                      </button>
                    </div>
                  : <button
                      onClick={() => deploy(d.ip)}
                      disabled={deploying === d.ip || !apkPresent}
                      title={apkPresent ? 'Installe et lance l\'appli du Hub, avec les lecteurs' : 'Envoie d\'abord l\'APK de l\'appli du Hub'}
                      className="flex items-center gap-1.5 text-xs text-amber-400 hover:text-amber-300 border border-amber-900/50 hover:border-amber-700 disabled:opacity-40 disabled:cursor-not-allowed rounded px-2 py-1 shrink-0 transition-colors"
                    >
                      {deploying === d.ip ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
                      {deploying === d.ip ? 'Installation…' : 'Installer l\'appli du Hub'}
                    </button>}
              </div>
              {deployMsg?.ip === d.ip && (
                <div className={`mt-2 text-xs rounded px-2 py-1.5 ${deployMsg.ok ? 'bg-emerald-950/40 text-emerald-300 border border-emerald-900/50' : 'bg-amber-950/30 text-amber-300 border border-amber-900/40'}`}>
                  {deployMsg.text}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {devices.length === 0 && (
        <div className="text-sm text-zinc-600 py-8 text-center">Aucun appareil enregistré.</div>
      )}

      {staleCount > 0 && (
        <div className="flex items-center justify-between gap-3 flex-wrap bg-zinc-900/60 border border-zinc-800 rounded-lg px-4 py-2.5">
          <span className="text-sm text-zinc-400">{staleCount} appareil{staleCount > 1 ? 's' : ''} inactif{staleCount > 1 ? 's' : ''} : hors ligne depuis plus de 30 jours.</span>
          <button onClick={removeStale} className="h-11 text-sm text-zinc-200 bg-zinc-800 hover:bg-zinc-700 rounded px-3 transition-colors">
            Retirer les inactifs
          </button>
        </div>
      )}

      <div className="space-y-3">
        {[...devices].sort((a, b) => Number(isStale(a)) - Number(isStale(b)) || Number(b.ws_connected) - Number(a.ws_connected)).map(d => {
          const caps = [...new Set(d.capabilities.map(c => CAP_NAMES[c.app] ?? c.app))]
          return (
          <div key={d.id} className={`bg-zinc-900 border border-zinc-800 rounded-lg p-4 ${isStale(d) ? 'opacity-50' : d.ws_connected ? '' : 'opacity-70'}`}>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-3 min-w-0">
                {d.ws_connected
                  ? <Wifi size={16} className="text-green-400 shrink-0" aria-hidden />
                  : <WifiOff size={16} className="text-zinc-600 shrink-0" aria-hidden />
                }
                <div className="min-w-0">
                  <div className="font-medium text-sm truncate">{d.name}</div>
                  <div className="text-xs text-zinc-500 mt-0.5">
                    {platformName(d.platform)}{d.ip ? ` · ${d.ip}` : ''} ·{' '}
                    {d.ws_connected
                      ? <span className="text-green-400">Connecté</span>
                      : <span title={new Date(d.last_seen).toLocaleString('fr-CH')}>Hors ligne, vu {ago(d.last_seen)}</span>}
                    {isStale(d) && <span className="ml-2 text-[10px] uppercase tracking-wide text-zinc-400 border border-zinc-700 rounded px-1.5 py-0.5">Inactif</span>}
                  </div>
                  {caps.length > 0 && <div className="text-xs text-zinc-600 mt-0.5">Sait lancer : {caps.join(', ')}</div>}
                </div>
              </div>
              <div className="flex items-center gap-1 ml-auto">
                {canRemote(d) && (
                  <button
                    onClick={() => launchRemote(d.ip)}
                    className="h-11 flex items-center gap-1.5 text-xs text-amber-400 hover:text-amber-300 border border-amber-900/50 hover:border-amber-700 rounded px-3 transition-colors mr-1"
                    title={`Voir et piloter l'écran de ${d.name} depuis ce PC (scrcpy)`}
                  >
                    <MonitorPlay size={14} /> Voir l'écran
                  </button>
                )}
                <button
                  onClick={() => toggle(d.id)}
                  className="h-11 px-2 flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-200 transition-colors"
                  aria-label={`${expanded.has(d.id) ? 'Replier les réglages de' : 'Régler'} ${d.name}`}
                  aria-expanded={expanded.has(d.id)}
                >
                  Réglages {expanded.has(d.id) ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                </button>
                <button
                  onClick={() => remove(d.id, d.name)}
                  className="w-11 h-11 flex items-center justify-center text-zinc-600 hover:text-red-400 transition-colors"
                  title="Retirer cet appareil"
                  aria-label={`Retirer ${d.name}`}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </div>

            {expanded.has(d.id) && (
              <ConfigPanel deviceId={d.id} credentials={credentials} />
            )}
          </div>
          )
        })}
      </div>
    </div>
  )
}
