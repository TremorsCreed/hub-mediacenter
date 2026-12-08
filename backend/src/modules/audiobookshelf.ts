import { db } from '../db'
import { registerModule, readModule, readProfileConfig, type ModuleDef } from './registry'

// ── Module Audiobookshelf ────────────────────────────────────────────────────
// Livres audio d'un serveur Audiobookshelf. Le module ne demande que l'adresse du
// serveur : Audiobookshelf délivre une clé d'API PAR UTILISATEUR, donc chaque profil du
// Hub apporte la sienne. Un profil ne voit ainsi que ce que son compte a le droit de
// voir, et retrouve ses écoutes dans l'app officielle. Les clés ne quittent jamais le
// backend : couvertures et flux audio sont relayés par le Hub.

export interface AbsConfig { url: string; api_key: string }

export class AbsError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

function explain(status: number): string {
  if (status === 401 || status === 403) return 'Clé refusée par Audiobookshelf.'
  if (status === 404) return 'Introuvable sur Audiobookshelf.'
  return `Audiobookshelf a répondu ${status}.`
}

export async function absFetch(cfg: AbsConfig, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<Response> {
  try {
    return await fetch(`${cfg.url}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        ...(cfg.api_key ? { Authorization: `Bearer ${cfg.api_key}` } : {}),
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(init.timeoutMs ?? 15000) as any,
    })
  } catch (e: any) {
    throw new AbsError(502, `Audiobookshelf injoignable (${String(e?.cause?.code ?? e?.name ?? e).slice(0, 60)}).`)
  }
}

export async function absJson<T = any>(cfg: AbsConfig, path: string, init?: Parameters<typeof absFetch>[2]): Promise<T> {
  const r = await absFetch(cfg, path, init)
  if (!r.ok) throw new AbsError(r.status, explain(r.status))
  const text = await r.text()
  try { return (text ? JSON.parse(text) : {}) as T } catch { throw new AbsError(502, 'Réponse illisible : l\'adresse est-elle bien celle d\'Audiobookshelf ?') }
}

// Adresse du serveur, ou null si le module est éteint ou sans adresse.
export async function absUrl(): Promise<string | null> {
  const m = await readModule('audiobookshelf')
  return m.enabled && m.config.url ? m.config.url : null
}

// Configuration d'un profil : l'adresse du module + SA clé. null si le profil n'est pas relié.
export async function absConfigFor(userId: number | null): Promise<AbsConfig | null> {
  const url = await absUrl()
  if (!url || userId == null) return null
  const p = await readProfileConfig('audiobookshelf', userId)
  return p.api_key ? { url, api_key: p.api_key } : null
}

// Une clé quelconque, pour ce qui n'est rattaché à aucun profil (les couvertures).
export async function absAnyConfig(): Promise<AbsConfig | null> {
  const url = await absUrl()
  if (!url) return null
  const { rows } = await db.execute({ sql: 'SELECT config FROM module_profile_config WHERE module_id = ? ORDER BY user_id', args: ['audiobookshelf'] })
  for (const r of rows as any[]) {
    try { const k = JSON.parse(String(r.config || '{}')).api_key; if (k) return { url, api_key: k } } catch { /* ligne illisible */ }
  }
  return null
}

export const audiobookshelfModule: ModuleDef = {
  id: 'audiobookshelf',
  label: 'Audiobookshelf',
  product: { name: 'Audiobookshelf', url: 'https://www.audiobookshelf.org', logo: '/logos/audiobookshelf.svg' },
  description: 'Livres audio d\'un serveur Audiobookshelf, avec reprise par profil.',
  family: 'audiobooks',
  icon: 'headphones',
  route: '/catalog/audiobookshelf',
  fields: [
    { key: 'url', label: 'Adresse du serveur', type: 'url', placeholder: 'http://192.168.1.15:13378', required: true },
  ],
  profileFields: [
    { key: 'api_key', label: 'Clé d\'API', type: 'secret', required: true },
  ],
  profileHelp: 'Audiobookshelf délivre une clé par utilisateur (Réglages, Clés d\'API, Ajouter, « Agir au nom de l\'utilisateur »). Un profil relié voit les livres de son compte et retrouve ses écoutes dans l\'app officielle. Un profil sans clé n\'a pas accès aux livres audio.',
  // Le serveur répond-il, et est-ce bien un Audiobookshelf ? (/status est public.)
  test: async (config) => {
    try {
      const st = await absJson<any>({ url: config.url, api_key: '' }, '/status', { timeoutMs: 8000 })
      if (st.app !== 'audiobookshelf') return { ok: false, detail: 'Cette adresse répond, mais ce n\'est pas un serveur Audiobookshelf.' }
      const { rows } = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM module_profile_config WHERE module_id = ?', args: ['audiobookshelf'] })
      const n = Number((rows[0] as any)?.n ?? 0)
      return { ok: true, detail: `Audiobookshelf ${st.serverVersion ?? ''} · ${n} profil${n > 1 ? 's' : ''} relié${n > 1 ? 's' : ''}`.replace('  ', ' ') }
    } catch (e: any) {
      return { ok: false, detail: String(e?.message ?? e).slice(0, 200) }
    }
  },
  // La clé d'un profil : acceptée par le serveur, et pour quel compte ?
  testProfile: async (config, own) => {
    try {
      const me = await absJson<any>({ url: config.url, api_key: own.api_key }, '/api/me', { timeoutMs: 10000 })
      return { ok: true, detail: `Compte ${me.username ?? '?'}`, account: String(me.username ?? '') }
    } catch (e: any) {
      return { ok: false, detail: String(e?.message ?? e).slice(0, 200) }
    }
  },
}

registerModule(audiobookshelfModule)
