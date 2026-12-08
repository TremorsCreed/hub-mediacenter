import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { AlertCircle, ArrowLeft, Check, Headphones, ListMusic, Loader2, Pause, Play, Plus, RotateCcw, RotateCw, Search, Speaker, Tv, X } from 'lucide-react'
import { api, absCoverUrl, playbackTargets, AbsBook, AbsBookSummary, AbsGroup, AbsGroupKind, Device } from '../api'
import { useCurrentDeviceId } from '../usePersistentDevice'
import { useModalA11y } from '../useModalA11y'
import { useModuleLabel } from '../useModules'
import { usePersistedState } from '../usePersistedState'

// « 3 h 12 », « 47 min », et pour le lecteur « 1:02:07 ».
const human = (s: number) => { const m = Math.round(s / 60); return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}` : `${m} min` }
const clock = (s: number) => { const t = Math.max(0, Math.floor(s)); const h = Math.floor(t / 3600); const m = Math.floor((t % 3600) / 60); const sec = t % 60; return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}` }
const SPEEDS = [1, 1.25, 1.5, 2, 0.8]

function Cover({ id, title, className = '' }: { id: string; title: string; className?: string }) {
  const [broken, setBroken] = useState(false)
  if (broken) return <div className={`bg-zinc-800 flex items-center justify-center text-zinc-600 ${className}`}><Headphones size={28} aria-hidden /></div>
  return <img src={absCoverUrl(id)} alt="" loading="lazy" onError={() => setBroken(true)} className={`object-cover bg-zinc-800 ${className}`} title={title} />
}

function BookTile({ b, onOpen, showTome = false }: { b: AbsBookSummary; onOpen: () => void; showTome?: boolean }) {
  const pct = b.progress && b.progress.duration_s > 0 ? Math.min(100, (b.progress.current_s / b.progress.duration_s) * 100) : 0
  return (
    <button onClick={onOpen} className="group text-left rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500">
      <div className="relative aspect-square rounded-lg overflow-hidden border border-zinc-800 group-hover:border-zinc-600 transition-colors">
        <Cover id={b.id} title={b.title} className="w-full h-full" />
        {b.progress?.finished && <span className="absolute top-1.5 right-1.5 text-[10px] uppercase tracking-wider bg-emerald-600 text-white rounded px-1.5 py-0.5">Fini</span>}
        {pct > 0 && !b.progress?.finished && <div className="absolute inset-x-0 bottom-0 h-1 bg-black/60"><div className="h-full bg-amber-500" style={{ width: `${pct}%` }} /></div>}
      </div>
      <div className="mt-1.5 text-sm font-medium leading-snug line-clamp-2">{b.title}</div>
      <div className="text-xs text-zinc-500 truncate">{showTome && b.sequence ? `Tome ${b.sequence} · ` : ''}{b.author}</div>
    </button>
  )
}

// Tuile d'une série ou d'une collection : la couverture de son premier livre.
function GroupTile({ g, onOpen }: { g: AbsGroup; onOpen: () => void }) {
  return (
    <button onClick={onOpen} className="group text-left rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500">
      <div className="relative aspect-square rounded-lg overflow-hidden border border-zinc-800 group-hover:border-zinc-600 transition-colors">
        <Cover id={g.cover_id} title={g.name} className="w-full h-full" />
        <span className="absolute bottom-1.5 right-1.5 text-[11px] bg-black/75 text-white rounded px-1.5 py-0.5">{g.count} livre{g.count > 1 ? 's' : ''}</span>
      </div>
      <div className="mt-1.5 text-sm font-medium leading-snug line-clamp-2">{g.name}</div>
      <div className="text-xs text-zinc-500 truncate">{human(g.duration_s)}</div>
    </button>
  )
}

