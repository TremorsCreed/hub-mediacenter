import { useState } from 'react'
import { AlertCircle, Loader2, X } from 'lucide-react'
import { api, AdminModule } from '../api'
import { useModalA11y } from '../useModalA11y'

// Relie un profil à un module qui demande un réglage par utilisateur (ex. la clé d'API
// Audiobookshelf). Le serveur teste la valeur avant de la garder.
export default function ModuleKeyModal({ module: m, userId, name, onClose, onLinked }: {
  module: AdminModule; userId: number; name: string; onClose: () => void; onLinked: () => void
}) {
  const ref = useModalA11y(true, onClose)
  const [values, setValues] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const ready = m.profile_fields.every(f => !f.required || !!values[f.key]?.trim())

  const save = async () => {
    setBusy(true); setErr(null)
    try {
      const clean: Record<string, string> = {}
      for (const f of m.profile_fields) clean[f.key] = (values[f.key] ?? '').trim()
      await api.modules.saveProfile(m.id, userId, clean)
      onLinked()
    } catch (e: any) { setErr(e.message || 'Valeur refusée.') }
    finally { setBusy(false) }
  }

  return (
    <div className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center">
      <div className="absolute inset-0 bg-black/70" onClick={onClose} />
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby="mk-title" className="relative w-full sm:max-w-md bg-zinc-900 border border-zinc-800 rounded-t-xl sm:rounded-xl p-5 space-y-3">
        <button onClick={onClose} aria-label="Fermer" className="absolute top-2 right-2 w-11 h-11 flex items-center justify-center text-zinc-500 hover:text-white"><X size={18} /></button>
        <h2 id="mk-title" className="text-base font-semibold pr-10">Relier {name} à {m.label}</h2>
        {m.profile_help && <p className="text-xs text-zinc-500">{m.profile_help}</p>}
        <form onSubmit={e => { e.preventDefault(); if (ready && !busy) save() }} className="space-y-3">
          {m.profile_fields.map(f => (
            <div key={f.key}>
              <label htmlFor={`mk-${f.key}`} className="text-xs text-zinc-500 block mb-1">{f.label} de {name}</label>
              <input
                id={`mk-${f.key}`}
                type={f.type === 'secret' ? 'password' : 'text'}
                autoComplete="off"
                autoFocus
                className="w-full h-11 bg-zinc-800 border border-zinc-700 rounded px-3 text-sm focus:outline-none focus:border-zinc-500"
                value={values[f.key] ?? ''}
                onChange={e => setValues(v => ({ ...v, [f.key]: e.target.value }))}
              />
            </div>
          ))}
          {err && <p role="alert" className="text-xs text-red-400 flex items-start gap-1.5"><AlertCircle size={12} className="mt-0.5 shrink-0" /> {err}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} className="h-11 px-3 text-sm text-zinc-400 hover:text-white">Annuler</button>
            <button type="submit" disabled={!ready || busy} className="h-11 px-4 rounded bg-amber-500 hover:bg-amber-400 text-black text-sm font-medium disabled:opacity-40 flex items-center gap-2">
              {busy && <Loader2 size={14} className="animate-spin" />} Tester et relier
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
