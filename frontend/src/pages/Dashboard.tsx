import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, AdminHealth, Device, PlaybackState, ServiceState } from '../api'
import { Wifi, Circle, CheckCircle2, AlertTriangle, XCircle, MinusCircle, ChevronRight } from 'lucide-react'
import PlaybackControls from '../components/PlaybackControls'

// Vue d'ensemble de l'admin : l'état de santé du Hub d'abord (services, « Pour toi »,
// version déployée), puis ce qui joue en ce moment. La liste complète des appareils
// vit dans Admin > Appareils.

const STATE: Record<ServiceState, { label: string; cls: string; Icon: typeof CheckCircle2 }> = {
  ok: { label: 'OK', cls: 'text-emerald-400', Icon: CheckCircle2 },
  warn: { label: 'À surveiller', cls: 'text-amber-400', Icon: AlertTriangle },
  ko: { label: 'En panne', cls: 'text-red-400', Icon: XCircle },
  off: { label: 'Non configuré', cls: 'text-zinc-500', Icon: MinusCircle },
}

const RECO_LABEL: Record<string, string> = { ready: 'Prêt', computing: 'Calcul en cours', empty: 'Pas assez d\'historique', error: 'Erreur' }

function ago(ts: number, now: number): string {
  const s = Math.max(0, Math.round((now - ts) / 1000))
  if (s < 90) return "à l'instant"
  if (s < 3600) return `il y a ${Math.round(s / 60)} min`
  if (s < 86400) return `il y a ${Math.round(s / 3600)} h`
  return `il y a ${Math.round(s / 86400)} j`
}

function statusColor(status: string) {
  if (status === 'playing') return 'text-green-400'
  if (status === 'paused') return 'text-yellow-400'
  return 'text-zinc-600'
}

