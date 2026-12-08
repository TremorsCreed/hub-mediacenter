import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, User, Device, SpotifyStatus, TraktStatus, JellyfinAccount, ProfileFootprint, AdminModule } from '../api'
import { useUser, initials } from '../UserContext'
import { ShieldCheck, Plus, Trash2, Pencil, X, Loader2, Nfc, Music2, Clapperboard, Gamepad2, FileUp, KeyRound, Library, AlertTriangle, Headphones, Puzzle } from 'lucide-react'
import TraktLinkModal from '../components/TraktLinkModal'
import RommLinkModal from '../components/RommLinkModal'
import ModuleKeyModal from '../components/ModuleKeyModal'
import NetflixImportModal from '../components/NetflixImportModal'

// Lecteurs IPTV proposés comme défaut de profil ('' = suit le réglage de l'appareil)
const PLAYERS = [
  { value: '', label: 'Suit le réglage de l\'appareil' },
  { value: 'auto', label: 'Auto (direct : MX Player, films et séries : Just Player)' },
  { value: 'justplayer', label: 'Just Player' },
  { value: 'mxplayer', label: 'MX Player' },
  { value: 'vlc', label: 'VLC' },
  { value: 'tivimate', label: 'TiviMate' },
]

const COLORS = ['#f59e0b', '#ef4444', '#ec4899', '#8b5cf6', '#3b82f6', '#06b6d4', '#10b981', '#84cc16', '#f97316', '#64748b']

const LANGS = ['FR', 'EN', 'DE', 'ES', 'IT', 'MULTI']

const digits = (v: string) => v.replace(/\D/g, '').slice(0, 8)
const FIELD = 'mt-1 w-full bg-zinc-950 border border-zinc-700 rounded px-3 h-11 text-sm focus:outline-none focus:border-amber-500/60'
// Pastille de compte lié : 44 px de haut au doigt, plus compacte à la souris.
const CHIP = 'inline-flex items-center gap-1.5 h-11 sm:h-8 px-2.5 rounded-full border text-xs transition-colors max-w-full'
const CHIP_ADD = 'border-dashed border-zinc-700 text-zinc-500 hover:text-zinc-200 hover:border-zinc-500'

interface FormState {
  id?: number
  name: string
  avatar_color: string
  is_admin: boolean
  pin: string
  pin2: string
  hasPin: boolean
  nfc_token: string
  hasNfc: boolean
  clearNfc: boolean
  preferred_lang: string
  default_device_id: string
  default_player: string
}

const emptyForm: FormState = { name: '', avatar_color: COLORS[0], is_admin: false, pin: '', pin2: '', hasPin: false, nfc_token: '', hasNfc: false, clearNfc: false, preferred_lang: 'FR', default_device_id: '', default_player: '' }