// ── Lecteur dans la page ─────────────────────────────────────────────────────
// Un livre peut tenir en plusieurs fichiers : le lecteur enchaîne les pistes et
// raisonne en position globale (début de la piste + position dans la piste).
function Player({ book, startAt, onClose, onProgress, onFinished }: { book: AbsBook; startAt: number; onClose: () => void; onProgress: () => void; onFinished?: () => void }) {
  const audio = useRef<HTMLAudioElement>(null)
  const pendingSeek = useRef<number | null>(null)
  const lastSave = useRef(0)
  const [idx, setIdx] = useState(0)
  const [pos, setPos] = useState(startAt)
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState(1)
  const [err, setErr] = useState<string | null>(null)
  const total = book.duration_s || book.tracks.reduce((s, t) => s + t.duration_s, 0)

  const save = useCallback((at: number, finished = false) => {
    lastSave.current = Date.now()
    api.abs.saveProgress(book.id, at, total, finished).then(onProgress).catch(() => { /* réessayé au prochain battement */ })
  }, [book.id, total, onProgress])

  // Va à une position globale : change de piste si besoin, puis se cale dedans.
  const seekTo = useCallback((global: number, autoplay = true) => {
    const g = Math.max(0, Math.min(global, Math.max(0, total - 1)))
    let i = 0
    for (const t of book.tracks) if (g >= t.start_s) i = t.index
    const within = g - book.tracks[i].start_s
    setPos(g)
    const el = audio.current
    if (!el) return
    if (i !== idx || !el.src) {
      pendingSeek.current = within
      setIdx(i)
      el.src = book.tracks[i].url
      el.load()
      if (autoplay) el.play().catch(() => {})
    } else {
      el.currentTime = within
      if (autoplay && el.paused) el.play().catch(() => {})
    }
  }, [book.tracks, idx, total])

  // Démarrage : se place à la reprise et lance (le clic « Écouter » autorise la lecture).
  useEffect(() => { seekTo(startAt); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [book.id])
  useEffect(() => { if (audio.current) audio.current.playbackRate = speed }, [speed, idx])

  // Commandes de l'écran verrouillé et des écouteurs.
  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    navigator.mediaSession.metadata = new MediaMetadata({ title: book.title, artist: book.author, album: book.series ?? undefined, artwork: [{ src: absCoverUrl(book.id), sizes: '400x400', type: 'image/jpeg' }] })
    const set = (a: MediaSessionAction, h: MediaSessionActionHandler | null) => { try { navigator.mediaSession.setActionHandler(a, h) } catch { /* action non gérée */ } }
    set('play', () => audio.current?.play())
    set('pause', () => audio.current?.pause())
    set('seekbackward', () => seekTo(pos - 30))
    set('seekforward', () => seekTo(pos + 30))
    return () => { (['play', 'pause', 'seekbackward', 'seekforward'] as MediaSessionAction[]).forEach(a => set(a, null)) }
  }, [book, pos, seekTo])

  // Dernière position enregistrée en quittant le lecteur.
  const posRef = useRef(pos); posRef.current = pos
  useEffect(() => () => { if (posRef.current > 5) api.abs.saveProgress(book.id, posRef.current, total).then(onProgress).catch(() => {}) }, [book.id, total, onProgress])

  const track = book.tracks[idx]
  const chapter = book.chapters.find(c => pos >= c.start_s && pos < c.end_s)

  return (
    <div className="sticky bottom-0 z-20 -mx-4 md:-mx-6 px-4 md:px-6 py-3 bg-zinc-950/95 backdrop-blur border-t border-zinc-800" role="region" aria-label="Lecteur de livre audio">
      <audio
        ref={audio}
        preload="auto"
        onLoadedMetadata={e => { if (pendingSeek.current != null) { e.currentTarget.currentTime = pendingSeek.current; pendingSeek.current = null } e.currentTarget.playbackRate = speed }}
        onTimeUpdate={e => {
          if (pendingSeek.current != null) return
          const g = track.start_s + e.currentTarget.currentTime
          setPos(g)
          if (Date.now() - lastSave.current > 15000 && !e.currentTarget.paused) save(g)
        }}
        onPlay={() => { setPlaying(true); setErr(null) }}
        onPause={() => { setPlaying(false); save(posRef.current) }}
        onEnded={() => {
          if (idx < book.tracks.length - 1) seekTo(book.tracks[idx + 1].start_s)
          else { setPlaying(false); save(total, true); onFinished?.() }
        }}
        onError={() => { setPlaying(false); setErr('Lecture impossible : le serveur de livres audio ne répond pas, ou le lien a expiré. Rouvre le livre.') }}
      />
      <div className="flex items-center gap-3">
        <Cover id={book.id} title={book.title} className="w-12 h-12 rounded shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium truncate">{book.title}</div>
          <div className="text-xs text-zinc-500 truncate">{chapter?.title || (book.tracks.length > 1 ? track.title : book.author)}</div>
        </div>
        <button onClick={() => setSpeed(s => SPEEDS[(SPEEDS.indexOf(s) + 1) % SPEEDS.length])} aria-label={`Vitesse ${speed} fois, changer`} className="h-11 min-w-11 px-2 text-xs font-mono text-zinc-300 hover:text-white rounded hover:bg-zinc-800">{speed}×</button>
        <button onClick={onClose} aria-label="Fermer le lecteur" className="w-11 h-11 flex items-center justify-center text-zinc-500 hover:text-white rounded hover:bg-zinc-800"><X size={16} /></button>
      </div>
      <div className="flex items-center gap-2 mt-1">
        <button onClick={() => seekTo(pos - 30)} aria-label="Reculer de 30 secondes" className="w-11 h-11 flex items-center justify-center text-zinc-300 hover:text-white"><RotateCcw size={18} /></button>
        <button onClick={() => { const el = audio.current; if (el) el.paused ? el.play().catch(() => {}) : el.pause() }} aria-label={playing ? 'Pause' : 'Lecture'} className="w-11 h-11 flex items-center justify-center rounded-full bg-amber-500 hover:bg-amber-400 text-black shrink-0">
          {playing ? <Pause size={18} /> : <Play size={18} className="ml-0.5" />}
        </button>
        <button onClick={() => seekTo(pos + 30)} aria-label="Avancer de 30 secondes" className="w-11 h-11 flex items-center justify-center text-zinc-300 hover:text-white"><RotateCw size={18} /></button>
        <span className="text-[11px] font-mono text-zinc-400 w-14 text-right tabular-nums">{clock(pos)}</span>
        <input
          type="range" min={0} max={Math.max(1, Math.floor(total))} step={1} value={Math.floor(pos)}
          onChange={e => seekTo(Number(e.target.value), playing)}
          aria-label="Position dans le livre" aria-valuetext={`${clock(pos)} sur ${clock(total)}`}
          className="flex-1 min-w-0 h-11 accent-amber-500"
        />
        <span className="text-[11px] font-mono text-zinc-500 w-14 tabular-nums">{clock(total)}</span>
      </div>
      {err && <p role="alert" className="text-xs text-red-400 mt-1 flex items-start gap-1.5"><AlertCircle size={12} className="mt-0.5 shrink-0" /> {err}</p>}
    </div>
  )
}