export default function Dashboard() {
  const [devices, setDevices] = useState<Device[]>([])
  const [states, setStates] = useState<PlaybackState[]>([])
  const [health, setHealth] = useState<AdminHealth | null>(null)
  const [healthErr, setHealthErr] = useState<string | null>(null)

  useEffect(() => {
    const load = async () => {
      const [d, s] = await Promise.all([api.devices.list(), api.state.all()])
      setDevices(d)
      setStates(s)
    }
    const loadHealth = () => api.admin.health().then(h => { setHealth(h); setHealthErr(null) }).catch(e => setHealthErr(e?.message || 'État indisponible'))
    load().catch(() => {})
    loadHealth()
    const t = setInterval(() => load().catch(() => {}), 5000)
    const th = setInterval(loadHealth, 30000)
    return () => { clearInterval(t); clearInterval(th) }
  }, [])

  const stateByDevice = Object.fromEntries(states.map(s => [s.device_id, s]))
  const online = devices.filter(d => d.ws_connected)
  const playing = states.filter(s => s.status === 'playing').length
  const problems = health ? health.services.filter(s => s.state === 'ko' || s.state === 'warn').length : 0
  const now = health?.now ?? Date.now()

  return (
    <div className="space-y-6 max-w-4xl">
      <h1 className="text-2xl font-bold tracking-tight">Vue d'ensemble</h1>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          { label: 'Services à surveiller', value: health ? problems : '…', warn: problems > 0 },
          { label: 'Appareils connectés', value: `${online.length} / ${devices.length}`, warn: false },
          { label: 'En lecture', value: playing, warn: false },
          {
            label: 'Version déployée',
            value: health?.build.buildTime ? new Date(health.build.buildTime).toLocaleString('fr-CH', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '…',
            warn: false,
          },
        ].map(({ label, value, warn }) => (
          <div key={label} className="bg-zinc-900 rounded-lg p-4 border border-zinc-800">
            <div className={`text-xl font-bold ${warn ? 'text-amber-400' : ''}`}>{value}</div>
            <div className="text-sm text-zinc-500 mt-1">{label}</div>
          </div>
        ))}
      </div>

      <section aria-labelledby="h-services">
        <h2 id="h-services" className="text-sm font-medium text-zinc-400 uppercase tracking-wider mb-3">Services</h2>
        {healthErr && <p role="alert" className="text-sm text-red-400">{healthErr}</p>}
        {!health && !healthErr && <p className="text-sm text-zinc-600">Vérification en cours…</p>}
        {health && (
          <ul className="bg-zinc-900 border border-zinc-800 rounded-lg divide-y divide-zinc-800">
            {health.services.map(s => {
              const st = STATE[s.state]
              const row = (
                <>
                  <st.Icon size={16} className={`shrink-0 ${st.cls}`} aria-hidden />
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium text-zinc-100">{s.label}</div>
                    <div className="text-xs text-zinc-500 break-words">
                      {s.detail}{s.at ? ` · dernière mise à jour ${ago(s.at, now)}` : ''}
                    </div>
                  </div>
                  <span className={`text-xs shrink-0 ${st.cls}`}>{st.label}</span>
                  {s.link && <ChevronRight size={14} className="text-zinc-600 shrink-0" aria-hidden />}
                </>
              )
              return (
                <li key={s.key}>
                  {s.link
                    ? <Link to={s.link} className="flex items-center gap-3 px-4 py-3 min-h-11 hover:bg-zinc-800/50 transition-colors">{row}</Link>
                    : <div className="flex items-center gap-3 px-4 py-3 min-h-11">{row}</div>}
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {health && (
        <section aria-labelledby="h-reco">
          <h2 id="h-reco" className="text-sm font-medium text-zinc-400 uppercase tracking-wider mb-3">« Pour toi » par profil</h2>
          <ul className="bg-zinc-900 border border-zinc-800 rounded-lg divide-y divide-zinc-800">
            {health.reco.map(r => (
              <li key={r.user_id} className="flex items-center gap-3 px-4 py-2.5">
                <span className="text-sm text-zinc-100 w-24 shrink-0 truncate">{r.name}</span>
                <span className="text-xs text-zinc-500 flex-1 min-w-0 truncate">
                  {r.lectures ? `${r.lectures.toLocaleString('fr-CH')} lectures` : 'Aucun historique'}
                  {r.error ? ` · ${r.error}` : ''}
                </span>
                <span className={`text-xs shrink-0 ${r.status === 'error' ? 'text-red-400' : r.status === 'ready' ? 'text-emerald-400' : 'text-zinc-500'}`}>
                  {r.status ? RECO_LABEL[r.status] ?? r.status : 'Jamais calculé'}
                  {r.status === 'ready' && r.computed_at ? `, ${ago(r.computed_at, now)}` : ''}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section aria-labelledby="h-devices">
        <div className="flex items-baseline justify-between mb-3">
          <h2 id="h-devices" className="text-sm font-medium text-zinc-400 uppercase tracking-wider">Appareils connectés</h2>
          <Link to="/admin/devices" className="text-xs text-amber-400 hover:underline">
            Tous les appareils{health?.devices.stale ? ` (${health.devices.stale} inactif${health.devices.stale > 1 ? 's' : ''})` : ''}
          </Link>
        </div>
        <div className="space-y-2">
          {online.length === 0 && (
            <p className="text-sm text-zinc-600">Aucun appareil connecté. Installe l'agent du Hub depuis Appareils.</p>
          )}
          {online.map(d => {
            const state = stateByDevice[d.id]
            const active = state && state.status !== 'stopped'
            return (
              <div key={d.id} className="flex items-center justify-between gap-3 flex-wrap bg-zinc-900 rounded-lg px-4 py-3 border border-zinc-800">
                <div className="flex items-center gap-3 min-w-0">
                  <Wifi size={15} className="text-green-400 shrink-0" aria-hidden />
                  <div className="min-w-0">
                    <div className="text-sm font-medium truncate">{d.name}</div>
                    <div className="text-xs text-zinc-500">{d.platform} {d.ip ? `· ${d.ip}` : ''}</div>
                  </div>
                </div>
                <div className="flex items-center gap-3 text-sm min-w-0">
                  {active ? (
                    <div className="flex items-center gap-2 min-w-0">
                      <Circle size={7} role="img" aria-label={state.status === 'playing' ? 'En lecture' : 'En pause'} className={`fill-current shrink-0 ${statusColor(state.status)}`} />
                      <span className="text-zinc-300 truncate max-w-[200px]">{state.title ?? (state.status === 'playing' ? 'En lecture' : 'En pause')}</span>
                      <span className="text-zinc-600 text-xs shrink-0">{state.app}</span>
                    </div>
                  ) : (
                    <span className="text-zinc-600 text-xs">Au repos</span>
                  )}
                  <PlaybackControls deviceId={d.id} compact />
                </div>
              </div>
            )
          })}
        </div>
      </section>
    </div>
  )
}