export default function Profiles() {
  const { refresh: refreshContext } = useUser()
  const [users, setUsers] = useState<User[]>([])
  const [form, setForm] = useState<FormState | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [spotify, setSpotify] = useState<SpotifyStatus | null>(null)
  const [trakt, setTrakt] = useState<TraktStatus | null>(null)
  const [traktLink, setTraktLink] = useState<{ userId: number; name: string } | null>(null)
  const [netflixFor, setNetflixFor] = useState<{ userId: number; name: string; trakt: boolean } | null>(null)
  const [rommLink, setRommLink] = useState<{ userId: number; name: string } | null>(null)
  // Modules actifs qui demandent un réglage par profil (ex. la clé d'API Audiobookshelf).
  const [profileModules, setProfileModules] = useState<AdminModule[]>([])
  const [moduleLink, setModuleLink] = useState<{ module: AdminModule; userId: number; name: string } | null>(null)
  const loadModules = () => api.modules.admin().then(l => setProfileModules(l.filter(m => m.enabled && m.profile_fields.length > 0))).catch(() => {})
  const unlinkModule = async (m: AdminModule, userId: number, name: string) => {
    if (!confirm(`Délier ${name} de ${m.label} ?
Sa clé sera oubliée, il faudra la ressaisir pour le relier.`)) return
    await api.modules.resetProfile(m.id, userId).catch(() => {})
    loadModules()
  }
  const [linking, setLinking] = useState<number | null>(null)
  const [devices, setDevices] = useState<Device[]>([])
  const [jfAccounts, setJfAccounts] = useState<JellyfinAccount[]>([])
  const [pinFor, setPinFor] = useState<User | null>(null)
  const [pin1, setPin1] = useState('')
  const [pin2, setPin2] = useState('')
  const [pinErr, setPinErr] = useState<string | null>(null)
  const [removing, setRemoving] = useState<{ user: User; items: ProfileFootprint[] | null; typed: string; error: string | null } | null>(null)

  const loadJf = () => api.plex.jellyfinAccounts().then(setJfAccounts).catch(() => setJfAccounts([]))
  const load = () => { loadJf(); return api.users.list().then(setUsers).catch(() => {}) }
  const jfFor = (userId: number) => jfAccounts.find(a => a.user_id === userId) ?? null
  const loadSpotify = () => api.spotify.status().then(setSpotify).catch(() => setSpotify(null))
  const loadTrakt = () => api.trakt.auth.status().then(setTrakt).catch(() => setTrakt(null))
  useEffect(() => { load(); loadSpotify(); loadTrakt(); loadModules(); api.devices.list().then(setDevices).catch(() => {}) }, [])

  const unlinkRomm = async (userId: number, name: string) => {
    if (!confirm(`Dissocier le compte RomM de « ${name} » ?`)) return
    try { await api.games.unlink(userId); load() }
    catch (e: any) { alert(e.message || 'Échec') }
  }

  const traktFor = (userId: number) => trakt?.accounts.find(a => a.user_id === userId) ?? null
  const unlinkTrakt = async (userId: number, name: string) => {
    if (!confirm(`Délier le compte Trakt de « ${name} » ?`)) return
    try { await api.trakt.auth.unlink(userId); loadTrakt() }
    catch (e: any) { alert(e.message || 'Échec') }
  }

  // Lie un compte Spotify à un profil via une popup OAuth (le callback poste un
  // message à la fenêtre parente quand c'est terminé). cf. routes/spotify.ts.
  const linkSpotify = async (userId: number) => {
    try {
      setLinking(userId)
      const { url } = await api.spotify.loginUrl(userId)
      const popup = window.open(url, 'spotify-link', 'width=480,height=720')
      const onMsg = (ev: MessageEvent) => {
        if (ev.data?.type === 'spotify-linked') {
          window.removeEventListener('message', onMsg)
          setLinking(null)
          loadSpotify()
          try { popup?.close() } catch {}
        }
      }
      window.addEventListener('message', onMsg)
      // Sécurité : si la popup est fermée manuellement, on arrête le spinner
      const timer = setInterval(() => {
        if (popup?.closed) { clearInterval(timer); window.removeEventListener('message', onMsg); setLinking(null); loadSpotify() }
      }, 800)
    } catch (e: any) {
      setLinking(null)
      alert(e.message || 'Impossible de démarrer la liaison Spotify')
    }
  }

  const unlinkSpotify = async (userId: number, name: string) => {
    if (!confirm(`Délier le compte Spotify de « ${name} » ?`)) return
    try { await api.spotify.unlink(userId); loadSpotify() }
    catch (e: any) { alert(e.message || 'Échec') }
  }

  const spotifyFor = (userId: number) => spotify?.accounts.find(a => a.user_id === userId) ?? null

  const openCreate = () => { setError(null); setForm({ ...emptyForm }) }
  const openEdit = (u: User) => {
    setError(null)
    setForm({ id: u.id, name: u.name, avatar_color: u.avatar_color, is_admin: u.is_admin, pin: '', pin2: '', hasPin: u.has_pin, nfc_token: '', hasNfc: u.has_nfc, clearNfc: false, preferred_lang: u.preferred_lang ?? 'FR', default_device_id: u.default_device_id ?? '', default_player: u.default_player ?? '' })
  }

  const save = async () => {
    if (!form || saving) return
    if (!form.name.trim()) { setError('Le nom est requis'); return }
    // PIN demandé seulement quand le profil devient administrateur sans en avoir un.
    if (form.is_admin && !form.hasPin) {
      if (form.pin.length < 4) { setError('Un administrateur a besoin d\'un PIN de 4 à 8 chiffres'); return }
      if (form.pin !== form.pin2) { setError('Les deux PIN ne sont pas identiques'); return }
    }
    setSaving(true)
    setError(null)
    try {
      // nfc_token : clearNfc → null (retire) · valeur saisie → associe · sinon inchangé
      const nfcPatch = form.clearNfc ? { nfc_token: null } : (form.nfc_token.trim() ? { nfc_token: form.nfc_token.trim() } : {})
      if (form.id) {
        await api.users.update(form.id, {
          name: form.name.trim(),
          avatar_color: form.avatar_color,
          is_admin: form.is_admin,
          preferred_lang: form.preferred_lang,
          default_device_id: form.default_device_id || null,
          default_player: form.default_player || null,
          ...(form.is_admin && !form.hasPin && form.pin ? { pin: form.pin } : {}),
          ...nfcPatch,
        })
      } else {
        const created = await api.users.create({
          name: form.name.trim(),
          avatar_color: form.avatar_color,
          is_admin: form.is_admin,
          preferred_lang: form.preferred_lang,
          ...(form.is_admin && form.pin ? { pin: form.pin } : {}),
          ...(form.nfc_token.trim() ? { nfc_token: form.nfc_token.trim() } : {}),
        })
        // Les défauts (device/lecteur) se posent via update — second appel si renseignés
        if (form.default_device_id || form.default_player) {
          await api.users.update(created.id, {
            default_device_id: form.default_device_id || null,
            default_player: form.default_player || null,
          })
        }
      }
      setForm(null)
      await load()
      await refreshContext()
    } catch (e: any) {
      setError(e.message || 'Échec de l\'enregistrement')
    } finally {
      setSaving(false)
    }
  }

  const savePin = async () => {
    if (!pinFor || saving) return
    if (pin1.length < 4) { setPinErr('Le PIN doit faire de 4 à 8 chiffres'); return }
    if (pin1 !== pin2) { setPinErr('Les deux PIN ne sont pas identiques'); return }
    setSaving(true); setPinErr(null)
    try {
      await api.users.update(pinFor.id, { pin: pin1 })
      setPinFor(null)
      await load()
    } catch (e: any) {
      setPinErr(e.message || 'Changement impossible')
    } finally { setSaving(false) }
  }

  // Suppression : on montre d'abord ce que le profil possède, puis on fait retaper son nom.
  const askRemove = (u: User) => {
    setRemoving({ user: u, items: null, typed: '', error: null })
    api.users.footprint(u.id)
      .then(items => setRemoving(r => r && r.user.id === u.id ? { ...r, items } : r))
      .catch(() => setRemoving(r => r && r.user.id === u.id ? { ...r, items: [] } : r))
  }
  const confirmRemove = async () => {
    if (!removing || saving) return
    setSaving(true)
    try {
      await api.users.remove(removing.user.id)
      setRemoving(null)
      await load()
      loadTrakt(); loadSpotify()
      await refreshContext()
    } catch (e: any) {
      setRemoving(r => r && { ...r, error: e.message || 'Suppression impossible' })
    } finally { setSaving(false) }
  }

  return (
    <div className="space-y-5 max-w-2xl">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold tracking-tight">Profils</h1>
        <button
          onClick={openCreate}
          className="h-11 flex items-center gap-1.5 bg-amber-500 text-black text-sm font-medium rounded px-3 hover:bg-amber-400 transition-colors"
        >
          <Plus size={15} /> Nouveau profil
        </button>
      </div>

      <div className="space-y-2">
        {users.map(u => {
          const jf = jfFor(u.id)
          const tk = traktFor(u.id)
          const sp = spotifyFor(u.id)
          return (
          <div key={u.id} className="bg-zinc-900 border border-zinc-800 rounded-lg px-4 py-3 space-y-2">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-lg flex items-center justify-center text-sm font-semibold text-black/80 shrink-0" style={{ backgroundColor: u.avatar_color }}>
                {initials(u.name)}
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium flex items-center gap-1.5">
                  <span className="truncate">{u.name}</span>
                  {u.is_admin && <ShieldCheck size={13} className="text-amber-400 shrink-0" aria-hidden />}
                </div>
                <div className="text-xs text-zinc-500">
                  {u.is_admin ? 'Administrateur' : 'Membre'}{u.has_nfc ? ' · carte NFC' : ''}
                  {u.is_admin && !u.has_pin ? ' · sans PIN' : ''}
                </div>
              </div>
              {u.is_admin && (
                <button onClick={() => { setPinFor(u); setPin1(''); setPin2(''); setPinErr(null) }} className="h-11 px-2.5 flex items-center gap-1.5 text-xs text-zinc-400 hover:text-amber-400 shrink-0 transition-colors" aria-label={`Changer le PIN de ${u.name}`}>
                  <KeyRound size={14} /> PIN
                </button>
              )}
              <button onClick={() => openEdit(u)} className="text-zinc-500 hover:text-zinc-200 w-11 h-11 flex items-center justify-center shrink-0 transition-colors" title="Modifier" aria-label={`Modifier ${u.name}`}>
                <Pencil size={15} />
              </button>
              <button onClick={() => askRemove(u)} className="text-zinc-500 hover:text-red-400 w-11 h-11 flex items-center justify-center shrink-0 transition-colors" title="Supprimer le profil" aria-label={`Supprimer le profil ${u.name}`}>
                <Trash2 size={15} />
              </button>
            </div>

            {/* Comptes liés au profil : chaque pastille dit ce qu'elle est et ce qu'elle fait. */}
            <div className="flex flex-wrap gap-1.5">
              {jf && (
                jf.matched
                  ? <span className={`${CHIP} border-zinc-800 text-zinc-300`} title="Compte Jellyfin du même nom : sa bibliothèque, ses « vus » et ses restrictions"><Library size={13} className="text-sky-400" /> Jellyfin : {jf.name}</span>
                  : <span className={`${CHIP} border-amber-500/40 text-amber-300`} title="Aucun compte Jellyfin ne porte ce nom : le profil utilise le compte administrateur, sans restriction"><AlertTriangle size={13} /> Jellyfin : aucun compte à ce nom{jf.name ? `, utilise ${jf.name}` : ''}</span>
              )}
              {trakt && (tk ? (
                <button onClick={() => unlinkTrakt(u.id, u.name)} className={`${CHIP} border-zinc-800 text-zinc-300 hover:border-red-500/50`} title="Cliquer pour délier" aria-label={`Délier Trakt de ${u.name}`}>
                  <Clapperboard size={13} className="text-red-400" /> Trakt : {tk.name ?? tk.username} <X size={12} className="text-zinc-500" />
                </button>
              ) : (
                <button onClick={() => setTraktLink({ userId: u.id, name: u.name })} className={`${CHIP} ${CHIP_ADD}`} aria-label={`Lier Trakt à ${u.name}`}>
                  <Clapperboard size={13} /> Lier Trakt
                </button>
              ))}
              {u.romm_username ? (
                <button onClick={() => unlinkRomm(u.id, u.name)} className={`${CHIP} border-zinc-800 text-zinc-300 hover:border-red-500/50`} title="Cliquer pour dissocier" aria-label={`Dissocier le compte RomM de ${u.name}`}>
                  <Gamepad2 size={13} className="text-violet-400" /> RomM : {u.romm_username} <X size={12} className="text-zinc-500" />
                </button>
              ) : (
                <button onClick={() => setRommLink({ userId: u.id, name: u.name })} className={`${CHIP} ${CHIP_ADD}`} aria-label={`Associer un compte RomM à ${u.name}`}>
                  <Gamepad2 size={13} /> Lier RomM
                </button>
              )}
              {spotify?.app_configured && (sp ? (
                <button onClick={() => unlinkSpotify(u.id, u.name)} className={`${CHIP} border-zinc-800 text-zinc-300 hover:border-red-500/50`} title="Cliquer pour délier" aria-label={`Délier Spotify de ${u.name}`}>
                  <Music2 size={13} className="text-green-400" /> Spotify : {sp.display_name ?? sp.spotify_user_id}{sp.product && sp.product !== 'premium' ? ` (${sp.product})` : ''} <X size={12} className="text-zinc-500" />
                </button>
              ) : (
                <button onClick={() => linkSpotify(u.id)} disabled={linking === u.id} className={`${CHIP} ${CHIP_ADD} disabled:opacity-50`} aria-label={`Lier Spotify à ${u.name}`}>
                  {linking === u.id ? <Loader2 size={13} className="animate-spin" /> : <Music2 size={13} />} Lier Spotify
                </button>
              ))}
              {profileModules.map(m => {
                const link = m.profiles.find(p => p.user_id === u.id)
                const Icon = m.icon === 'headphones' ? Headphones : Puzzle
                return link?.configured ? (
                  <button key={m.id} onClick={() => unlinkModule(m, u.id, u.name)} className={`${CHIP} border-zinc-800 text-zinc-300 hover:border-red-500/50`} title="Cliquer pour délier" aria-label={`Délier ${u.name} de ${m.label}`}>
                    <Icon size={13} className="text-amber-400" /> <span className="truncate">{m.label}{link.account ? ` : ${link.account}` : ''}</span> <X size={12} className="text-zinc-500" />
                  </button>
                ) : (
                  <button key={m.id} onClick={() => setModuleLink({ module: m, userId: u.id, name: u.name })} className={`${CHIP} ${CHIP_ADD}`} aria-label={`Relier ${u.name} à ${m.label}`}>
                    <Icon size={13} /> {m.label}
                  </button>
                )
              })}
              <button onClick={() => setNetflixFor({ userId: u.id, name: u.name, trakt: !!tk })} className={`${CHIP} ${CHIP_ADD}`} aria-label={`Importer l'historique Netflix de ${u.name}`}>
                <FileUp size={13} /> Importer Netflix
              </button>
            </div>
          </div>
          )
        })}
      </div>

      {/* Spotify : configuration de l'app + compte « Maison » (enceintes partagées) */}
      <div className="space-y-2 pt-2">
        <h2 className="text-sm font-semibold text-zinc-400 flex items-center gap-1.5">
          <Music2 size={14} className="text-green-400" /> Spotify
        </h2>
        {!spotify?.app_configured ? (
          <div className="bg-zinc-900 border border-zinc-800 rounded-lg px-4 py-3 text-xs text-zinc-400">
            Spotify n'est pas encore configuré. <Link to="/admin/credentials" className="text-amber-400 hover:underline">Configurer Spotify dans Identifiants</Link>, puis chaque membre pourra lier son compte ici.
          </div>
        ) : (
          <>
            <div className="flex items-center gap-3 bg-zinc-900 border border-zinc-800 rounded-lg px-4 py-3">
              <div className="w-10 h-10 rounded-lg flex items-center justify-center bg-green-500/15 text-green-400 shrink-0">
                <Music2 size={18} />
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium">Compte « Maison »</div>
                <div className="text-xs text-zinc-500">
                  Enceintes partagées (Echo). {(() => { const a = spotifyFor(spotify.maison_user_id); return a ? `Lié : ${a.display_name ?? a.spotify_user_id}` : 'Non lié : utilise un compte dédié pour ne pas polluer le tien.' })()}
                </div>
              </div>
              {spotifyFor(spotify.maison_user_id) ? (
                <button onClick={() => unlinkSpotify(spotify.maison_user_id, 'Maison')} className="text-green-500 hover:text-red-400 w-11 h-11 flex items-center justify-center" title="Délier" aria-label="Délier le compte Maison">
                  <Music2 size={15} />
                </button>
              ) : (
                <button onClick={() => linkSpotify(spotify.maison_user_id)} disabled={linking === spotify.maison_user_id} className="text-zinc-500 hover:text-green-400 w-11 h-11 flex items-center justify-center disabled:opacity-50" title="Lier le compte Maison" aria-label="Lier le compte Maison">
                  {linking === spotify.maison_user_id ? <Loader2 size={15} className="animate-spin" /> : <Music2 size={15} />}
                </button>
              )}
            </div>
            {spotify.redirect_uri && (
              <p className="text-[10px] text-zinc-600">
                Adresse de retour à déclarer dans le tableau de bord Spotify : <span className="text-zinc-400">{spotify.redirect_uri}</span>
              </p>
            )}
          </>
        )}
      </div>

      {moduleLink && (
        <ModuleKeyModal
          module={moduleLink.module}
          userId={moduleLink.userId}
          name={moduleLink.name}
          onClose={() => setModuleLink(null)}
          onLinked={() => { setModuleLink(null); loadModules() }}
        />
      )}

      {rommLink && (
        <RommLinkModal
          userId={rommLink.userId}
          name={rommLink.name}
          onClose={() => setRommLink(null)}
          onLinked={() => { setRommLink(null); load() }}
        />
      )}

      {netflixFor && (
        <NetflixImportModal userId={netflixFor.userId} name={netflixFor.name} traktLinked={netflixFor.trakt} onClose={() => setNetflixFor(null)} />
      )}

      {traktLink && (
        <TraktLinkModal
          userId={traktLink.userId}
          name={traktLink.name}
          onClose={() => setTraktLink(null)}
          onLinked={() => { setTraktLink(null); loadTrakt() }}
        />
      )}

      {/* Changement de PIN d'un administrateur */}
      {pinFor && (
        <div className="fixed inset-0 z-[100] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setPinFor(null)}>
          <div role="dialog" aria-modal="true" aria-labelledby="pin-title" className="bg-zinc-900 border border-zinc-700 rounded-xl w-full max-w-sm p-5 space-y-4" onClick={e => e.stopPropagation()}>
            <h2 id="pin-title" className="text-base font-semibold">PIN de {pinFor.name}</h2>
            <p className="text-xs text-zinc-500">De 4 à 8 chiffres ; préfère 6 chiffres ou plus. Ce PIN ouvre l'admin et les catégories verrouillées.</p>
            <label className="block">
              <span className="text-xs text-zinc-400">Nouveau PIN</span>
              <input autoFocus type="password" inputMode="numeric" autoComplete="new-password" maxLength={8} value={pin1} onChange={e => setPin1(digits(e.target.value))} className={`${FIELD} tracking-widest`} />
            </label>
            <label className="block">
              <span className="text-xs text-zinc-400">Le même, une seconde fois</span>
              <input type="password" inputMode="numeric" autoComplete="new-password" maxLength={8} value={pin2} onChange={e => setPin2(digits(e.target.value))} onKeyDown={e => { if (e.key === 'Enter') savePin() }} className={`${FIELD} tracking-widest`} />
            </label>
            {pinErr && <p role="alert" className="text-xs text-red-400">{pinErr}</p>}
            <div className="flex justify-end gap-2">
              <button onClick={() => setPinFor(null)} className="h-11 text-sm text-zinc-400 hover:text-zinc-200 px-3">Annuler</button>
              <button onClick={savePin} disabled={saving || pin1.length < 4 || pin1 !== pin2} className="h-11 flex items-center gap-2 bg-amber-500 text-black text-sm font-medium rounded px-4 hover:bg-amber-400 disabled:opacity-50">
                {saving ? <Loader2 size={15} className="animate-spin" /> : 'Changer le PIN'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Suppression d'un profil : inventaire de ce qui part, puis nom à retaper */}
      {removing && (
        <div className="fixed inset-0 z-[100] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setRemoving(null)}>
          <div role="dialog" aria-modal="true" aria-labelledby="del-title" className="bg-zinc-900 border border-zinc-700 rounded-xl w-full max-w-sm p-5 space-y-4" onClick={e => e.stopPropagation()}>
            <h2 id="del-title" className="text-base font-semibold">Supprimer le profil {removing.user.name} ?</h2>
            <div className="text-xs text-zinc-400 space-y-2">
              <p>C'est définitif. Le compte Jellyfin, lui, n'est pas touché.</p>
              {removing.items === null ? (
                <p className="flex items-center gap-1.5 text-zinc-500"><Loader2 size={12} className="animate-spin" /> Inventaire en cours…</p>
              ) : removing.items.length === 0 ? (
                <p>Ce profil ne possède rien : ni favoris, ni playlists, ni historique, ni compte lié.</p>
              ) : (
                <>
                  <p>Ce qui lui est rattaché :</p>
                  <ul className="list-disc pl-5 space-y-0.5 text-zinc-300">
                    {removing.items.map(i => (
                      <li key={i.label}>{i.n.toLocaleString('fr-CH')} {i.label}{i.mode === 'detach' ? ' : gardées, mais détachées du profil' : ' : supprimé avec le profil'}</li>
                    ))}
                  </ul>
                </>
              )}
            </div>
            <label className="block">
              <span className="text-xs text-zinc-400">Pour confirmer, tape le nom du profil</span>
              <input autoFocus value={removing.typed} onChange={e => setRemoving({ ...removing, typed: e.target.value })} className={FIELD} placeholder={removing.user.name} autoComplete="off" />
            </label>
            {removing.error && <p role="alert" className="text-xs text-red-400">{removing.error}</p>}
            <div className="flex justify-end gap-2">
              <button onClick={() => setRemoving(null)} className="h-11 text-sm text-zinc-400 hover:text-zinc-200 px-3">Annuler</button>
              <button onClick={confirmRemove} disabled={saving || removing.items === null || removing.typed.trim().toLowerCase() !== removing.user.name.trim().toLowerCase()} className="h-11 flex items-center gap-2 bg-red-500 text-white text-sm font-medium rounded px-4 hover:bg-red-400 disabled:opacity-40">
                {saving ? <Loader2 size={15} className="animate-spin" /> : <><Trash2 size={14} /> Supprimer</>}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Formulaire création / édition */}
      {form && (
        <div className="fixed inset-0 z-[100] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setForm(null)}>
          <div className="bg-zinc-900 border border-zinc-700 rounded-xl w-full max-w-md p-5 relative max-h-[calc(100dvh-2rem)] overflow-y-auto" onClick={e => e.stopPropagation()}>
            <button onClick={() => setForm(null)} aria-label="Fermer" className="absolute top-1 right-1 w-11 h-11 flex items-center justify-center text-zinc-500 hover:text-white"><X size={18} /></button>
            <h2 className="text-base font-semibold mb-4">{form.id ? 'Modifier le profil' : 'Nouveau profil'}</h2>

            <div className="space-y-4">
              <div>
                <label className="text-xs text-zinc-500 uppercase tracking-widest">Nom</label>
                <input
                  autoFocus
                  value={form.name}
                  onChange={e => setForm({ ...form, name: e.target.value })}
                  className="mt-1 w-full bg-zinc-950 border border-zinc-700 rounded px-3 py-2 text-sm focus:outline-none focus:border-amber-500/60"
                  placeholder="Prénom"
                />
              </div>

              <div>
                <label className="text-xs text-zinc-500 uppercase tracking-widest">Couleur</label>
                <div className="flex flex-wrap gap-2 mt-2">
                  {COLORS.map(c => (
                    <button
                      key={c}
                      onClick={() => setForm({ ...form, avatar_color: c })}
                      aria-label={`Couleur ${c}`}
                      aria-pressed={form.avatar_color === c}
                      className={`w-11 h-11 rounded-lg transition-transform ${form.avatar_color === c ? 'ring-2 ring-white scale-105' : ''}`}
                      style={{ backgroundColor: c }}
                    />
                  ))}
                </div>
              </div>

              <div>
                <label className="text-xs text-zinc-500 uppercase tracking-widest">Langue préférée</label>
                <select
                  value={form.preferred_lang}
                  onChange={e => setForm({ ...form, preferred_lang: e.target.value })}
                  className="mt-1 w-full bg-zinc-950 border border-zinc-700 rounded px-3 py-2 text-sm focus:outline-none focus:border-amber-500/60"
                >
                  {LANGS.map(l => <option key={l} value={l}>{l}</option>)}
                </select>
              </div>

              <div>
                <label className="text-xs text-zinc-500 uppercase tracking-widest">Appareil par défaut</label>
                <select
                  value={form.default_device_id}
                  onChange={e => setForm({ ...form, default_device_id: e.target.value })}
                  className="mt-1 w-full bg-zinc-950 border border-zinc-700 rounded px-3 py-2 text-sm focus:outline-none focus:border-amber-500/60"
                >
                  <option value="">Aucun (garde le dernier appareil utilisé)</option>
                  {devices.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
                </select>
                <p className="mt-1 text-[11px] text-zinc-600">Quand ce profil est choisi, la lecture se lance sur cet appareil.</p>
              </div>

              <div>
                <label className="text-xs text-zinc-500 uppercase tracking-widest">Lecteur IPTV du profil</label>
                <select
                  value={form.default_player}
                  onChange={e => setForm({ ...form, default_player: e.target.value })}
                  className="mt-1 w-full bg-zinc-950 border border-zinc-700 rounded px-3 py-2 text-sm focus:outline-none focus:border-amber-500/60"
                >
                  {PLAYERS.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
                </select>
              </div>

              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" className="accent-amber-500" checked={form.is_admin} onChange={e => setForm({ ...form, is_admin: e.target.checked })} />
                <span className="text-sm text-zinc-200">Administrateur</span>
              </label>

              {form.is_admin && !form.hasPin && (
                <div className="grid grid-cols-2 gap-3">
                  <label className="block">
                    <span className="text-xs text-zinc-500 uppercase tracking-widest">PIN (4 à 8 chiffres)</span>
                    <input type="password" inputMode="numeric" autoComplete="new-password" maxLength={8} value={form.pin} onChange={e => setForm({ ...form, pin: digits(e.target.value) })} className={`${FIELD} tracking-widest`} />
                  </label>
                  <label className="block">
                    <span className="text-xs text-zinc-500 uppercase tracking-widest">Encore une fois</span>
                    <input type="password" inputMode="numeric" autoComplete="new-password" maxLength={8} value={form.pin2} onChange={e => setForm({ ...form, pin2: digits(e.target.value) })} className={`${FIELD} tracking-widest`} />
                  </label>
                </div>
              )}
              {form.is_admin && form.hasPin && (
                <p className="text-[11px] text-zinc-600">Le PIN se change avec le bouton « PIN » sur la ligne du profil.</p>
              )}

              {/* Carte NFC (Zaparoo) — association manuelle pour l'instant ; le scan
                  pour enregistrer arrivera avec l'intégration Zaparoo. */}
              <div>
                <label className="text-xs text-zinc-500 uppercase tracking-widest flex items-center gap-1.5">
                  <Nfc size={12} /> Carte NFC (Zaparoo)
                </label>
                {form.id && form.hasNfc && !form.clearNfc ? (
                  <div className="mt-1 flex items-center gap-2 text-sm text-zinc-300">
                    <span className="flex items-center gap-1.5 text-cyan-400"><Nfc size={14} /> Carte associée</span>
                    <button
                      type="button"
                      onClick={() => setForm({ ...form, clearNfc: true, nfc_token: '' })}
                      className="text-xs text-zinc-500 hover:text-red-400"
                    >
                      Retirer
                    </button>
                  </div>
                ) : form.clearNfc ? (
                  <div className="mt-1 flex items-center gap-2 text-sm text-zinc-500">
                    La carte sera retirée.
                    <button type="button" onClick={() => setForm({ ...form, clearNfc: false })} className="text-xs text-amber-400 hover:text-amber-300">Annuler</button>
                  </div>
                ) : (
                  <input
                    value={form.nfc_token}
                    onChange={e => setForm({ ...form, nfc_token: e.target.value })}
                    className="mt-1 w-full bg-zinc-950 border border-zinc-700 rounded px-3 py-2 text-sm focus:outline-none focus:border-amber-500/60"
                    placeholder="Code de la carte (facultatif)"
                  />
                )}
                <p className="text-[10px] text-zinc-600 mt-1">L'enregistrement par simple passage de la carte arrivera avec Zaparoo.</p>
              </div>

              {error && <div className="text-xs text-red-400">{error}</div>}

              <div className="flex justify-end gap-2 pt-1">
                <button onClick={() => setForm(null)} className="text-sm text-zinc-400 hover:text-zinc-200 px-3 py-2">Annuler</button>
                <button onClick={save} disabled={saving} className="flex items-center gap-2 bg-amber-500 text-black text-sm font-medium rounded px-4 py-2 hover:bg-amber-400 disabled:opacity-50">
                  {saving ? <Loader2 size={15} className="animate-spin" /> : 'Enregistrer'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
