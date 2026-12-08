import { db } from './db'

// Clés de l'app API Trakt. Chaque profil a les siennes (table trakt_apps, saisies
// depuis le bouton Trakt du profil). Repli : credential « trakt_app » puis
// TRAKT_CLIENT_ID / TRAKT_CLIENT_SECRET de l'environnement.

export interface TraktAppConfig { client_id: string; client_secret: string }

export async function traktGlobalApp(): Promise<TraktAppConfig | null> {
  const { rows } = await db.execute("SELECT data FROM credentials WHERE type = 'trakt_app' ORDER BY id LIMIT 1")
  if (rows.length) {
    const data = JSON.parse((rows[0] as any).data as string)
    if (data.client_id && data.client_secret) return { client_id: data.client_id, client_secret: data.client_secret }
  }
  const id = process.env.TRAKT_CLIENT_ID, secret = process.env.TRAKT_CLIENT_SECRET
  if (id && secret) return { client_id: id, client_secret: secret }
  return null
}

export async function traktUserApp(userId: number): Promise<TraktAppConfig | null> {
  const { rows } = await db.execute({ sql: 'SELECT client_id, client_secret FROM trakt_apps WHERE user_id = ?', args: [userId] })
  const r: any = rows[0]
  return r?.client_id && r?.client_secret ? { client_id: r.client_id, client_secret: r.client_secret } : null
}

// Clés à utiliser pour un profil : les siennes, sinon le repli global.
export async function traktAppFor(userId: number | null | undefined): Promise<TraktAppConfig | null> {
  if (userId != null && Number.isFinite(userId)) {
    const own = await traktUserApp(userId)
    if (own) return own
  }
  return traktGlobalApp()
}

// client_id pour les lectures publiques (recherche, découverte, fiches) : la
// lecture publique ne demande qu'une clé valide, peu importe le profil. On prend
// la dernière clé de profil enregistrée, sinon le repli global. Cache 60 s.
let pubCache: { id: string; at: number } | null = null
export async function traktPublicClientId(): Promise<string> {
  if (pubCache && Date.now() - pubCache.at < 60_000) return pubCache.id
  let id = ''
  try {
    const { rows } = await db.execute('SELECT client_id FROM trakt_apps ORDER BY updated_at DESC LIMIT 1')
    id = String((rows[0] as any)?.client_id ?? '')
  } catch { /* table absente au tout premier démarrage */ }
  if (!id) id = (await traktGlobalApp())?.client_id ?? ''
  pubCache = { id, at: Date.now() }
  return id
}
export function invalidateTraktPublicClientId() { pubCache = null }
