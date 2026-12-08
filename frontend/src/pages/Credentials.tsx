import { useEffect, useState } from 'react'
import { api, AdminHealth, Credential, TmdbKeyStatus, TmdbKeyTest } from '../api'
import ServiceDot from '../components/ServiceDot'
import PlexAccountCard from '../components/PlexAccountCard'
import JellyfinCard from '../components/JellyfinCard'
import { Plus, Trash2, Save, X, KeyRound, Music2, Link2, Clapperboard, ExternalLink, Film, CheckCircle2, AlertCircle, Loader2 } from 'lucide-react'

type CredType = Credential['type']

const EMPTY_XTREAM = { server: '', user: '', pass: '', ext: 'ts' }
const EMPTY_SPOTIFY = { client_id: '', client_secret: '', redirect_uri: '' }
const EMPTY_TRAKT = { client_id: '', client_secret: '' }
const EMPTY_TMDB = { api_key: '' }

const NEW_TITLE: Record<CredType, string> = { xtream: 'Nouvelle source IPTV', spotify_app: 'App Spotify du Hub', trakt_app: 'App Trakt du Hub', tmdb: 'Clé TMDB' }
// Service du tableau de santé correspondant à chaque type d'identifiant.
const HEALTH_KEY: Record<CredType, string> = { xtream: 'iptv', spotify_app: 'spotify', trakt_app: 'trakt', tmdb: 'tmdb' }
const SINGLETONS: { type: CredType; name: string; hint: string }[] = [
  { type: 'tmdb', name: 'TMDB', hint: '« Pour toi », affiches, import Netflix' },
  { type: 'trakt_app', name: 'Trakt', hint: 'Synchronisation des listes et du « vu » par profil' },
  { type: 'spotify_app', name: 'Spotify', hint: 'Musique par profil' },
]

