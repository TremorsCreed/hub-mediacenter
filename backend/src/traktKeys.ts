import { db } from './db'

// Clés de l'app API Trakt du Hub : une seule app pour tout le Hub (créée par
// l'admin sur son compte Trakt). Chaque profil s'y lie ensuite avec son propre
// compte Trakt via le device flow (trakt.tv/activate).
// Source : credential « trakt_app » (Admin > Credentials), sinon l'environnement
// TRAKT_CLIENT_ID / TRAKT_CLIENT_SECRET.

// client_secret vide pour les apps Trakt récentes (PKCE) : Trakt n'en délivre plus.
export interface TraktAppConfig { client_id: string; client_secret: string }

export async function traktApp(): Promise<TraktAppConfig | null> {
  const { rows } = await db.execute("SELECT data FROM credentials WHERE type = 'trakt_app' ORDER BY id LIMIT 1")
  if (rows.length) {
    const data = JSON.parse((rows[0] as any).data as string)
    if (data.client_id) return { client_id: data.client_id, client_secret: data.client_secret || '' }
  }
  const id = process.env.TRAKT_CLIENT_ID, secret = process.env.TRAKT_CLIENT_SECRET
  if (id && secret) return { client_id: id, client_secret: secret }
  return null
}

// client_id pour les lectures publiques (recherche, découverte, fiches).
export async function traktPublicClientId(): Promise<string> {
  return (await traktApp())?.client_id ?? ''
}

// Vérifie un client_id auprès de Trakt (demande de code device : 401 si l'app
// n'existe pas). Le secret n'est vérifié qu'à la fin d'une liaison.
export async function checkTraktClientId(clientId: string): Promise<'ok' | 'invalid' | 'unreachable'> {
  try {
    const r = await fetch('https://api.trakt.tv/oauth/device/code', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 HubMediaCenter' },
      body: JSON.stringify({ client_id: clientId }), signal: AbortSignal.timeout(10000) as any,
    })
    if (r.ok) return 'ok'
    return r.status === 401 || r.status === 403 ? 'invalid' : 'unreachable'
  } catch { return 'unreachable' }
}
