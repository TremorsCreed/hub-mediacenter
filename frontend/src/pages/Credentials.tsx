import { useEffect, useState } from 'react'
import { api, Credential, TmdbKeyStatus, TmdbKeyTest } from '../api'
import PlexAccountCard from '../components/PlexAccountCard'
import JellyfinCard from '../components/JellyfinCard'
import { Plus, Trash2, Save, X, KeyRound, Music2, Link2, Clapperboard, ExternalLink, Film, CheckCircle2, AlertCircle, Loader2 } from 'lucide-react'

type CredType = Credential['type']

const EMPTY_XTREAM = { server: '', user: '', pass: '', ext: 'ts' }
const EMPTY_SPOTIFY = { client_id: '', client_secret: '', redirect_uri: '' }
const EMPTY_TRAKT = { client_id: '', client_secret: '' }
const EMPTY_TMDB = { api_key: '' }

const TYPE_LABEL: Record<CredType, string> = { xtream: 'profil Xtream', spotify_app: 'app Spotify', trakt_app: 'app Trakt', tmdb: 'clé TMDB' }

function TypeIcon({ type, size }: { type: CredType; size: number }) {
  if (type === 'spotify_app') return <Music2 size={size} className="text-green-400" />
  if (type === 'trakt_app') return <Clapperboard size={size} className="text-red-400" />
  if (type === 'tmdb') return <Film size={size} className="text-sky-400" />
  return <KeyRound size={size} className="text-amber-400" />
}

const tmdbKeyLabel = (d: { key_kind?: string | null; key_hint?: string }) =>
  `${d.key_kind === 'v4' ? 'jeton v4' : 'clé v3'} se terminant par ${d.key_hint}`

