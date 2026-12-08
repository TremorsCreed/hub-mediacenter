import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { AlertCircle, CheckCircle2, ChevronDown, Loader2, Save, Trash2, Zap, Compass, Radio, Film, Gamepad2, Joystick, Headphones, House, Puzzle } from 'lucide-react'
import { api, AdminModule, CATALOGS_CHANGED } from '../api'
import PoweredBy from '../components/PoweredBy'

const ICONS: Record<string, typeof Puzzle> = { compass: Compass, radio: Radio, film: Film, gamepad: Gamepad2, joystick: Joystick, headphones: Headphones, house: House }
const FAMILY: Record<string, string> = { video: 'Vidéo', live: 'TV en direct', music: 'Musique', games: 'Jeux', audiobooks: 'Livres audio', discovery: 'Découverte', home: 'Maison' }

const INPUT = 'w-full h-11 bg-zinc-800 border border-zinc-700 rounded px-3 text-sm focus:outline-none focus:border-zinc-500'
const BTN = 'flex items-center justify-center gap-1.5 h-11 px-3 text-sm rounded transition-colors disabled:opacity-40'

function Badge({ m }: { m: AdminModule }) {
  if (m.legacy) return <span className="text-[10px] uppercase tracking-wider text-zinc-500">Intégré</span>
  if (m.enabled && m.configured) return <span className="flex items-center gap-1 text-[10px] uppercase tracking-wider text-emerald-500"><CheckCircle2 size={10} /> Actif</span>
  if (m.configured) return <span className="text-[10px] uppercase tracking-wider text-zinc-400">Éteint</span>
  return <span className="text-[10px] uppercase tracking-wider text-zinc-600">À configurer</span>
}

