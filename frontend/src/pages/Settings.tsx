import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Lock, Download, RefreshCw, ImageOff, Info, Loader2, CheckCircle2, AlertCircle } from 'lucide-react'
import { api, AdminHealth } from '../api'

const CARD = 'bg-zinc-900 border border-zinc-800 rounded-lg p-5 space-y-3'
const BTN = 'inline-flex items-center justify-center gap-1.5 h-11 px-3 text-sm bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded transition-colors disabled:opacity-40'

type Note = { ok: boolean; text: string }

function Feedback({ note }: { note: Note | null }) {
  if (!note) return null
  return (
    <p role="status" className={`text-xs flex items-start gap-1.5 ${note.ok ? 'text-emerald-400' : 'text-red-400'}`}>
      {note.ok ? <CheckCircle2 size={12} className="mt-0.5 shrink-0" /> : <AlertCircle size={12} className="mt-0.5 shrink-0" />} {note.text}
    </p>
  )
}

// Page Système de l'admin : version déployée, sauvegarde de la configuration,
// maintenance, rappel des règles de sécurité.
export default function Settings() {
  const [build, setBuild] = useState<AdminHealth['build'] | null>(null)
  const [busy, setBusy] = useState<'export' | 'reco' | 'art' | null>(null)
  const [exportNote, setExportNote] = useState<Note | null>(null)
  const [maintNote, setMaintNote] = useState<Note | null>(null)

  useEffect(() => { api.admin.health().then(h => setBuild(h.build)).catch(() => setBuild(null)) }, [])

  const exportConfig = async () => {
    setBusy('export'); setExportNote(null)
    try {
      const { blob, filename } = await api.admin.exportConfig()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url; a.download = filename
      document.body.appendChild(a); a.click(); a.remove()
      URL.revokeObjectURL(url)
      setExportNote({ ok: true, text: `${filename} téléchargé.` })
    } catch (e: any) { setExportNote({ ok: false, text: e.message || 'Export impossible.' }) }
    finally { setBusy(null) }
  }

  const recompute = async () => {
    setBusy('reco'); setMaintNote(null)
    try {
      const r = await api.admin.recomputeReco()
      setMaintNote({ ok: true, text: `Calcul relancé pour ${r.profiles} profils. Compte une à deux minutes, l'avancement se suit sur le tableau de bord.` })
    } catch (e: any) { setMaintNote({ ok: false, text: e.message || 'Relance impossible.' }) }
    finally { setBusy(null) }
  }

  const clearArtwork = async () => {
    if (!confirm('Vider le cache des affiches ?\nElles seront retrouvées au fil de la navigation, les premières pages seront un peu plus lentes.')) return
    setBusy('art'); setMaintNote(null)
    try {
      const r = await api.admin.clearArtwork()
      setMaintNote({ ok: true, text: `${r.removed} affiches oubliées. Elles reviendront à l'affichage.` })
    } catch (e: any) { setMaintNote({ ok: false, text: e.message || 'Nettoyage impossible.' }) }
    finally { setBusy(null) }
  }

  const built = build?.buildTime ? new Date(build.buildTime) : null

  return (
    <div className="space-y-4 max-w-lg">
      <h1 className="text-2xl font-bold tracking-tight">Système</h1>

      <section className={CARD} aria-labelledby="sys-version">
        <h2 id="sys-version" className="flex items-center gap-2 font-medium text-sm"><Info size={16} className="text-amber-400" /> Version</h2>
        <p className="text-sm text-zinc-300">
          {build ? <>Hub <span className="font-mono">{build.version}</span></> : 'Lecture…'}
          {built && !isNaN(built.getTime()) && (
            <span className="text-zinc-500"> · déployé le {built.toLocaleDateString('fr-CH', { day: 'numeric', month: 'long', year: 'numeric' })} à {built.toLocaleTimeString('fr-CH', { hour: '2-digit', minute: '2-digit' })}</span>
          )}
        </p>
      </section>

      <section className={CARD} aria-labelledby="sys-backup">
        <h2 id="sys-backup" className="flex items-center gap-2 font-medium text-sm"><Download size={16} className="text-amber-400" /> Sauvegarde de la configuration</h2>
        <p className="text-xs text-zinc-500">
          Un fichier avec les profils, les appareils et leurs réglages, les sources, le contrôle parental, les listes et les favoris.
          Les mots de passe, clés, jetons et PIN n'y figurent pas : après une restauration, il faudra les ressaisir.
        </p>
        <button onClick={exportConfig} disabled={busy !== null} className={BTN}>
          {busy === 'export' ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} Télécharger la sauvegarde
        </button>
        <Feedback note={exportNote} />
      </section>

      <section className={CARD} aria-labelledby="sys-maint">
        <h2 id="sys-maint" className="flex items-center gap-2 font-medium text-sm"><RefreshCw size={16} className="text-amber-400" /> Maintenance</h2>
        <p className="text-xs text-zinc-500">
          À utiliser quand les suggestions « Pour toi » semblent figées, ou quand des affiches sont fausses ou manquantes.
        </p>
        <div className="flex flex-wrap gap-2">
          <button onClick={recompute} disabled={busy !== null} className={BTN}>
            {busy === 'reco' ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} Recalculer « Pour toi »
          </button>
          <button onClick={clearArtwork} disabled={busy !== null} className={BTN}>
            {busy === 'art' ? <Loader2 size={14} className="animate-spin" /> : <ImageOff size={14} />} Vider le cache des affiches
          </button>
        </div>
        <Feedback note={maintNote} />
      </section>

      <section className={CARD} aria-labelledby="sys-security">
        <h2 id="sys-security" className="flex items-center gap-2 font-medium text-sm"><Lock size={16} className="text-amber-400" /> Sécurité</h2>
        <p className="text-xs text-zinc-500">
          Le PIN administrateur protège cette section et les catégories verrouillées. Il se change dans Profils, avec le bouton « PIN »
          sur la ligne d'un administrateur, de 4 à 8 chiffres : préfère 6 chiffres ou plus. Après 5 essais ratés, la saisie est bloquée
          1 minute, puis de plus en plus longtemps.
        </p>
        <p className="text-xs text-zinc-500">
          Une session admin dure 8 heures et reste valable après une mise à jour du Hub. « Verrouiller » la ferme tout de suite.
        </p>
        <Link to="/admin/profiles" className={BTN}>Changer le PIN dans Profils</Link>
      </section>
    </div>
  )
}
