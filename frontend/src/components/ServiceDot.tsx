import { ServiceState } from '../api'

const DOT: Record<ServiceState, { label: string; dot: string; text: string }> = {
  ok: { label: 'OK', dot: 'bg-emerald-400', text: 'text-emerald-400' },
  warn: { label: 'À surveiller', dot: 'bg-amber-400', text: 'text-amber-400' },
  ko: { label: 'En panne', dot: 'bg-red-400', text: 'text-red-400' },
  off: { label: 'À l\'arrêt', dot: 'bg-zinc-600', text: 'text-zinc-500' },
}

// État d'un service (le même que dans la Vue d'ensemble), en pastille + libellé.
// Le détail du contrôle est dans l'infobulle.
export default function ServiceDot({ service }: { service?: { state: ServiceState; detail: string } }) {
  if (!service) return null
  const d = DOT[service.state]
  return (
    <span title={service.detail} className={`flex items-center gap-1.5 text-xs shrink-0 ${d.text}`}>
      <span className={`w-2 h-2 rounded-full ${d.dot}`} aria-hidden />
      <span className="hidden sm:inline">{d.label}</span>
      <span className="sr-only sm:hidden">{d.label}</span>
    </span>
  )
}