function ModuleCard({ m, onChanged }: { m: AdminModule; onChanged: () => void }) {
  const Icon = ICONS[m.icon] ?? Puzzle
  const [open, setOpen] = useState(!m.legacy && !m.configured)
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<'test' | 'save' | 'toggle' | 'remove' | null>(null)
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)
  const [name, setName] = useState(m.label)
  const [nameNote, setNameNote] = useState<{ ok: boolean; text: string } | null>(null)
  const [naming, setNaming] = useState(false)
  useEffect(() => { setName(m.label) }, [m.label])
  const renamed = m.label !== m.default_label

  const saveName = async (value: string) => {
    setNaming(true); setNameNote(null)
    try {
      const r = await api.modules.setLabel(m.id, value)
      setNameNote({ ok: true, text: r.label === m.default_label ? "Nom d'origine rétabli." : `Le menu affiche maintenant « ${r.label} ».` })
      onChanged(); window.dispatchEvent(new Event(CATALOGS_CHANGED))
    } catch (e: any) { setNameNote({ ok: false, text: e.message || 'Renommage impossible.' }) }
    finally { setNaming(false) }
  }

  // Champs non secrets pré-remplis avec ce qui est enregistré ; un secret reste vide.
  useEffect(() => {
    const d: Record<string, string> = {}
    for (const f of m.fields) d[f.key] = f.type === 'secret' ? '' : String(m.config[f.key] ?? '')
    setDraft(d)
  }, [m])

  const dirty = m.fields.some(f => f.type === 'secret' ? !!draft[f.key]?.trim() : (draft[f.key] ?? '').trim() !== String(m.config[f.key] ?? ''))
  const filled = m.fields.filter(f => f.required).every(f => !!draft[f.key]?.trim() || (f.type === 'secret' && m.config[`has_${f.key}`] === true))

  const run = async (kind: 'test' | 'save' | 'toggle' | 'remove', fn: () => Promise<{ ok: boolean; text: string } | void>) => {
    setBusy(kind); setNote(null)
    try { const r = await fn(); if (r) setNote(r) }
    catch (e: any) { setNote({ ok: false, text: e.message || 'Action impossible.' }) }
    finally { setBusy(null) }
  }
  const changed = () => { onChanged(); window.dispatchEvent(new Event(CATALOGS_CHANGED)) }

  return (
    <div className={`bg-zinc-900 border rounded-lg ${m.enabled && m.configured ? 'border-emerald-900/60' : 'border-zinc-800'}`}>
      <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open} className="w-full min-h-11 px-4 py-2 flex items-center gap-3 text-left">
        <Icon size={18} className="text-amber-400 shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold">{m.label}</span>
          <span className="block text-[11px] text-zinc-500">{[FAMILY[m.family] ?? m.family, renamed ? m.default_label : null].filter(x => x && x !== m.label).join(' · ')}</span>
        </span>
        <Badge m={m} />
        <ChevronDown size={14} className={`text-zinc-500 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
      </button>

      {open && (
        <div className="px-4 pb-4 space-y-3">
          <p className="text-xs text-zinc-500">{m.description}</p>
          {m.product && <PoweredBy product={m.product} />}

          <div>
            <label htmlFor={`mod-${m.id}-name`} className="text-xs text-zinc-500 block mb-1">Nom dans le menu</label>
            <div className="flex gap-2">
              <input
                id={`mod-${m.id}-name`}
                className={INPUT}
                maxLength={30}
                autoComplete="off"
                value={name}
                placeholder={m.default_label}
                onChange={e => setName(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && name.trim() !== m.label) saveName(name) }}
              />
              <button disabled={naming || name.trim() === m.label} onClick={() => saveName(name)} className={`${BTN} bg-zinc-800 hover:bg-zinc-700 shrink-0`}>
                {naming ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />} Renommer
              </button>
              {renamed && (
                <button disabled={naming} onClick={() => saveName('')} title={`Revenir à « ${m.default_label} »`} className={`${BTN} border border-zinc-700 text-zinc-300 hover:text-white shrink-0`}>
                  D'origine
                </button>
              )}
            </div>
            {nameNote && <p role="status" className={`text-[11px] mt-1 ${nameNote.ok ? 'text-emerald-400' : 'text-red-400'}`}>{nameNote.text}</p>}
          </div>

          {m.legacy ? (
            <p className="text-xs text-zinc-500">
              Ce catalogue fait partie du Hub depuis l'origine.{' '}
              {m.settings_link
                ? <>Sa connexion se règle dans <Link to={m.settings_link} className="text-amber-400 hover:underline">Identifiants</Link>.</>
                : 'Il n\'a pas de réglage ici.'}
            </p>
          ) : (
            <>
              {m.fields.map(f => (
                <div key={f.key}>
                  <label htmlFor={`mod-${m.id}-${f.key}`} className="text-xs text-zinc-500 block mb-1">{f.label}</label>
                  <input
                    id={`mod-${m.id}-${f.key}`}
                    type={f.type === 'secret' ? 'password' : 'text'}
                    autoComplete="off"
                    className={INPUT}
                    value={draft[f.key] ?? ''}
                    onChange={e => setDraft(d => ({ ...d, [f.key]: e.target.value }))}
                    placeholder={f.type === 'secret' && m.config[`has_${f.key}`] === true ? 'Enregistré (laisser vide pour le garder)' : (f.placeholder ?? '')}
                  />
                  {f.help && <p className="text-[11px] text-zinc-600 mt-1">{f.help}</p>}
                </div>
              ))}

              {note && (
                <div role="status" className={`text-xs rounded px-2 py-1.5 flex items-start gap-1.5 ${note.ok ? 'bg-emerald-950/40 text-emerald-300 border border-emerald-900/50' : 'bg-red-950/30 text-red-300 border border-red-900/40'}`}>
                  {note.ok ? <CheckCircle2 size={12} className="mt-0.5 shrink-0" /> : <AlertCircle size={12} className="mt-0.5 shrink-0" />}
                  <span>{note.text}</span>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                {m.testable && (
                  <button disabled={busy !== null || !filled} onClick={() => run('test', async () => { const r = await api.modules.test(m.id, draft); return { ok: r.ok, text: r.ok && dirty ? `${r.detail}. Pense à enregistrer.` : r.detail } })} className={`${BTN} bg-zinc-800 hover:bg-zinc-700`}>
                    {busy === 'test' ? <Loader2 size={13} className="animate-spin" /> : <Zap size={13} />} Tester
                  </button>
                )}
                <button disabled={busy !== null || !dirty || !filled} onClick={() => run('save', async () => { await api.modules.save(m.id, draft); changed(); return { ok: true, text: 'Enregistré.' } })} className={`${BTN} bg-amber-500 hover:bg-amber-400 text-black disabled:bg-zinc-700 disabled:text-zinc-400`}>
                  {busy === 'save' ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />} Enregistrer
                </button>
                {m.configured && (
                  <button disabled={busy !== null} onClick={() => run('toggle', async () => { await api.modules.setEnabled(m.id, !m.enabled); changed() })} className={`${BTN} border border-zinc-700 text-zinc-300 hover:text-white`}>
                    {m.enabled ? 'Éteindre' : 'Allumer'}
                  </button>
                )}
                {m.configured && (
                  <button
                    disabled={busy !== null}
                    aria-label={`Oublier les réglages de ${m.label}`}
                    title="Oublier les réglages"
                    onClick={() => { if (confirm(m.profile_fields.length > 0 ? `Oublier les réglages de ${m.label}, clés des profils comprises ?` : `Oublier les réglages de ${m.label} ? Le catalogue disparaîtra du menu.`)) run('remove', async () => { await api.modules.reset(m.id); changed() }) }}
                    className="ml-auto w-11 h-11 flex items-center justify-center text-zinc-600 hover:text-red-400 transition-colors disabled:opacity-40"
                  >
                    {busy === 'remove' ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                  </button>
                )}
              </div>

              {m.configured && m.profiles.length > 0 && (
                <div className="pt-3 mt-1 border-t border-zinc-800 space-y-1">
                  <h3 className="text-sm font-medium">Profils reliés</h3>
                  <p className="text-xs text-zinc-500">
                    {m.profiles.filter(p => p.configured).length === 0
                      ? "Aucun profil relié pour l'instant."
                      : m.profiles.filter(p => p.configured).map(p => p.account ? `${p.name} (${p.account})` : p.name).join(', ') + '.'}
                    {' '}Chaque profil se relie {m.profile_fields.length > 0 ? 'avec sa propre clé' : 'à son propre compte'} dans{' '}
                    <Link to="/admin/profiles" className="text-amber-400 hover:underline">Profils</Link>.
                  </p>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

// Admin > Modules : les sources de médias du Hub. Un module du registre apporte ses
// propres champs ; les catalogues d'origine y figurent en « intégré ».
export default function AdminModules() {
  const [mods, setMods] = useState<AdminModule[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const load = () => api.modules.admin().then(m => { setMods(m); setErr(null) }).catch(e => setErr(e.message))
  useEffect(() => { load() }, [])

  const own = (mods ?? []).filter(m => !m.legacy)
  const legacy = (mods ?? []).filter(m => m.legacy)

  return (
    <div className="space-y-4 max-w-3xl">
      <h1 className="text-2xl font-bold tracking-tight">Modules</h1>
      <p className="text-sm text-zinc-400">Chaque module ajoute un catalogue au Hub. Donne son adresse, teste, enregistre : il apparaît dans le menu.</p>
      {err && <div role="alert" className="text-xs rounded px-3 py-2 bg-red-950/30 text-red-300 border border-red-900/40 flex items-center gap-1.5"><AlertCircle size={13} /> {err}</div>}
      {!mods && !err && <p className="text-sm text-zinc-500">Chargement…</p>}

      {own.length > 0 && (
        <section className="space-y-3" aria-labelledby="mod-own">
          <h2 id="mod-own" className="text-xs uppercase tracking-wider text-zinc-500">À brancher</h2>
          {own.map(m => <ModuleCard key={m.id} m={m} onChanged={load} />)}
        </section>
      )}
      {legacy.length > 0 && (
        <section className="space-y-3" aria-labelledby="mod-legacy">
          <h2 id="mod-legacy" className="text-xs uppercase tracking-wider text-zinc-500">Intégrés au Hub</h2>
          {legacy.map(m => <ModuleCard key={m.id} m={m} onChanged={load} />)}
        </section>
      )}
    </div>
  )
}
