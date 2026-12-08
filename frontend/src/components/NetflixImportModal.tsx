import { useEffect, useRef, useState } from 'react'
import { api, NetflixImportJob } from '../api'
import { X, Loader2, ExternalLink, Check, AlertTriangle, FileUp } from 'lucide-react'

// Import de l'historique Netflix d'un profil : le CSV « Activité de visionnage »
// part au backend, qui rapproche les titres (TMDB), remplit l'historique « Pour toi »
// et, si le profil est lié à Trakt, son historique Trakt. Traitement en fond : on
// suit l'avancement jusqu'à la fin (quelques minutes pour 10 ans d'historique).
export default function NetflixImportModal({ userId, name, traktLinked, onClose }: {
  userId: number; name: string; traktLinked: boolean; onClose: () => void
}) {
  const [job, setJob] = useState<NetflixImportJob | null>(null)
  const [file, setFile] = useState<File | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const poll = () => {
    api.reco.netflixStatus(userId).then(j => {
      setJob(j)
      if (j?.status === 'running') timer.current = setTimeout(poll, 2000)
    }).catch(() => { timer.current = setTimeout(poll, 4000) })
  }

  // Un import déjà en cours pour ce profil (fenêtre rouverte) : on le reprend.
  useEffect(() => { poll(); return () => { if (timer.current) clearTimeout(timer.current) } }, [userId])

  const send = async () => {
    if (!file) return
    setSending(true); setErr(null)
    try {
      const csv = await file.text()
      const j = await api.reco.netflixImport(userId, csv)
      setJob(j)
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(poll, 1500)
    } catch (e: any) {
      setErr(e?.message || 'Import impossible.')
    } finally { setSending(false) }
  }

  const running = job?.status === 'running'
  const r = job?.status === 'done' ? job.result : null
  const pct = running && job!.total ? Math.round((job!.done / job!.total) * 100) : null

  return (
    <div className="fixed inset-0 z-[140] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-zinc-950 border border-zinc-800 rounded-xl w-full max-w-md" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-3 border-b border-zinc-800">
          <h3 className="font-semibold">Historique Netflix · {name}</h3>
          <button onClick={onClose} className="text-zinc-500 hover:text-zinc-300 p-1" aria-label="Fermer"><X size={18} /></button>
        </div>

        <div className="p-5 space-y-4">
          {running && (
            <div className="space-y-3 py-2">
              <div className="flex items-center gap-2 text-sm text-zinc-300"><Loader2 size={15} className="animate-spin" /> {job!.phase}…</div>
              {pct != null && (
                <>
                  <div className="h-2 bg-zinc-800 rounded-full overflow-hidden"><div className="h-full bg-red-500 transition-all" style={{ width: `${pct}%` }} /></div>
                  <div className="text-xs text-zinc-500">{job!.done} / {job!.total}</div>
                </>
              )}
              <p className="text-xs text-zinc-500">Ça peut prendre quelques minutes. Tu peux fermer cette fenêtre : l'import continue, et tu retrouves le résultat en la rouvrant.</p>
            </div>
          )}

          {r && (
            <div className="space-y-2">
              <div className="flex items-center gap-2 text-sm text-green-400"><Check size={16} /> Import terminé</div>
              <ul className="text-sm text-zinc-300 space-y-1">
                <li>{r.matched} lectures reconnues sur {r.rows} ({r.episodes} épisodes, {r.movies} films)</li>
                <li>« Pour toi » : {r.hub_added} nouvelles lectures ajoutées{r.hub_added === 0 ? ' (tout était déjà connu)' : ''}</li>
                <li>
                  Trakt : {!r.trakt?.linked
                    ? 'profil non lié, rien envoyé'
                    : r.trakt.error
                      ? `erreur (${r.trakt.error})`
                      : `${r.trakt.added_episodes} épisodes et ${r.trakt.added_movies} films ajoutés${r.trakt.not_found ? `, ${r.trakt.not_found} introuvables` : ''}`}
                </li>
              </ul>
              {r.unmatched > 0 && (
                <details className="text-xs text-zinc-500">
                  <summary className="cursor-pointer">{r.unmatched} lectures non reconnues</summary>
                  <p className="mt-1">{r.unmatched_titles.join(', ')}{r.unmatched_titles.length >= 30 ? '…' : ''}</p>
                </details>
              )}
            </div>
          )}

          {job?.status === 'error' && (
            <div className="flex items-start gap-2 text-sm text-red-400"><AlertTriangle size={16} className="shrink-0 mt-0.5" /> {job.error || "L'import a échoué."}</div>
          )}

          {!running && (
            <div className="space-y-3">
              <p className="text-xs text-zinc-400">
                Sur Netflix, avec le profil de {name} : Compte, Profils, {name}, Activité de visionnage, puis « Télécharger tout » en bas de la page. Dépose ici le fichier <span className="text-zinc-200">NetflixViewingHistory.csv</span>.
              </p>
              <a href="https://www.netflix.com/viewingactivity" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-amber-400 hover:text-amber-300 text-xs">
                netflix.com/viewingactivity <ExternalLink size={12} />
              </a>
              <label className="flex items-center gap-2 bg-zinc-900 border border-dashed border-zinc-700 hover:border-zinc-500 rounded-lg px-3 py-3 cursor-pointer text-sm text-zinc-300">
                <FileUp size={16} className="text-zinc-500" />
                <span className="truncate">{file ? file.name : 'Choisir le fichier CSV'}</span>
                <input type="file" accept=".csv,text/csv" className="hidden" onChange={e => { setFile(e.target.files?.[0] ?? null); setErr(null) }} />
              </label>
              <p className="text-[11px] text-zinc-500">
                Les lectures alimentent « Pour toi »{traktLinked ? ' et l\'historique Trakt du profil' : ' (profil non lié à Trakt : rien ne partira vers Trakt)'}. Réimporter le même fichier n'ajoute pas de doublons.
              </p>
              {err && <p className="text-xs text-red-400">{err}</p>}
              <div className="flex justify-end gap-2">
                <button onClick={onClose} className="text-sm text-zinc-500 hover:text-zinc-300 px-3 py-1.5">Fermer</button>
                <button onClick={send} disabled={!file || sending}
                  className="flex items-center gap-1.5 text-sm bg-amber-500 hover:bg-amber-400 text-black disabled:opacity-40 disabled:bg-zinc-700 disabled:text-zinc-400 px-4 py-1.5 rounded transition-colors">
                  {sending ? <Loader2 size={13} className="animate-spin" /> : <FileUp size={13} />} Importer
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
