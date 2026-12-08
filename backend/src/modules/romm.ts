import { db } from '../db'
import { registerModule, readModule, writeModule, isModuleConfigured, type ModuleDef } from './registry'

// ── Module RomM ──────────────────────────────────────────────────────────────
// Bibliothèque de jeux rétro d'un serveur RomM, lancée dans FrontStation. Le module
// ne demande que l'adresse du serveur : chaque profil du Hub s'associe ensuite à SON
// compte RomM par un code (Admin > Profils), le Hub ne voit jamais de mot de passe.
//
// L'identifiant reste « games » : c'est lui qui porte la page /catalog/games, les routes
// /api/games et le réglage des catalogues masqués.
export const ROMM_MODULE_ID = 'games'

// Adresse d'avant le passage en module (variable de la stack), reprise une seule fois.
const LEGACY_URL = (process.env.ROMM_URL || 'https://romm.tremors.tech').replace(/\/+$/, '')

// Adresse du serveur, ou null si le module est éteint ou sans adresse.
export async function rommUrl(): Promise<string | null> {
  const m = await readModule(ROMM_MODULE_ID)
  return m.enabled && m.config.url ? m.config.url : null
}

export const rommModule: ModuleDef = {
  id: ROMM_MODULE_ID,
  label: 'RomM',
  description: 'Jeux rétro d\'un serveur RomM, lancés dans FrontStation sur un appareil. Chaque profil s\'associe à son compte RomM par un code, dans Profils.',
  family: 'games',
  icon: 'joystick',
  route: '/catalog/games',
  product: { name: 'RomM', url: 'https://romm.app', logo: '/logos/romm.svg' },
  fields: [
    { key: 'url', label: 'Adresse du serveur', type: 'url', placeholder: 'https://romm.exemple.ch', required: true },
  ],
  // Le serveur répond-il, et est-ce bien un RomM ? (/api/heartbeat est public.)
  test: async (config) => {
    try {
      const r = await fetch(`${config.url}/api/heartbeat`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) as any })
      if (!r.ok) return { ok: false, detail: `Le serveur a répondu ${r.status}.` }
      const j: any = await r.json().catch(() => null)
      const version = j?.SYSTEM?.VERSION
      if (!version) return { ok: false, detail: 'Cette adresse répond, mais ce n\'est pas un serveur RomM.' }
      const { rows } = await db.execute('SELECT COUNT(*) AS n FROM romm_accounts')
      const n = Number((rows[0] as any)?.n ?? 0)
      return { ok: true, detail: `RomM ${version} · ${n} profil${n > 1 ? 's' : ''} associé${n > 1 ? 's' : ''}` }
    } catch (e: any) {
      return { ok: false, detail: e?.name === 'TimeoutError' ? 'Le serveur ne répond pas (délai dépassé).' : 'Serveur injoignable.' }
    }
  },
  linkedProfiles: async () => {
    const { rows } = await db.execute('SELECT u.id, u.name, a.romm_username FROM users u LEFT JOIN romm_accounts a ON a.user_id = u.id ORDER BY u.name')
    return (rows as any[]).map(r => ({ user_id: Number(r.id), name: String(r.name), account: r.romm_username ? String(r.romm_username) : null }))
  },
}

registerModule(rommModule)

// Premier démarrage après le passage en module : on reprend l'adresse d'avant et on
// laisse le catalogue allumé, pour que rien ne change à l'écran. Fait une seule fois
// (marque dans `_core`), afin qu'un « Oublier les réglages » ne soit pas défait au
// redémarrage suivant.
export async function initRomm(): Promise<void> {
  const core = await readModule('_core')
  if (core.config.romm_seeded) return
  const cur = await readModule(ROMM_MODULE_ID)
  if (!isModuleConfigured(rommModule, cur.config)) await writeModule(ROMM_MODULE_ID, { enabled: true, config: { url: LEGACY_URL } })
  await writeModule('_core', { config: { ...(await readModule('_core')).config, romm_seeded: '1' } })
}