// ── Fiche d'un livre ─────────────────────────────────────────────────────────
// Listes de lecture du compte : coche celles qui contiennent le livre, en crée une.
function BookLists({ bookId, library, onChanged }: { bookId: string; library: string; onChanged: () => void }) {
  const [lists, setLists] = useState<AbsGroup[] | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const load = useCallback(() => api.abs.groups('playlists', library).then(setLists).catch(e => { setLists([]); setErr(e.message) }), [library])
  useEffect(() => { load() }, [load])

  const run = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key); setErr(null)
    try { await fn(); await load(); onChanged() }
    catch (e: any) { setErr(e.message || 'Changement impossible.') }
    finally { setBusy(null) }
  }
  const create = () => { const n = name.trim(); if (n) run('new', async () => { await api.abs.createPlaylist(library, n, bookId); setName('') }) }

  return (
    <div className="pt-3 border-t border-zinc-800 space-y-2">
      <h3 className="text-xs uppercase tracking-wider text-zinc-500 flex items-center gap-1.5"><ListMusic size={12} aria-hidden /> Mes listes</h3>
      {!lists && <p className="text-xs text-zinc-500">Chargement…</p>}
      {lists && (
        <div className="flex flex-wrap gap-2">
          {lists.map(l => {
            const inList = !!l.book_ids?.includes(bookId)
            return (
              <button
                key={l.id}
                disabled={busy !== null}
                aria-pressed={inList}
                title={inList ? (l.count === 1 ? 'Retirer (la liste, vide, sera supprimée)' : 'Retirer de la liste') : 'Ajouter à la liste'}
                onClick={() => run(l.id, () => inList ? api.abs.removeFromPlaylist(l.id, bookId) : api.abs.addToPlaylist(l.id, bookId))}
                className={`h-11 px-3 rounded border text-sm flex items-center gap-1.5 disabled:opacity-40 ${inList ? 'border-amber-500/60 text-amber-300' : 'border-zinc-700 text-zinc-300 hover:text-white'}`}
              >
                {busy === l.id ? <Loader2 size={13} className="animate-spin" /> : inList ? <Check size={13} /> : <Plus size={13} />} {l.name}
              </button>
            )
          })}
          <form onSubmit={e => { e.preventDefault(); create() }} className="flex gap-2">
            <label className="sr-only" htmlFor="abs-new-list">Nom d'une nouvelle liste</label>
            <input id="abs-new-list" value={name} onChange={e => setName(e.target.value)} maxLength={80} placeholder="Nouvelle liste" className="h-11 w-40 bg-zinc-800 border border-zinc-700 rounded px-3 text-sm focus:outline-none focus:border-zinc-500" />
            <button type="submit" disabled={busy !== null || !name.trim()} className="h-11 px-3 rounded bg-zinc-800 hover:bg-zinc-700 text-sm disabled:opacity-40 flex items-center gap-1.5">
              {busy === 'new' ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />} Créer
            </button>
          </form>
        </div>
      )}
      {err && <p role="alert" className="text-xs text-red-400">{err}</p>}
    </div>
  )
}

