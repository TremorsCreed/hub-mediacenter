import { randomBytes } from 'crypto'
import { db } from '../db'

// ── Socle des modules ────────────────────────────────────────────────────────
// Un module = une source de médias que le Hub sait afficher et lancer. Il déclare
// son identité (menu), ses champs de connexion (formulaire généré dans Admin >
// Modules), un test de santé, et plus tard sa navigation et son lancement.
//
// Les catalogues d'origine (Découvrir, IPTV, Jellyfin, LaunchBox) sont inscrits
// ici en « legacy » : le registre connaît leur place dans le menu, mais leurs réglages
// et leur état vivent encore dans leur code d'origine. Ils migreront un par un.

export type ModuleFamily = 'video' | 'live' | 'music' | 'games' | 'audiobooks' | 'discovery' | 'home'
export type ModuleState = 'ok' | 'warn' | 'ko' | 'off'

export interface ModuleField {
  key: string
  label: string
  type: 'url' | 'text' | 'secret'
  placeholder?: string
  help?: string
  required?: boolean
}

export interface ModuleDef {
  id: string
  label: string
  description: string
  family: ModuleFamily
  icon: string            // nom d'icône connu de l'écran (lucide)
  route: string           // page du catalogue ; vide pour un module qui n'en a pas (pont, service)
  // Programme dont le module affiche le contenu (mention « Propulsé par » + logo).
  product?: { name: string; url: string; logo?: string }
  legacy?: boolean        // réglages et disponibilité encore gérés hors du registre
  settingsLink?: string   // où se règle un module legacy
  fields?: ModuleField[]
  // Champs propres à chaque profil du Hub (ex. une clé d'API par utilisateur).
  profileFields?: ModuleField[]
  profileHelp?: string
  // Essaie une configuration (celle en base, ou une saisie pas encore enregistrée).
  test?: (config: Record<string, string>) => Promise<{ ok: boolean; detail: string }>
  // Essaie les réglages d'un profil avant de les garder ; `account` = compte reconnu.
  // Module dont les profils se relient par un autre moyen que des champs (ex. code
  // d'appairage RomM) : qui est relié, pour le résumé de l'admin. account null = non relié.
  linkedProfiles?: () => Promise<{ user_id: number; name: string; account: string | null }[]>
  testProfile?: (config: Record<string, string>, own: Record<string, string>) => Promise<{ ok: boolean; detail: string; account?: string }>
}

const MODULES: ModuleDef[] = [
  { id: 'discover', label: 'Découvrir', description: 'Où un titre est disponible, via le compte Plex.', family: 'discovery', icon: 'compass', route: '/catalog/discover', product: { name: 'Plex', url: 'https://www.plex.tv', logo: '/logos/plex.svg' }, legacy: true, settingsLink: '/admin/credentials' },
  { id: 'iptv', label: 'IPTV', description: 'TV en direct, films et séries des sources IPTV.', family: 'live', icon: 'radio', route: '/catalog/iptv', legacy: true, settingsLink: '/admin/credentials' },
  { id: 'plex', label: 'Jellyfin', description: 'Films et séries de la bibliothèque Jellyfin.', family: 'video', icon: 'film', route: '/catalog/plex', product: { name: 'Jellyfin', url: 'https://jellyfin.org', logo: '/logos/jellyfin.svg' }, legacy: true, settingsLink: '/admin/credentials' },
  { id: 'launchbox', label: 'LaunchBox', description: 'Jeux du PC via LaunchBox.', family: 'games', icon: 'gamepad', route: '/catalog/launchbox', product: { name: 'LaunchBox', url: 'https://www.launchbox-app.com' }, legacy: true },
]

export function registerModule(def: ModuleDef): void {
  if (!MODULES.some(m => m.id === def.id)) MODULES.push(def)
}
export const listModules = (): ModuleDef[] => MODULES
export const getModule = (id: string): ModuleDef | undefined => MODULES.find(m => m.id === id)

// ── Réglages par module (table module_config) ────────────────────────────────

export async function initModules(): Promise<void> {
  await db.execute(`CREATE TABLE IF NOT EXISTS module_config (
    module_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    config TEXT NOT NULL DEFAULT '{}',
    updated_at BIGINT NOT NULL DEFAULT 0
  )`)
  await db.execute(`CREATE TABLE IF NOT EXISTS module_profile_config (
    module_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    updated_at BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (module_id, user_id)
  )`)
  await db.execute('ALTER TABLE module_config ADD COLUMN IF NOT EXISTS custom_label TEXT')
}

