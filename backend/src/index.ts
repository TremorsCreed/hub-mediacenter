import express from 'express'
import cors from 'cors'
import http from 'http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { initDb, db } from './db'
import { setupWebSocket } from './ws'
import devicesRouter from './routes/devices'
import discoverRouter from './routes/discover'
import playRouter from './routes/play'
import stateRouter from './routes/state'
import zaparooRouter from './routes/zaparoo'
import configRouter from './routes/config'
import plexRouter from './routes/plex'
import jellyfinRouter from './routes/jellyfin'
import credentialsRouter from './routes/credentials'
import iptvRouter from './routes/iptv'
import controlRouter from './routes/control'
import launchboxRouter from './routes/launchbox'
import usersRouter from './routes/users'
import favoritesRouter from './routes/favorites'
import watchedRouter from './routes/watched'
import currentRouter from './routes/current'
import playlistsRouter from './routes/playlists'
import senscritiqueRouter from './routes/senscritique'
import traktRouter from './routes/trakt'
import traktAuthRouter from './routes/traktAuth'
import spotifyRouter from './routes/spotify'
import companionRouter from './routes/companion'
import modulesRouter from './routes/modules'
import audiobookshelfRouter, { initAudiobookshelf } from './routes/audiobookshelf'
import { initModules } from './modules/registry'
import { initRomm } from './modules/romm'
import homeAssistantRouter from './routes/homeassistant'
import llmRouter from './routes/llm'
import settingsRouter from './routes/settings'
import catalogsRouter from './routes/catalogs'
import artworkRouter from './routes/artwork'
import appsRouter from './routes/apps'
import gamesRouter from './routes/games'
import frontstationRouter from './routes/frontstation'
import frontstationUpdateRouter from './routes/frontstation-update'
import recoRouter from './routes/reco'
import adminRouter from './routes/admin'
import { startJellyfinNow } from './jellyfinNow'
import { loadJellyfinConfig } from './jellyfin'
import { attachUser, requireAdmin, restoreAdminSessions } from './auth'
import { preloadAll as preloadIptvVod, hydrate as hydrateIptvCache, loadRefreshSetting as loadIptvRefreshSetting } from './iptvVodCache'
import { backfillWorks } from './migrations/backfillWorks'
import { startReminderChecker } from './epgReminders'
import { startScrobbler } from './scrobble'

const app = express()
const PORT = parseInt(process.env.PORT ?? '8020', 10)

// Identifiant de build backend (généré au `npm run build`, cf. dist/build-info.json).
// Exposé en /api/version pour vérifier l'alignement front/back dans l'UI.
let BUILD: { version: string; buildTime: string } = { version: '0.0.0', buildTime: '' }
try { BUILD = JSON.parse(readFileSync(join(__dirname, 'build-info.json'), 'utf8')) } catch { /* dev (tsx) : pas de stamp */ }

app.use(cors({ exposedHeaders: ['X-User-Id', 'X-Admin-Token'] }))
// Import d'historique « Pour toi » : jusqu'à plusieurs milliers de lignes, au-delà de
// la limite par défaut de 100 Ko. Déclaré avant le parseur global, qui laisse alors passer.
app.use('/api/reco/history/import', express.json({ limit: '25mb' }))
app.use('/api/reco/history/netflix', express.json({ limit: '25mb' }))
app.use(express.json())
app.use(attachUser) // attache req.userId depuis le header X-User-Id

app.use('/api/users', usersRouter)
app.use('/api/favorites', favoritesRouter)
app.use('/api/watched', watchedRouter)
app.use('/api/current', currentRouter)
app.use('/api/playlists', playlistsRouter)
app.use('/api/senscritique', senscritiqueRouter)
app.use('/api/trakt', traktAuthRouter)
app.use('/api/trakt', traktRouter)
app.use('/api/spotify', spotifyRouter)
app.use('/api/companion', companionRouter)
app.use('/api/llm', requireAdmin, llmRouter)
app.use('/api/settings', requireAdmin, settingsRouter)
app.use('/api/catalogs', catalogsRouter)
app.use('/api/modules', modulesRouter)
app.use('/api/audiobookshelf', audiobookshelfRouter)
app.use('/api/devices/:id/config', requireAdmin, configRouter)
app.use('/api/devices', devicesRouter)
app.use('/api/discover', discoverRouter)
app.use('/api/play', playRouter)
app.use('/api/state', stateRouter)
app.use('/api/zaparoo', zaparooRouter)
app.use('/api/plex', plexRouter)
app.use('/api/jellyfin', jellyfinRouter)
app.use('/api/credentials', requireAdmin, credentialsRouter)
app.use('/api/iptv', iptvRouter)
app.use('/api/control', controlRouter)
app.use('/api/launchbox', launchboxRouter)
app.use('/api/artwork', artworkRouter)
app.use('/api/apps', appsRouter)
app.use('/api/games', gamesRouter)
app.use('/api/homeassistant', homeAssistantRouter)
app.use('/api/frontstation/update', frontstationUpdateRouter)
app.use('/api/frontstation', frontstationRouter)
app.use('/api/reco', recoRouter)
app.use('/api/admin', requireAdmin, adminRouter)

app.get('/health', (_req, res) => res.json({ ok: true, ts: Date.now() }))
app.get('/api/version', (_req, res) => res.json(BUILD))

async function start() {
  await initDb()
  await loadJellyfinConfig()
  await initModules()
  await initRomm()
  await initAudiobookshelf()
  // Recharge les sessions admin encore valides (elles survivent ainsi au redéploiement).
  await db.execute({ sql: 'DELETE FROM admin_sessions WHERE expires_at < ?', args: [Date.now()] }).catch(() => {})
  await db.execute('SELECT token_hash, expires_at FROM admin_sessions')
    .then(({ rows }) => restoreAdminSessions(rows as any, {
      save: async (hash, exp) => { await db.execute({ sql: 'INSERT INTO admin_sessions (token_hash, expires_at) VALUES (?, ?) ON CONFLICT (token_hash) DO UPDATE SET expires_at = excluded.expires_at', args: [hash, exp] }) },
      remove: async (hash) => { await db.execute({ sql: 'DELETE FROM admin_sessions WHERE token_hash = ?', args: [hash] }) },
    }))
    .catch(e => console.error('sessions admin non rechargées', e?.message))
  // Charge l'intervalle de rafraîchissement du catalogue IPTV (app_settings, défaut 24h).
  await loadIptvRefreshSetting().catch(() => {})
  // Réhydrate le cache IPTV (listes + catégories) depuis la base AVANT tout fetch :
  // après un redeploy, une donnée < 1h évite tout appel provider, et la dernière
  // version connue reste servie même si le provider boude au démarrage.
  await hydrateIptvCache().catch(() => {})
  // Préchauffe les listes VOD IPTV en arrière-plan pour que le 1er cross-ref Discover
  // soit instantané. Ne bloque pas le démarrage.
  preloadIptvVod().catch(() => {})
  // Ancre les favoris/playlists existants sur des œuvres canoniques (idempotent).
  backfillWorks().catch(() => {})
  startReminderChecker()
  startScrobbler()
  startJellyfinNow()
  const server = http.createServer(app)
  setupWebSocket(server)
  server.listen(PORT, () => {
    console.log(`Hub MediaCenter backend :${PORT}`)
    console.log(`WebSocket: ws://localhost:${PORT}/ws?device_id=<id>`)
  })
}

start().catch(console.error)