function BookSheet({ id, device, library, onClose, onListen, onListsChanged }: { id: string; device: Device | null; library: string; onClose: () => void; onListen: (b: AbsBook, at: number) => void; onListsChanged: () => void }) {
  const ref = useModalA11y(true, onClose)
  const [book, setBook] = useState<AbsBook | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState<{ ok: boolean; text: string } | null>(null)
  // Enceintes Echo vues par Home Assistant (liste vide si le module n'est pas branché).
  const [echos, setEchos] = useState<{ entity_id: string; name: string; online: boolean }[]>([])
  const [echo, setEcho] = usePersistedState<string>('hub.abs.echo', '')
  useEffect(() => { api.abs.echoPlayers().then(setEchos).catch(() => setEchos([])) }, [])
  const echoTarget = echos.find(e => e.entity_id === echo) ?? echos.find(e => e.online) ?? null
  const sendEcho = async () => {
    if (!book || !echoTarget) return
    setSending(true); setSent(null)
    try {
      const r = await api.abs.sendToEcho(book.id, echoTarget.entity_id)
      setSent({ ok: true, text: `Demande passée à ${r.device} : « Alexa, ${r.phrase} ». Si rien ne démarre, la skill n'a pas reconnu le titre.` })
    } catch (e: any) { setSent({ ok: false, text: e.message || 'Envoi impossible.' }) }
    finally { setSending(false) }
  }
  useEffect(() => { setBook(null); setErr(null); api.abs.book(id).then(setBook).catch(e => setErr(e.message)) }, [id])

  const resume = book?.progress && !book.progress.finished && book.progress.current_s > 30 ? book.progress.current_s : 0

  const send = async (fromStart: boolean) => {
    if (!book || !device) return
    setSending(true); setSent(null)
    try {
      const r = await api.abs.playOn(book.id, device.id, fromStart)
      setSent({ ok: true, text: `Envoyé sur ${device.name}${r.resumed_at_s > 30 ? `, reprise à ${clock(r.resumed_at_s)}` : ''}.` })
    } catch (e: any) { setSent({ ok: false, text: e.message || 'Envoi impossible.' }) }
    finally { setSending(false) }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-end md:items-center justify-center">
      <div className="absolute inset-0 bg-black/70" onClick={onClose} />
      <div ref={ref} role="dialog" aria-modal="true" aria-label={book?.title ?? 'Livre audio'} className="relative w-full md:max-w-2xl max-h-[90vh] overflow-y-auto bg-zinc-900 border border-zinc-800 rounded-t-xl md:rounded-xl p-5">
        <button onClick={onClose} aria-label="Fermer" className="absolute top-2 right-2 w-11 h-11 flex items-center justify-center text-zinc-500 hover:text-white"><X size={18} /></button>
        {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
        {!book && !err && <p className="text-sm text-zinc-500 flex items-center gap-2"><Loader2 size={14} className="animate-spin" /> Ouverture du livre…</p>}
        {book && (
          <div className="space-y-4">
            <div className="flex gap-4 pr-10">
              <Cover id={book.id} title={book.title} className="w-28 h-28 md:w-36 md:h-36 rounded-lg shrink-0" />
              <div className="min-w-0">
                <h2 className="text-lg font-bold leading-snug">{book.title}</h2>
                <p className="text-sm text-zinc-400">{book.author}</p>
                {book.series && <p className="text-xs text-zinc-500 mt-0.5">{book.series}</p>}
                <p className="text-xs text-zinc-500 mt-2">
                  {human(book.duration_s)}{book.year ? ` · ${book.year}` : ''}{book.narrator ? ` · lu par ${book.narrator}` : ''}
                </p>
                {resume > 0 && <p className="text-xs text-amber-400 mt-1">Tu en es à {clock(resume)} ({Math.round((resume / book.duration_s) * 100)} %)</p>}
                {book.progress?.finished && <p className="text-xs text-emerald-400 mt-1">Livre terminé</p>}
              </div>
            </div>

            {book.tracks.length === 0 ? (
              <p className="text-sm text-zinc-500">Ce livre n'a aucune piste audio.</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                <button onClick={() => onListen(book, resume)} className="flex items-center gap-2 h-11 px-4 rounded bg-amber-500 hover:bg-amber-400 text-black text-sm font-medium">
                  <Play size={15} /> {resume > 0 ? 'Reprendre ici' : 'Écouter ici'}
                </button>
                {resume > 0 && (
                  <button onClick={() => onListen(book, 0)} className="h-11 px-3 rounded border border-zinc-700 text-sm text-zinc-300 hover:text-white">Depuis le début</button>
                )}
                {device ? (
                  <button onClick={() => send(false)} disabled={sending} className="flex items-center gap-2 h-11 px-4 rounded bg-zinc-800 hover:bg-zinc-700 text-sm disabled:opacity-40">
                    {sending ? <Loader2 size={15} className="animate-spin" /> : <Tv size={15} />} Envoyer sur {device.name}
                  </button>
                ) : (
                  <p className="text-xs text-zinc-500 self-center">Choisis un appareil dans la barre du bas pour écouter sur la TV.</p>
                )}
              </div>
            )}
            {book.tracks.length > 0 && echos.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <label htmlFor="abs-echo" className="sr-only">Enceinte Echo</label>
                <select id="abs-echo" value={echoTarget?.entity_id ?? ''} onChange={e => setEcho(e.target.value)} className="h-11 max-w-[14rem] bg-zinc-800 border border-zinc-700 rounded px-3 text-sm">
                  {echos.map(e => <option key={e.entity_id} value={e.entity_id} disabled={!e.online}>{e.name}{e.online ? '' : ' (hors ligne)'}</option>)}
                </select>
                <button onClick={sendEcho} disabled={sending || !echoTarget?.online} className="flex items-center gap-2 h-11 px-4 rounded bg-zinc-800 hover:bg-zinc-700 text-sm disabled:opacity-40">
                  {sending ? <Loader2 size={15} className="animate-spin" /> : <Speaker size={15} />} Envoyer sur l'Echo
                </button>
              </div>
            )}
            {sent && <p role="status" className={`text-xs ${sent.ok ? 'text-emerald-400' : 'text-red-400'}`}>{sent.text}</p>}
            {book.description && <p className="text-sm text-zinc-400 leading-relaxed whitespace-pre-line">{book.description}</p>}
            {library && <BookLists bookId={book.id} library={library} onChanged={onListsChanged} />}
          </div>
        )}
      </div>
    </div>
  )
}