export default function Credentials() {
  const [items, setItems] = useState<Credential[]>([])
  const [editing, setEditing] = useState<{ id?: number; name: string; type: CredType; data: any } | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState<string | null>(null)
  const [m3uUrl, setM3uUrl] = useState('')
  const [urlErr, setUrlErr] = useState<string | null>(null)
  // TMDB : la clé enregistrée ne revient jamais du backend, seulement son état.
  const [tmdbStatus, setTmdbStatus] = useState<TmdbKeyStatus | null>(null)
  const [tmdbTest, setTmdbTest] = useState<TmdbKeyTest | null>(null)
  const [tmdbTesting, setTmdbTesting] = useState(false)

  // Pré-remplit le formulaire Xtream depuis une URL get.php / M3U
  // (ex. http://host:port/get.php?username=X&password=Y&output=ts)
  const fillFromUrl = () => {
    setUrlErr(null)
    try {
      const u = new URL(m3uUrl.trim())
      const user = u.searchParams.get('username') ?? ''
      const pass = u.searchParams.get('password') ?? ''
      if (!user || !pass) { setUrlErr('username / password introuvables dans l\'URL'); return }
      const ext = u.searchParams.get('output') ?? 'ts'
      setEditing(s => s && { ...s, name: s.name || u.hostname, data: { server: u.origin, user, pass, ext } })
      setM3uUrl('')
    } catch {
      setUrlErr('URL invalide')
    }
  }

  const load = async () => {
    setItems(await api.credentials.list())
    api.credentials.tmdbStatus().then(setTmdbStatus).catch(() => {})
  }
  useEffect(() => { load() }, [])

  const startNew = () => setEditing({ name: '', type: 'xtream', data: { ...EMPTY_XTREAM } })
  const startNewSpotify = () => setEditing({ name: 'Spotify app', type: 'spotify_app', data: { ...EMPTY_SPOTIFY } })
  // Une seule app Trakt pour le Hub : on rouvre l'existante plutôt que d'en créer une 2e.
  const startNewTrakt = () => {
    const existing = items.find(c => c.type === 'trakt_app')
    if (existing) startEdit(existing)
    else setEditing({ name: 'Trakt app', type: 'trakt_app', data: { ...EMPTY_TRAKT } })
  }

  // Une seule clé TMDB pour le Hub, comme l'app Trakt.
  const startNewTmdb = () => {
    const existing = items.find(c => c.type === 'tmdb')
    if (existing) startEdit(existing)
    else { setTmdbTest(null); setEditing({ name: 'TMDB', type: 'tmdb', data: { ...EMPTY_TMDB } }) }
  }

  // Teste la clé saisie, ou à défaut celle que le Hub utilise déjà.
  const testTmdb = async () => {
    setTmdbTesting(true); setTmdbTest(null)
    try {
      setTmdbTest(await api.credentials.tmdbTest(String(editing?.data.api_key ?? '').trim()))
    } catch (e: any) {
      setTmdbTest({ ok: false, status: 'unreachable', source: 'none', message: e?.message || 'Test impossible.' })
    } finally { setTmdbTesting(false) }
  }

  const startEdit = (c: Credential) => { setTmdbTest(null); setSaveErr(null); setEditing({
    id: c.id, name: c.name, type: c.type,
    data: c.type === 'tmdb'
      ? { ...EMPTY_TMDB }
      : c.type === 'spotify_app'
      ? { client_id: c.data.client_id ?? '', client_secret: c.data.client_secret ?? '', redirect_uri: c.data.redirect_uri ?? '' }
      : c.type === 'trakt_app'
      ? { client_id: c.data.client_id ?? '', client_secret: c.data.client_secret ?? '' }
      : { server: c.data.server ?? '', user: c.data.user ?? '', pass: c.data.pass ?? '', ext: c.data.ext ?? 'ts' }
  }) }

  const save = async () => {
    if (!editing || !editing.name.trim()) return
    setSaving(true); setSaveErr(null)
    try {
      const payload = { name: editing.name.trim(), type: editing.type, data: editing.data as any }
      if (editing.id) await api.credentials.update(editing.id, payload)
      else await api.credentials.create(payload)
      setEditing(null)
      await load()
    } catch (e: any) {
      setSaveErr(e?.message || 'Enregistrement impossible.')
    } finally { setSaving(false) }
  }

  const toggleEnabled = async (c: Credential) => {
    await api.credentials.setEnabled(c.id, c.enabled === false)
    await load()
  }

  const remove = async (c: Credential) => {
    if (!confirm(`Supprimer le profil "${c.name}" ?\nLes devices qui le référencent seront détachés.`)) return
    await api.credentials.remove(c.id)
    await load()
  }

  return (
    <div className="space-y-4 max-w-2xl">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold tracking-tight">Identifiants</h1>
        <div className="flex items-center gap-2">
          <button
            onClick={startNew}
            className="flex items-center gap-1.5 text-sm bg-zinc-800 hover:bg-zinc-700 px-3 py-1.5 rounded transition-colors"
          >
            <Plus size={13} /> Xtream
          </button>
          <button
            onClick={startNewSpotify}
            className="flex items-center gap-1.5 text-sm bg-zinc-800 hover:bg-zinc-700 px-3 py-1.5 rounded transition-colors"
          >
            <Music2 size={13} className="text-green-400" /> Spotify app
          </button>
          <button
            onClick={startNewTrakt}
            className="flex items-center gap-1.5 text-sm bg-zinc-800 hover:bg-zinc-700 px-3 py-1.5 rounded transition-colors"
          >
            <Clapperboard size={13} className="text-red-400" /> Trakt app
          </button>
          <button
            onClick={startNewTmdb}
            className="flex items-center gap-1.5 text-sm bg-zinc-800 hover:bg-zinc-700 px-3 py-1.5 rounded transition-colors"
          >
            <Film size={13} className="text-sky-400" /> TMDB
          </button>
        </div>
      </div>

      <p className="text-xs text-zinc-500">
        Identifiants réutilisables : sources IPTV Xtream (à associer à un appareil), les apps Spotify et Trakt du Hub (une app chacune ; les membres y lient ensuite leur propre compte depuis leur profil), la clé TMDB (« Pour toi », affiches, import Netflix), puis, en bas de page, le serveur Jellyfin et le compte Plex.
      </p>

      {editing && (
        <div className="bg-zinc-900 border border-zinc-700 rounded-lg p-4 space-y-3">
          <div className="flex items-center gap-2">
            <TypeIcon type={editing.type} size={14} />
            <span className="text-sm font-medium">
              {editing.id ? 'Modifier' : editing.type === 'xtream' ? 'Nouveau' : 'Nouvelle'} {TYPE_LABEL[editing.type]}
            </span>
            <button onClick={() => setEditing(null)} className="ml-auto text-zinc-500 hover:text-zinc-300"><X size={14} /></button>
          </div>
          <div>
            <label className="text-xs text-zinc-500 block mb-1">Nom du profil *</label>
            <input
              className="w-full bg-zinc-800 border border-zinc-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:border-zinc-500"
              value={editing.name}
              onChange={e => setEditing(s => s && { ...s, name: e.target.value })}
              placeholder={editing.type === 'spotify_app' ? 'Spotify app' : editing.type === 'tmdb' ? 'TMDB' : 'Xtream principal'}
            />
          </div>
          {editing.type === 'tmdb' ? (() => {
            const saved = items.find(c => c.id === editing.id)?.data
            const typed = String(editing.data.api_key ?? '').trim()
            return (
            <div className="space-y-3">
              <p className="text-[11px] text-zinc-500">
                Une seule clé pour tout le Hub : elle sert à « Pour toi », aux affiches de repli et à l'import Netflix. À copier depuis <a href="https://www.themoviedb.org/settings/api" target="_blank" rel="noreferrer" className="text-amber-400 hover:text-amber-300 inline-flex items-center gap-1">themoviedb.org/settings/api <ExternalLink size={10} /></a> : la clé API (v3) ou le jeton d'accès en lecture (v4), au choix.
              </p>
              <div>
                <label className="text-xs text-zinc-500 block mb-1">Clé API ou jeton</label>
                <input
                  type="password" autoComplete="off" spellCheck={false}
                  className="w-full bg-zinc-800 border border-zinc-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:border-zinc-500"
                  value={editing.data.api_key}
                  onChange={e => { setTmdbTest(null); setEditing(s => s && { ...s, data: { ...s.data, api_key: e.target.value } }) }}
                  placeholder={saved?.has_key ? 'Laisse vide pour garder la clé actuelle' : ''}
                />
                <p className="text-[10px] text-zinc-600 mt-1">
                  {saved?.has_key
                    ? <>Clé enregistrée : {tmdbKeyLabel(saved)}. Elle n'est jamais réaffichée.</>
                    : tmdbStatus?.source === 'env'
                    ? <>Aucune clé saisie ici : le Hub utilise pour l'instant celle de la stack ({tmdbKeyLabel(tmdbStatus)}). Une clé saisie ici prend le dessus.</>
                    : <>Aucune clé pour l'instant : « Pour toi » et les affiches TMDB sont à l'arrêt.</>}
                </p>
              </div>
              <div className="flex items-center gap-3">
                <button
                  onClick={testTmdb}
                  disabled={tmdbTesting || (!typed && !saved?.has_key && tmdbStatus?.source !== 'env')}
                  className="flex items-center gap-1.5 text-sm bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 px-3 py-1.5 rounded transition-colors"
                >
                  {tmdbTesting ? <Loader2 size={13} className="animate-spin" /> : <CheckCircle2 size={13} />}
                  {typed ? 'Tester cette clé' : 'Tester la clé actuelle'}
                </button>
                {tmdbTest && (
                  <span className={`text-xs flex items-center gap-1.5 ${tmdbTest.ok ? 'text-green-400' : 'text-red-400'}`}>
                    {tmdbTest.ok ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />} {tmdbTest.message}
                  </span>
                )}
              </div>
            </div>
            )
          })() : editing.type === 'trakt_app' ? (
            <div className="space-y-3">
              <p className="text-[11px] text-zinc-500">
                Une seule app pour tout le Hub, créée sur ton compte Trakt : <a href="https://app.trakt.tv/oauth/applications" target="_blank" rel="noreferrer" className="text-amber-400 hover:text-amber-300 inline-flex items-center gap-1">app.trakt.tv/oauth/applications <ExternalLink size={10} /></a> (Redirect URI : <span className="text-zinc-300 select-all">urn:ietf:wg:oauth:2.0:oob</span>). Chaque profil s'y lie ensuite avec son compte Trakt depuis Profils.
              </p>
              <div>
                <label className="text-xs text-zinc-500 block mb-1">Client ID</label>
                <input
                  className="w-full bg-zinc-800 border border-zinc-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:border-zinc-500"
                  value={editing.data.client_id} autoComplete="off" spellCheck={false}
                  onChange={e => setEditing(s => s && { ...s, data: { ...s.data, client_id: e.target.value } })}
                />
              </div>
              <div>
                <label className="text-xs text-zinc-500 block mb-1">Client Secret (facultatif : les apps Trakt récentes n'en ont pas)</label>
                <input
                  type="password" autoComplete="off"
                  className="w-full bg-zinc-800 border border-zinc-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:border-zinc-500"
                  value={editing.data.client_secret}
                  onChange={e => setEditing(s => s && { ...s, data: { ...s.data, client_secret: e.target.value } })}
                />
              </div>
            </div>
          ) : editing.type === 'spotify_app' ? (
            <div className="space-y-3">
              <div>
                <label className="text-xs text-zinc-500 block mb-1">Client ID</label>
                <input
                  className="w-full bg-zinc-800 border border-zinc-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:border-zinc-500"
                  value={editing.data.client_id}
                  onChange={e => setEditing(s => s && { ...s, data: { ...s.data, client_id: e.target.value } })}
                  placeholder="depuis developer.spotify.com"
                />
              </div>
              <div>
                <label className="text-xs text-zinc-500 block mb-1">Client Secret</label>
                <input
                  type="password"
                  className="w-full bg-zinc-800 border border-zinc-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:border-zinc-500"
                  value={editing.data.client_secret}
                  onChange={e => setEditing(s => s && { ...s, data: { ...s.data, client_secret: e.target.value } })}
                />
              </div>
              <div>
                <label className="text-xs text-zinc-500 block mb-1">Redirect URI</label>
                <input
                  className="w-full bg-zinc-800 border border-zinc-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:border-zinc-500"
                  value={editing.data.redirect_uri}
                  onChange={e => setEditing(s => s && { ...s, data: { ...s.data, redirect_uri: e.target.value } })}
                  placeholder="http://127.0.0.1:8020/api/spotify/callback"
                />
                <p className="text-[10px] text-zinc-600 mt-1">
                  Doit être déclaré à l'identique dans le dashboard Spotify. Spotify n'accepte http que pour 127.0.0.1 — en LAN/prod, utilise du https.
                </p>
              </div>
            </div>
          ) : (
          <div className="space-y-3">
            {/* Import rapide depuis une URL get.php / M3U fournie par le provider */}
            <div className="bg-zinc-950/60 border border-zinc-800 rounded p-2.5">
              <label className="text-[11px] text-zinc-500 flex items-center gap-1.5 mb-1.5"><Link2 size={12} /> Coller l'URL M3U / get.php du provider (pré-remplit tout)</label>
              <div className="flex gap-2">
                <input
                  className="flex-1 bg-zinc-800 border border-zinc-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:border-zinc-500"
                  value={m3uUrl}
                  onChange={e => setM3uUrl(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); fillFromUrl() } }}
                  placeholder="http://host:port/get.php?username=…&password=…&output=ts"
                />
                <button onClick={fillFromUrl} disabled={!m3uUrl.trim()} className="text-sm bg-zinc-700 hover:bg-zinc-600 disabled:opacity-40 px-3 py-1.5 rounded transition-colors">Remplir</button>
              </div>
              {urlErr && <p className="text-[11px] text-red-400 mt-1">{urlErr}</p>}
            </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <label className="text-xs text-zinc-500 block mb-1">Serveur</label>
              <input
                className="w-full bg-zinc-800 border border-zinc-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:border-zinc-500"
                value={editing.data.server}
                onChange={e => setEditing(s => s && { ...s, data: { ...s.data, server: e.target.value } })}
                placeholder="http://example.com:8080"
              />
            </div>
            <div>
              <label className="text-xs text-zinc-500 block mb-1">Utilisateur</label>
              <input
                className="w-full bg-zinc-800 border border-zinc-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:border-zinc-500"
                value={editing.data.user}
                onChange={e => setEditing(s => s && { ...s, data: { ...s.data, user: e.target.value } })}
              />
            </div>
            <div>
              <label className="text-xs text-zinc-500 block mb-1">Mot de passe</label>
              <input
                type="password"
                className="w-full bg-zinc-800 border border-zinc-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:border-zinc-500"
                value={editing.data.pass}
                onChange={e => setEditing(s => s && { ...s, data: { ...s.data, pass: e.target.value } })}
              />
            </div>
            <div>
              <label className="text-xs text-zinc-500 block mb-1">Extension stream</label>
              <select
                className="w-full bg-zinc-800 border border-zinc-700 rounded px-3 py-1.5 text-sm focus:outline-none"
                value={editing.data.ext}
                onChange={e => setEditing(s => s && { ...s, data: { ...s.data, ext: e.target.value } })}
              >
                <option value="ts">ts</option>
                <option value="m3u8">m3u8</option>
                <option value="mp4">mp4</option>
              </select>
            </div>
          </div>
          </div>
          )}
          {saveErr && <p className="text-xs text-red-400">{saveErr}</p>}
          <div className="flex gap-2 justify-end pt-2">
            <button onClick={() => { setEditing(null); setSaveErr(null) }} className="text-sm text-zinc-500 hover:text-zinc-300 px-3 py-1.5">Annuler</button>
            <button
              onClick={save}
              disabled={saving || !editing.name.trim()}
              className="flex items-center gap-1.5 text-sm bg-amber-500 hover:bg-amber-400 text-black disabled:opacity-40 disabled:bg-zinc-700 disabled:text-zinc-400 px-4 py-1.5 rounded transition-colors"
            >
              <Save size={13} /> {saving ? 'Enregistrement…' : 'Enregistrer'}
            </button>
          </div>
        </div>
      )}

      {items.length === 0 && !editing && (
        <div className="text-sm text-zinc-600 py-12 text-center border border-dashed border-zinc-800 rounded">
          Aucun identifiant. Crée-en un pour le partager entre plusieurs appareils.
        </div>
      )}

      <div className="space-y-2">
        {items.map(c => (
          <div key={c.id} className={`flex items-center justify-between gap-2 bg-zinc-900 border border-zinc-800 rounded-lg px-4 py-3 hover:border-zinc-700 transition-colors ${c.enabled === false ? 'opacity-60' : ''}`}>
            <button onClick={() => startEdit(c)} className="text-left flex-1 min-w-0">
              <div className="text-sm font-medium flex items-center gap-2">
                <TypeIcon type={c.type} size={12} /> <span className="truncate">{c.name}</span>
                {c.enabled === false && <span className="text-[10px] uppercase tracking-wide text-zinc-400 border border-zinc-700 rounded px-1.5 py-0.5 shrink-0">Désactivée</span>}
              </div>
              <div className="text-xs text-zinc-500 mt-0.5">
                {c.type === 'tmdb'
                  ? <>{c.data.has_key ? tmdbKeyLabel(c.data) : <span className="text-zinc-700">(clé non définie)</span>}</>
                  : c.type === 'spotify_app' || c.type === 'trakt_app'
                  ? <>{c.data.client_id ? `client_id ${String(c.data.client_id).slice(0, 8)}…` : <span className="text-zinc-700">(client_id non défini)</span>}</>
                  : <>Xtream · {c.data.server || <span className="text-zinc-700">(serveur non défini)</span>}</>}
              </div>
            </button>
            {c.type === 'xtream' && (
              <button
                role="switch"
                aria-checked={c.enabled !== false}
                onClick={() => toggleEnabled(c)}
                title={c.enabled === false ? 'Réactiver cette source' : 'Désactiver cette source sans la supprimer'}
                aria-label={`${c.enabled === false ? 'Réactiver' : 'Désactiver'} ${c.name}`}
                className="h-11 px-2 flex items-center shrink-0"
              >
                <span className={`w-9 h-5 rounded-full flex items-center px-0.5 transition-colors ${c.enabled === false ? 'bg-zinc-700 justify-start' : 'bg-amber-500 justify-end'}`}>
                  <span className="w-4 h-4 rounded-full bg-white" />
                </span>
              </button>
            )}
            <button onClick={() => remove(c)} aria-label={`Supprimer ${c.name}`} title="Supprimer" className="w-11 h-11 flex items-center justify-center shrink-0 text-zinc-600 hover:text-red-400 transition-colors">
              <Trash2 size={15} />
            </button>
          </div>
        ))}
      </div>

      <JellyfinCard />

      <PlexAccountCard />
    </div>
  )
}
