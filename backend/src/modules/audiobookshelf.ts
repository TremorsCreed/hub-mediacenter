import { registerModule, readModule, type ModuleDef } from './registry'

// ── Module Audiobookshelf ────────────────────────────────────────────────────
// Livres audio d'un serveur Audiobookshelf. Authentification par jeton d'API
// (en-tête Authorization: Bearer). Le jeton ne quitte jamais le backend : les
// couvertures et les flux audio sont relayés par le Hub.

export interface AbsConfig { url: string; api_key: string }

export class AbsError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

function explain(status: number): string {
  if (status === 401 || status === 403) return 'Jeton refusé par Audiobookshelf.'
  if (status === 404) return 'Introuvable sur Audiobookshelf.'
  return `Audiobookshelf a répondu ${status}.`
}

export async function absFetch(cfg: AbsConfig, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<Response> {
  let r: Response
  try {
    r = await fetch(`${cfg.url}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${cfg.api_key}`,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(init.timeoutMs ?? 15000) as any,
    })
  } catch (e: any) {
    throw new AbsError(502, `Audiobookshelf injoignable (${String(e?.cause?.code ?? e?.name ?? e).slice(0, 60)}).`)
  }
  return r
}

export async function absJson<T = any>(cfg: AbsConfig, path: string, init?: Parameters<typeof absFetch>[2]): Promise<T> {
  const r = await absFetch(cfg, path, init)
  if (!r.ok) throw new AbsError(r.status, explain(r.status))
  const text = await r.text()
  try { return (text ? JSON.parse(text) : {}) as T } catch { throw new AbsError(502, 'Réponse illisible : l\'adresse est-elle bien celle d\'Audiobookshelf ?') }
}

// Configuration en service, ou null si le module est éteint ou incomplet.
export async function absConfig(): Promise<AbsConfig | null> {
  const m = await readModule('audiobookshelf')
  if (!m.enabled || !m.config.url || !m.config.api_key) return null
  return { url: m.config.url, api_key: m.config.api_key }
}

export const audiobookshelfModule: ModuleDef = {
  id: 'audiobookshelf',
  label: 'Livres audio',
  description: 'Livres audio d\'un serveur Audiobookshelf, avec reprise par profil.',
  family: 'audiobooks',
  icon: 'headphones',
  route: '/catalog/audiobookshelf',
  fields: [
    { key: 'url', label: 'Adresse du serveur', type: 'url', placeholder: 'http://192.168.1.15:13378', required: true },
    { key: 'api_key', label: 'Jeton d\'API', type: 'secret', required: true, help: 'Dans Audiobookshelf : Réglages, Utilisateurs, ton compte, puis le jeton d\'API.' },
  ],
  test: async (config) => {
    const cfg = { url: config.url, api_key: config.api_key }
    try {
      const me = await absJson<any>(cfg, '/api/me', { timeoutMs: 10000 })
      const libs = await absJson<any>(cfg, '/api/libraries', { timeoutMs: 10000 })
      const books = (libs.libraries ?? []).filter((l: any) => l.mediaType === 'book')
      return { ok: true, detail: `Connecté en tant que ${me.username ?? '?'} · ${books.length} bibliothèque${books.length > 1 ? 's' : ''} de livres` }
    } catch (e: any) {
      return { ok: false, detail: String(e?.message ?? e).slice(0, 200) }
    }
  },
}

registerModule(audiobookshelfModule)
