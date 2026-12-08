// Verrou de concurrence par provider IPTV (Xtream).
//
// Ces abonnements limitent le nombre de connexions simultanées (souvent 1 ou 2).
// On n'autorise donc qu'UN seul appel réseau à la fois vers un même serveur, TOUS
// chemins confondus : cache de listes/catégories, get_vod_info, get_series_info,
// EPG (get_simple_data_table), résolution d'extension au lancement, etc.
//
// Sans ce verrou, plusieurs requêtes partent en parallèle (préchargement, warmer,
// ouverture de fiche, guide EPG, lecture en cours) → 403 en rafale → risque de
// bannissement. La clé est le host du serveur (normalisé), donc deux providers
// différents restent parallèles entre eux.

const locks = new Map<string, Promise<unknown>>()

function normKey(serverOrUrl: string): string {
  return String(serverOrUrl ?? '').replace(/\/+$/, '').trim().toLowerCase()
}

// Règle absolue (2026-12) : le Hub ne parle JAMAIS directement au fournisseur IPTV.
// Tout passe par Dispatcharr, qui garantit une seule connexion au fournisseur (au-delà :
// bannissement, 5 bans = ligne bloquée). Seuls les hôtes de IPTV_ALLOWED_HOSTS
// (« hôte:port », séparés par des virgules) sont autorisés, API comme flux.
const ALLOWED_HOSTS = (process.env.IPTV_ALLOWED_HOSTS || '192.168.1.15:9191')
  .split(',').map(h => h.trim().toLowerCase()).filter(Boolean)

export function isAllowedIptvServer(serverOrUrl: string): boolean {
  try {
    const u = new URL(String(serverOrUrl ?? '').trim())
    const host = `${u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`.toLowerCase()
    return ALLOWED_HOSTS.includes(host)
  } catch { return false }
}

export function withProviderLock<T>(serverOrUrl: string, fn: () => Promise<T>): Promise<T> {
  if (!isAllowedIptvServer(serverOrUrl)) {
    return Promise.reject(new Error('serveur IPTV refusé : seul Dispatcharr est autorisé'))
  }
  const k = normKey(serverOrUrl)
  const prev = locks.get(k) ?? Promise.resolve()
  const run = prev.then(fn, fn)  // s'exécute après le précédent (succès comme échec)
  locks.set(k, run.then(() => {}, () => {}))
  return run
}