function SectionTitle({ id, children }: { id: string; children: React.ReactNode }) {
  return <h2 id={id} className="text-sm font-medium text-zinc-400 uppercase tracking-wider">{children}</h2>
}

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
  const [health, setHealth] = useState<AdminHealth | null>(null)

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
    api.admin.health().then(setHealth).catch(() => {})
  }
  useEffect(() => { load() }, [])

  const startNew = () => { setSaveErr(null); setEditing({ name: '', type: 'xtream', data: { ...EMPTY_XTREAM } }) }
  // TMDB, Trakt, Spotify : un seul de chaque pour le Hub.
  const startSingleton = (type: CredType) => {
    setTmdbTest(null); setSaveErr(null)
    if (type === 'tmdb') setEditing({ name: 'TMDB', type, data: { ...EMPTY_TMDB } })
    else if (type === 'trakt_app') setEditing({ name: 'Trakt app', type, data: { ...EMPTY_TRAKT } })
    else setEditing({ name: 'Spotify app', type, data: { ...EMPTY_SPOTIFY } })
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
      ? { client_id: c.data.client_id ?? '', client_secret: '', redirect_uri: c.data.redirect_uri ?? '' }
      : c.type === 'trakt_app'
      ? { client_id: c.data.client_id ?? '', client_secret: '' }
      : { server: c.data.server ?? '', user: c.data.user ?? '', pass: '', ext: c.data.ext ?? 'ts' }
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
    const suite = c.type === 'xtream' ? '\nLes appareils qui utilisent cette source en seront détachés.' : ''
    if (!confirm(`Supprimer « ${c.name} » ?${suite}`)) return
    await api.credentials.remove(c.id)
    await load()
  }

  const savedSecret = (field: string) => !!items.find(c => c.id === editing?.id)?.data?.[`has_${field}`]
  const svc = (key: string) => health?.services.find(x => x.key === key)
  const sources = items.filter(c => c.type === 'xtream')
  const editingIn = (types: CredType[]) => !!editing && types.includes(editing.type)

  const form = editing && (
        <div className="bg-zinc-900 border border-zinc-700 rounded-lg p-4 space-y-3">
          <div className="flex items-center gap-2">
            <TypeIcon type={editing.type} size={14} />
            <span className="text-sm font-medium">
              {editing.id ? `Modifier ${editing.name || 'cet identifiant'}` : NEW_TITLE[editing.type]}
            </span>
            <button onClick={() => setEditing(null)} aria-label="Fermer" className="ml-auto w-11 h-11 -my-2 -mr-2 flex items-center justify-center text-zinc-500 hover:text-zinc-300"><X size={14} /></button>
          </div>
          <div>
            <label className="text-xs text-zinc-500 block mb-1">Nom *</label>
            <input
              className="w-full bg-zinc-800 border border-zinc-700 rounded px-3 py-1.5 text-sm focus:outline-none focus:border-zinc-500"
              value={editing.name}
              onChange={e => setEditing(s => s && { ...s, name: e.target.value })}
              placeholder={editing.type === 'spotify_app' ? 'Spotify app' : editing.type === 'tmdb' ? 'TMDB' : 'Dispatcharr Famille'}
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
                  placeholder={savedSecret('client_secret') ? 'Laisse vide pour garder le secret actuel' : ''}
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
                  type="password" autoComplete="off"
                  placeholder={savedSecret('client_secret') ? 'Laisse vide pour garder le secret actuel' : ''}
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
                  Doit être déclaré à l'identique dans le dashboard Spotify. Spotify n'accepte http que pour 127.0.0.1 : sur le réseau local ou en production, utilise du https.
                </p>
              </div>
            </div>
          ) : (
          <div className="space-y-3">
            {/* Import rapide depuis une URL get.php / M3U fournie par le provider */}
            <div className="bg-zinc-950/60 border border-zinc-800 rounded p-2.5">
              <label className="text-[11px] text-zinc-500 flex items-center gap-1.5 mb-1.5"><Link2 size={12} /> Coller l'URL M3U / get.php du fournisseur (pré-remplit tout)</label>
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
                type="password" autoComplete="off"
                placeholder={savedSecret('pass') ? 'Vide = inchangé' : ''}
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
      )

  const row = (c: Credential) => (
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
                  : <>{c.data.server || <span className="text-zinc-700">(serveur non défini)</span>}</>}
              </div>
            </button>
            {c.enabled !== false && <ServiceDot service={svc(HEALTH_KEY[c.type])} />}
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
  )

  return (
    <div className="space-y-8 max-w-2xl">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Identifiants</h1>
        <p className="text-xs text-zinc-500 mt-1">Les services dont le Hub a besoin, avec leur état. Clique sur une ligne pour la modifier.</p>
      </div>

      <section aria-labelledby="s-lib" className="space-y-2">
        <SectionTitle id="s-lib">Bibliothèque</SectionTitle>
        <JellyfinCard service={svc('jellyfin')} />
      </section>

      <section aria-labelledby="s-tv" className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <SectionTitle id="s-tv">TV en direct</SectionTitle>
          <button onClick={startNew} className="h-11 flex items-center gap-1.5 text-sm bg-zinc-800 hover:bg-zinc-700 px-3 rounded transition-colors">
            <Plus size={13} /> Source IPTV
          </button>
        </div>
        {editingIn(['xtream']) && form}
        {sources.length === 0 && !editingIn(['xtream']) && (
          <p className="text-sm text-zinc-600 py-6 text-center border border-dashed border-zinc-800 rounded">
            Aucune source IPTV. Ajoute ton Dispatcharr (ou un autre serveur Xtream).
          </p>
        )}
        {sources.map(row)}
      </section>

      <section aria-labelledby="s-ext" className="space-y-2">
        <SectionTitle id="s-ext">Services tiers</SectionTitle>
        {editingIn(['tmdb', 'trakt_app', 'spotify_app']) && form}
        {SINGLETONS.map(sg => {
          const existing = items.find(c => c.type === sg.type)
          if (existing) return row(existing)
          return (
            <button
              key={sg.type}
              onClick={() => startSingleton(sg.type)}
              className="w-full min-h-11 flex items-center gap-2 border border-dashed border-zinc-800 hover:border-zinc-600 rounded-lg px-4 py-3 text-left transition-colors"
            >
              <TypeIcon type={sg.type} size={12} />
              <span className="flex-1 min-w-0">
                <span className="block text-sm text-zinc-300">{sg.name}</span>
                <span className="block text-xs text-zinc-500">{sg.hint}</span>
              </span>
              <span className="text-xs text-amber-400 shrink-0 flex items-center gap-1"><Plus size={12} /> Configurer</span>
            </button>
          )
        })}
        <PlexAccountCard />
      </section>
    </div>
  )
}
