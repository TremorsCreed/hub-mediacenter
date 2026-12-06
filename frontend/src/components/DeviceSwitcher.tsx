import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, MonitorPlay } from 'lucide-react'
import type { Device } from '../api'
import { usePersistentDevice } from '../usePersistentDevice'

// Sélecteur du lecteur cible, unique pour tout le Hub : il vit dans la barre « lecture en
// cours » (panneau de droite ou barre du bas) et toutes les pages lancent sur ce lecteur.
// Le choix est mémorisé dans le navigateur (usePersistentDevice) et diffusé aux pages.
interface Props {
  devices: Device[]          // cibles de lecture (déjà filtrées par playbackTargets)
  placement: 'down' | 'up'   // sens d'ouverture de la liste
  full?: boolean             // pleine largeur (panneau de droite)
}

export default function DeviceSwitcher({ devices, placement, full = false }: Props) {
  const { deviceId, setDeviceId, reconcile } = usePersistentDevice()
  const [open, setOpen] = useState(false)
  const btnRef = useRef<HTMLButtonElement>(null)

  // Le lecteur mémorisé n'existe plus : on retombe sur un lecteur connecté.
  useEffect(() => { if (devices.length) reconcile(devices) }, [devices, reconcile])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); btnRef.current?.focus() } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  const current = devices.find(d => d.id === deviceId)
  const dot = (online: boolean) => (
    <span aria-hidden className={`w-2 h-2 rounded-full shrink-0 ${online ? 'bg-emerald-400' : 'bg-zinc-600'}`} />
  )

  return (
    <div className={`relative ${full ? 'w-full' : 'shrink-0'}`}>
      <button ref={btnRef} type="button" onClick={() => setOpen(o => !o)}
        aria-haspopup="listbox" aria-expanded={open}
        title="Lecteur sur lequel le Hub lance et pilote la lecture"
        className={`flex items-center gap-2 min-h-11 px-3 rounded-lg border text-sm transition-colors ${
          open ? 'border-amber-500/60 text-white' : 'border-zinc-700 text-zinc-200 hover:border-zinc-500'
        } ${full ? 'w-full' : 'max-w-52'}`}>
        <MonitorPlay size={15} className="text-zinc-400 shrink-0" />
        <span className="min-w-0 flex-1 text-left">
          {full && <span className="block text-[10px] text-zinc-500 leading-tight">Lecteur</span>}
          <span className="block truncate">{current?.name ?? 'Choisir un lecteur'}</span>
        </span>
        {current && dot(current.ws_connected)}
        <ChevronDown size={14} className={`text-zinc-500 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <>
          <div className="fixed inset-0 z-[105]" onClick={() => setOpen(false)} />
          <div role="listbox" aria-label="Lecteur"
            className={`absolute z-[106] ${placement === 'down' ? 'top-full mt-1' : 'bottom-full mb-2'} ${full ? 'left-0 right-0' : 'right-0 w-60'} bg-zinc-800 border border-zinc-700 rounded-lg shadow-xl py-1 max-h-80 overflow-y-auto`}>
            {devices.length === 0 && <div className="px-3 py-2 text-sm text-zinc-500">Aucun lecteur trouvé.</div>}
            {devices.map(d => {
              const sel = d.id === deviceId
              return (
                <button key={d.id} type="button" role="option" aria-selected={sel}
                  onClick={() => { setDeviceId(d.id); setOpen(false) }}
                  className={`w-full flex items-center gap-2 px-3 min-h-11 text-sm text-left transition-colors hover:bg-zinc-700/70 ${sel ? 'text-white' : 'text-zinc-300'}`}>
                  {dot(d.ws_connected)}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{d.name}</span>
                    {!d.ws_connected && <span className="block text-[10px] text-zinc-500">Hors ligne</span>}
                  </span>
                  {sel && <Check size={14} className="text-amber-400 shrink-0" />}
                </button>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
}