// ── Catalogue ────────────────────────────────────────────────────────────────
export default function Audiobooks() {
  const title = useModuleLabel('audiobookshelf', 'Audiobookshelf')
  const [libraries, setLibraries] = useState<{ id: string; name: string }[] | null>(null)
  const [library, setLibrary] = useState('')
  const [q, setQ] = useState('')
  const [query, setQuery] = useState('')
  const [items, setItems] = useState<AbsBookSummary[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(0)
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState<{ text: string; setup: boolean } | null>(null)
  const [recent, setRecent] = useState<AbsBookSummary[]>([])
  const [openId, setOpenId] = useState<string | null>(null)
  const [playing, setPlaying] = useState<{ book: AbsBook; at: number } | null>(null)
  const [devices, setDevices] = useState<Device[]>([])
  // Onglet courant, liste des séries ou collections, et groupe ouvert.
  const [tab, setTab] = useState<'books' | AbsGroupKind>('books')
  const [groups, setGroups] = useState<AbsGroup[] | null>(null)
  const [group, setGroup] = useState<{ kind: AbsGroupKind; id: string; name: string; description: string; books: AbsBookSummary[] } | null>(null)
  // Livres qui suivent celui en cours, quand on écoute une liste entière.
  const [queue, setQueue] = useState<string[]>([])
  const deviceId = useCurrentDeviceId()
  const device = playbackTargets(devices).find(d => d.id === deviceId) ?? null

  // Arrivée depuis la page Playlists : ?library=…&list=… ouvre directement une liste.
  const [params, setParams] = useSearchParams()
  const wanted = useRef<{ library: string; list: string } | null>(params.get('list') ? { library: params.get('library') ?? '', list: params.get('list')! } : null)

  const explain = (e: any) => setErr({ text: e.message || 'Livres audio indisponibles.', setup: /configur|relié/i.test(e.message || '') })

  useEffect(() => {
    api.abs.libraries().then(l => {
      setLibraries(l)
      const w = wanted.current
      setLibrary((w && l.find(x => x.id === w.library)?.id) || (l[0]?.id ?? ''))
      if (w) setTab('playlists')
    }).catch(explain)
    api.devices.list().then(setDevices).catch(() => {})
  }, [])

  const loadRecent = useCallback(() => { api.abs.continueListening().then(setRecent).catch(() => {}) }, [])
  useEffect(() => { loadRecent() }, [loadRecent])

  // Recherche déclenchée 350 ms après la dernière frappe.
  useEffect(() => { const t = setTimeout(() => { setQuery(q.trim()); if (q.trim()) setTab('books') }, 350); return () => clearTimeout(t) }, [q])

  useEffect(() => {
    if (!library) return
    let stale = false
    setLoading(true)
    api.abs.items(library, query, 0)
      .then(r => { if (stale) return; setItems(r.items); setTotal(r.total); setPage(0); setErr(null) })
      .catch(e => { if (!stale) explain(e) })
      .finally(() => { if (!stale) setLoading(false) })
    return () => { stale = true }
  }, [library, query])

  // Séries ou collections de la bibliothèque, chargées à l'ouverture de l'onglet.
  useEffect(() => {
    setGroup(null)
    if (tab === 'books' || !library) return
    let stale = false
    setGroups(null)
    api.abs.groups(tab, library).then(g => { if (!stale) { setGroups(g); setErr(null) } }).catch(e => { if (!stale) { setGroups([]); explain(e) } })
    return () => { stale = true }
  }, [tab, library])

  // La liste demandée dans l'adresse s'ouvre dès que les listes sont chargées (une seule fois).
  useEffect(() => {
    const w = wanted.current
    if (!w || tab !== 'playlists' || !groups || !library) return
    wanted.current = null
    setParams({}, { replace: true })
    const g = groups.find(x => x.id === w.list)
    if (g) openGroup('playlists', g)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, tab, library])

  const openGroup = (kind: AbsGroupKind, g: AbsGroup) => {
    api.abs.group(kind, g.id, library).then(r => setGroup({ kind, id: g.id, name: r.name, description: r.description, books: r.books })).catch(explain)
  }

  // Lance un livre à sa reprise ; `rest` = la suite de la liste.
  const startBook = (id: string, rest: string[]) => {
    api.abs.book(id).then(book => {
      const p = book.progress
      setQueue(rest)
      setPlaying({ book, at: p && !p.finished && p.current_s > 30 ? p.current_s : 0 })
    }).catch(explain)
  }
  // Écouter une liste : on part du premier livre pas encore fini.
  const playList = (books: AbsBookSummary[]) => {
    const ids = books.map(b => b.id)
    const first = Math.max(0, books.findIndex(b => !b.progress?.finished))
    startBook(ids[first], ids.slice(first + 1))
  }
  // Une liste a changé depuis la fiche d'un livre : on rafraîchit ce qui est affiché.
  const listsChanged = () => {
    if (tab !== 'playlists') return
    api.abs.groups('playlists', library).then(setGroups).catch(() => {})
    if (group) api.abs.group('playlists', group.id, library).then(r => setGroup({ ...group, name: r.name, description: r.description, books: r.books })).catch(() => setGroup(null))
  }

  // Suite de la liste, chargée toute seule quand on approche du bas de la page.
  const loadingMore = useRef(false)
  const hasMore = tab === 'books' && !query && items.length < total
  const more = useCallback(async () => {
    if (loadingMore.current) return
    loadingMore.current = true
    setLoading(true)
    try { const r = await api.abs.items(library, query, page + 1); setItems(prev => [...prev, ...r.items]); setPage(r.page) }
    catch (e) { explain(e) }
    finally { loadingMore.current = false; setLoading(false) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [library, query, page])
  const sentinel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = sentinel.current
    if (!el || !hasMore) return
    const obs = new IntersectionObserver(([e]) => { if (e.isIntersecting) more() }, { root: el.closest('main'), rootMargin: '400px' })
    obs.observe(el)
    return () => obs.disconnect()
  }, [hasMore, more])

  return (
    <div className="p-4 md:p-6 space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2"><Headphones size={22} className="text-amber-400" /> {title}</h1>
        {libraries && libraries.length > 1 && (
          <select value={library} onChange={e => setLibrary(e.target.value)} aria-label="Bibliothèque" className="h-11 bg-zinc-800 border border-zinc-700 rounded px-3 text-sm">
            {libraries.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
        )}
        <label className="relative flex-1 min-w-[12rem] max-w-md ml-auto">
          <span className="sr-only">Chercher un livre ou un auteur</span>
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" aria-hidden />
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Chercher un livre ou un auteur" className="w-full h-11 bg-zinc-800 border border-zinc-700 rounded pl-9 pr-3 text-sm focus:outline-none focus:border-zinc-500" />
        </label>
      </div>

      {err && (
        <div role="alert" className="text-sm rounded px-3 py-2 bg-zinc-900 border border-zinc-800 text-zinc-300 flex flex-wrap items-center gap-2">
          <AlertCircle size={14} className="text-amber-400 shrink-0" /> {err.text}
          {err.setup && <Link to={/relié/i.test(err.text) ? '/admin/profiles' : '/admin/modules'} className="text-amber-400 hover:underline">{/relié/i.test(err.text) ? 'Ouvrir Profils' : 'Ouvrir Admin > Modules'}</Link>}
        </div>
      )}

      <div role="tablist" aria-label="Affichage" className="flex gap-1 border-b border-zinc-800">
        {([['books', 'Livres'], ['series', 'Séries'], ['collections', 'Collections'], ['playlists', 'Listes']] as const).map(([k, label]) => (
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className={`h-11 px-4 text-sm border-b-2 -mb-px transition-colors ${tab === k ? 'border-amber-500 text-white' : 'border-transparent text-zinc-400 hover:text-zinc-200'}`}>
            {label}
          </button>
        ))}
      </div>

      {tab !== 'books' && !group && (
        <section className="space-y-2">
          {!groups && !err && <p className="text-sm text-zinc-500 flex items-center gap-2"><Loader2 size={14} className="animate-spin" /> Chargement…</p>}
          {groups && groups.length === 0 && !err && (
            <p className="text-sm text-zinc-500">
              {tab === 'series' ? 'Aucune série dans cette bibliothèque. Les séries viennent des informations des livres dans Audiobookshelf.' : tab === 'collections' ? 'Aucune collection visible pour ce compte. Les collections se créent dans Audiobookshelf.' : 'Aucune liste pour ce compte. Ouvre un livre et crée ta première liste depuis sa fiche : elle apparaîtra aussi dans Audiobookshelf.'}
            </p>
          )}
          <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 xl:grid-cols-8 gap-3">
            {(groups ?? []).map(g => <GroupTile key={g.id} g={g} onOpen={() => openGroup(tab, g)} />)}
          </div>
        </section>
      )}

      {tab !== 'books' && group && (
        <section className="space-y-3">
          <button onClick={() => setGroup(null)} className="h-11 flex items-center gap-1.5 text-sm text-zinc-400 hover:text-white">
            <ArrowLeft size={15} /> {group.kind === 'series' ? 'Toutes les séries' : group.kind === 'collections' ? 'Toutes les collections' : 'Toutes les listes'}
          </button>
          <h2 className="text-lg font-bold">{group.name} <span className="text-sm font-normal text-zinc-500">· {group.books.length} livre{group.books.length > 1 ? 's' : ''}</span></h2>
          {group.description && <p className="text-sm text-zinc-400 max-w-3xl">{group.description}</p>}
          {group.kind === 'playlists' && group.books.length > 0 && (
            <button onClick={() => playList(group.books)} className="flex items-center gap-2 h-11 px-4 rounded bg-amber-500 hover:bg-amber-400 text-black text-sm font-medium">
              <Play size={15} /> Écouter la liste
            </button>
          )}
          <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 xl:grid-cols-8 gap-3">
            {group.books.map(b => <BookTile key={b.id} b={b} showTome={group.kind === 'series'} onOpen={() => setOpenId(b.id)} />)}
          </div>
        </section>
      )}

      {tab === 'books' && !query && recent.length > 0 && (
        <section aria-labelledby="abs-recent" className="space-y-2">
          <h2 id="abs-recent" className="text-xs uppercase tracking-wider text-zinc-500">Reprendre</h2>
          <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 xl:grid-cols-8 gap-3">
            {recent.map(b => <BookTile key={b.id} b={b} onOpen={() => setOpenId(b.id)} />)}
          </div>
        </section>
      )}

      {tab === 'books' && <section aria-labelledby="abs-all" className="space-y-2">
        <h2 id="abs-all" className="text-xs uppercase tracking-wider text-zinc-500">
          {query ? `Résultats pour « ${query} »` : 'Tous les livres'}{total > 0 ? ` · ${total}` : ''}
        </h2>
        {loading && items.length === 0 && <p className="text-sm text-zinc-500 flex items-center gap-2"><Loader2 size={14} className="animate-spin" /> Chargement…</p>}
        {!loading && !err && libraries && items.length === 0 && (
          <p className="text-sm text-zinc-500">{query ? 'Aucun livre ne correspond. Essaie un autre mot du titre ou le nom de l\'auteur.' : libraries.length === 0 ? 'Aucune bibliothèque de livres sur ce serveur.' : 'Cette bibliothèque est vide.'}</p>
        )}
        <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 xl:grid-cols-8 gap-3">
          {items.map(b => <BookTile key={b.id} b={b} onOpen={() => setOpenId(b.id)} />)}
        </div>
        {hasMore && (
          <div ref={sentinel} className="h-11 flex items-center justify-center text-xs text-zinc-500 gap-2" aria-live="polite">
            {loading && <><Loader2 size={14} className="animate-spin" /> Suite des livres…</>}
          </div>
        )}
      </section>}

      {openId && <BookSheet id={openId} device={device} library={library} onClose={() => setOpenId(null)} onListsChanged={listsChanged} onListen={(book, at) => { setQueue([]); setPlaying({ book, at }); setOpenId(null) }} />}
      {playing && <Player key={playing.book.id + ':' + playing.at} book={playing.book} startAt={playing.at} onClose={() => { setPlaying(null); setQueue([]); loadRecent() }} onProgress={loadRecent} onFinished={() => { if (queue.length) startBook(queue[0], queue.slice(1)) }} />}
    </div>
  )
}
