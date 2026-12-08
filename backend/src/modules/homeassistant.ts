import { registerModule, readModule, type ModuleDef } from './registry'

// ── Module Home Assistant ────────────────────────────────────────────────────
// Pas un catalogue : un pont vers la maison. Première utilité, les enceintes Echo
// (intégration Alexa Media Player de Home Assistant), à qui le Hub fait « dire »
// une phrase pour lancer une skill Alexa. Le jeton ne sort jamais du serveur.
export const HA_MODULE_ID = 'homeassistant'

export interface HaConfig { url: string; token: string; skill_name: string }

export class HaError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

export async function haConfig(): Promise<HaConfig | null> {
  const m = await readModule(HA_MODULE_ID)
  if (!m.enabled || !m.config.url || !m.config.token) return null
  return { url: m.config.url, token: m.config.token, skill_name: m.config.skill_name?.trim() || 'livre audio' }
}

async function haFetch(cfg: { url: string; token: string }, path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<Response> {
  let r: Response
  try {
    r = await fetch(`${cfg.url}${path}`, {
      method: init.method ?? 'GET',
      headers: { Authorization: `Bearer ${cfg.token}`, ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(init.timeoutMs ?? 10000) as any,
    })
  } catch (e: any) {
    throw new HaError(502, e?.name === 'TimeoutError' ? 'Home Assistant ne répond pas (délai dépassé).' : 'Home Assistant injoignable.')
  }
  if (r.status === 401 || r.status === 403) throw new HaError(502, 'Jeton refusé par Home Assistant.')
  if (!r.ok) throw new HaError(502, `Home Assistant a répondu ${r.status}.`)
  return r
}

export interface HaPlayer { entity_id: string; name: string; state: string; online: boolean }

// Enceintes et écrans Alexa connus de Home Assistant (intégration alexa_media).
// Les applis Alexa de téléphone ou de PC et « This Device » sont écartées.
export async function haEchoPlayers(cfg: { url: string; token: string }): Promise<HaPlayer[]> {
  const tpl = "{{ integration_entities('alexa_media') | select('match', 'media_player\\.') | list | tojson }}"
  const ids: string[] = JSON.parse(await (await haFetch(cfg, '/api/template', { method: 'POST', body: { template: tpl } })).text())
  if (!ids.length) return []
  const states = (await (await haFetch(cfg, '/api/states')).json()) as any[]
  const wanted = new Set(ids)
  return states
    .filter(s => wanted.has(s.entity_id))
    .map(s => ({ entity_id: String(s.entity_id), name: String(s.attributes?.friendly_name ?? s.entity_id), state: String(s.state), online: s.state !== 'unavailable' && s.state !== 'unknown' }))
    .filter(p => !/alexa app|this device/i.test(p.name))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name, 'fr'))
}

// Fait exécuter une phrase par un Echo, comme si on la lui disait.
export async function haSay(cfg: HaConfig, entityId: string, phrase: string): Promise<void> {
  await haFetch(cfg, '/api/services/media_player/play_media', {
    method: 'POST',
    body: { entity_id: entityId, media_content_type: 'custom', media_content_id: phrase },
  })
}

export const homeAssistantModule: ModuleDef = {
  id: HA_MODULE_ID,
  label: 'Home Assistant',
  description: 'Pont vers la maison. Pour l\'instant : envoyer un livre audio sur une enceinte Echo, par la skill Alexa « livre audio ».',
  family: 'home',
  icon: 'house',
  route: '',
  product: { name: 'Home Assistant', url: 'https://www.home-assistant.io', logo: '/logos/home-assistant.svg' },
  fields: [
    { key: 'url', label: 'Adresse de Home Assistant', type: 'url', placeholder: 'http://192.168.1.130:8123', required: true },
    { key: 'token', label: 'Jeton d\'accès longue durée', type: 'secret', required: true, help: 'Dans Home Assistant : ton profil, onglet Sécurité, « Jetons d\'accès longue durée ».' },
    { key: 'skill_name', label: 'Nom de la skill Alexa de livres audio', type: 'text', placeholder: 'livre audio', help: 'Le nom qu\'on dit après « Alexa, demande à… ». Vide = « livre audio ».' },
  ],
  test: async (config) => {
    try {
      const cfg = { url: config.url, token: config.token }
      const ping: any = await (await haFetch(cfg, '/api/')).json().catch(() => null)
      if (!ping?.message) return { ok: false, detail: 'Cette adresse répond, mais ce n\'est pas Home Assistant.' }
      const players = await haEchoPlayers(cfg)
      const on = players.filter(p => p.online).length
      return players.length
        ? { ok: true, detail: `Home Assistant joint · ${players.length} appareil${players.length > 1 ? 's' : ''} Alexa, dont ${on} en ligne` }
        : { ok: true, detail: 'Home Assistant joint, mais aucun appareil Alexa : l\'intégration Alexa Media Player est-elle installée ?' }
    } catch (e: any) {
      return { ok: false, detail: String(e?.message ?? e).slice(0, 200) }
    }
  },
}

registerModule(homeAssistantModule)