// Nom choisi par l'admin pour un module (sinon celui du programme). Vit à part des
// réglages : « Oublier les réglages » ne le touche pas, et il vaut aussi pour un legacy.
export async function readLabels(): Promise<Record<string, string>> {
  const { rows } = await db.execute("SELECT module_id, custom_label FROM module_config WHERE custom_label IS NOT NULL AND custom_label <> ''")
  const out: Record<string, string> = {}
  for (const r of rows as any[]) out[String(r.module_id)] = String(r.custom_label)
  return out
}
export async function setLabel(id: string, label: string | null): Promise<void> {
  await db.execute({
    sql: `INSERT INTO module_config (module_id, custom_label, updated_at) VALUES (?, ?, ?)
          ON CONFLICT (module_id) DO UPDATE SET custom_label = excluded.custom_label, updated_at = excluded.updated_at`,
    args: [id, label, Date.now()],
  })
}

// Réglages d'un module pour UN profil (vide si le profil n'a rien de particulier).
export async function readProfileConfig(id: string, userId: number): Promise<Record<string, string>> {
  const { rows } = await db.execute({ sql: 'SELECT config FROM module_profile_config WHERE module_id = ? AND user_id = ?', args: [id, userId] })
  if (!rows.length) return {}
  try { return JSON.parse(String((rows[0] as any).config || '{}')) } catch { return {} }
}
export async function writeProfileConfig(id: string, userId: number, config: Record<string, string> | null): Promise<void> {
  if (!config) { await db.execute({ sql: 'DELETE FROM module_profile_config WHERE module_id = ? AND user_id = ?', args: [id, userId] }); return }
  await db.execute({
    sql: `INSERT INTO module_profile_config (module_id, user_id, config, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (module_id, user_id) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at`,
    args: [id, userId, JSON.stringify(config), Date.now()],
  })
}

export interface StoredModule { enabled: boolean; config: Record<string, string> }

export async function readModule(id: string): Promise<StoredModule> {
  const { rows } = await db.execute({ sql: 'SELECT enabled, config FROM module_config WHERE module_id = ?', args: [id] })
  if (!rows.length) return { enabled: false, config: {} }
  let config: Record<string, string> = {}
  try { config = JSON.parse(String((rows[0] as any).config || '{}')) } catch { /* config illisible : vide */ }
  return { enabled: Number((rows[0] as any).enabled) === 1, config }
}

export async function writeModule(id: string, patch: Partial<StoredModule>): Promise<StoredModule> {
  const cur = await readModule(id)
  const next: StoredModule = { enabled: patch.enabled ?? cur.enabled, config: patch.config ?? cur.config }
  await db.execute({
    sql: `INSERT INTO module_config (module_id, enabled, config, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (module_id) DO UPDATE SET enabled = excluded.enabled, config = excluded.config, updated_at = excluded.updated_at`,
    args: [id, next.enabled ? 1 : 0, JSON.stringify(next.config), Date.now()],
  })
  return next
}

// Un module du registre est « prêt » quand tous ses champs obligatoires sont remplis.
export function isModuleConfigured(def: ModuleDef, config: Record<string, string>): boolean {
  return (def.fields ?? []).filter(f => f.required).every(f => !!config[f.key]?.trim())
}

// Fusionne une saisie avec la configuration en base : un champ secret laissé vide
// garde la valeur enregistrée (l'écran ne la reçoit jamais).
export function mergeConfig(def: ModuleDef, stored: Record<string, string>, input: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const f of def.fields ?? []) {
    const raw = typeof input[f.key] === 'string' ? (input[f.key] as string).trim() : undefined
    if (f.type === 'secret') out[f.key] = raw || stored[f.key] || ''
    else out[f.key] = raw !== undefined ? raw : (stored[f.key] ?? '')
    if (f.type === 'url') out[f.key] = out[f.key].replace(/\/+$/, '')
  }
  return out
}

// Vue sans secrets pour l'écran : la valeur d'un secret devient un drapeau has_<clé>.
export function publicConfig(def: ModuleDef, config: Record<string, string>): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {}
  for (const f of def.fields ?? []) {
    if (f.type === 'secret') out[`has_${f.key}`] = !!config[f.key]
    else out[f.key] = config[f.key] ?? ''
  }
  return out
}

// Secret du Hub pour signer les adresses de flux (lecteurs qui ne savent pas envoyer
// d'en-tête : balise audio du navigateur, VLC sur la TV). Persisté pour qu'un
// redéploiement ne coupe pas une écoute en cours.
let streamSecret: string | null = null
export async function getStreamSecret(): Promise<string> {
  if (streamSecret) return streamSecret
  const core = await readModule('_core')
  if (core.config.stream_secret) return (streamSecret = core.config.stream_secret)
  const secret = randomBytes(32).toString('hex')
  await writeModule('_core', { config: { ...core.config, stream_secret: secret } })
  return (streamSecret = secret)
}
