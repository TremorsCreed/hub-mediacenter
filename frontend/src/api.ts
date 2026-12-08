const BASE = '/api'

// ── État d'auth (profil courant + token admin) ───────────────────────────────
let currentUserId: number | null = (() => {
  const v = localStorage.getItem('hub.userId')
  return v ? Number(v) : null
})()
let adminToken: string | null = sessionStorage.getItem('hub.adminToken')

export function setCurrentUserId(id: number | null) {
  currentUserId = id
  if (id == null) localStorage.removeItem('hub.userId')
  else localStorage.setItem('hub.userId', String(id))
}
export function getCurrentUserId() { return currentUserId }

export function setAdminToken(token: string | null) {
  adminToken = token
  if (!token) sessionStorage.removeItem('hub.adminToken')
  else sessionStorage.setItem('hub.adminToken', token)
}
export function getAdminToken() { return adminToken }
export function isAdminUnlocked() { return !!adminToken }

function authHeaders(json = false): Record<string, string> {
  const h: Record<string, string> = {}
  if (json) h['Content-Type'] = 'application/json'
  if (currentUserId != null) h['X-User-Id'] = String(currentUserId)
  if (adminToken) h['X-Admin-Token'] = adminToken
  return h
}

// Catalogues affichables dans la navigation. Garder en phase avec KeySchema
// côté backend (routes/catalogs.ts) : une clé inconnue y est refusée.
// Identifiant d'un module du registre (backend/src/modules/registry.ts).
export type CatalogKey = string

// ── Modules ──────────────────────────────────────────────────────────────────
export interface ModuleProduct { name: string; url: string; logo?: string }
export interface HubModule { id: string; label: string; default_label: string; product: ModuleProduct | null; family: string; icon: string; route: string; legacy: boolean; available: boolean | null }
export interface ModuleField { key: string; label: string; type: 'url' | 'text' | 'secret'; placeholder?: string; help?: string; required?: boolean }
export interface AdminModule {
  id: string; label: string; default_label: string; product: ModuleProduct | null; description: string; family: string; icon: string; route: string
  legacy: boolean; settings_link: string | null; fields: ModuleField[]
  enabled: boolean | null; configured: boolean | null; config: Record<string, string | boolean>; testable: boolean
  profile_fields: ModuleField[]; profile_help: string | null
  profiles: { user_id: number; name: string; configured: boolean; account: string | null }[]
}

// ── Livres audio (module Audiobookshelf) ─────────────────────────────────────
export interface AbsProgress { current_s: number; duration_s: number; finished: boolean; updated_at: number }
export interface AbsBookSummary { id: string; title: string; author: string; series: string | null; sequence?: string | null; duration_s: number; progress: AbsProgress | null }
export type AbsGroupKind = 'series' | 'collections' | 'playlists'
export interface AbsGroup { id: string; name: string; count: number; cover_id: string; duration_s: number; book_ids?: string[] }
export interface AbsTrack { index: number; start_s: number; duration_s: number; title: string; url: string }
export interface AbsBook extends AbsBookSummary {
  narrator: string; description: string; year: string | null
  tracks: AbsTrack[]; chapters: { start_s: number; end_s: number; title: string }[]
}
export const absCoverUrl = (id: string) => `/api/audiobookshelf/cover/${encodeURIComponent(id)}`

// Événement local diffusé quand la liste des catalogues masqués change, pour que
// la sidebar et le dashboard se resynchronisent sans recharger la page.
export const CATALOGS_CHANGED = 'hub:catalogs-changed'

export interface User {
  id: number
  name: string
  avatar_color: string
  is_admin: boolean
  has_pin: boolean
  has_nfc: boolean
  preferred_lang: string
  default_device_id: string | null  // device présélectionné à l'activation du profil
  default_player: string | null     // lecteur IPTV du profil (prime sur celui du device)
  autoplay_next: boolean             // autoplay de l'épisode suivant des séries
  default_playlist_id: number | null // playlist par défaut du profil (présélection à l'ajout)
  dashboard_prefs: DashboardPrefs | null  // perso du dashboard (rangées activées + ordre)
  romm_username?: string | null      // pseudo du compte RomM associé (module Jeux)
  created_at: number
}

// Personnalisation du dashboard : liste ordonnée des rangées avec leur état actif.
export interface DashboardPrefs {
  rails: { id: string; on: boolean }[]
  apps?: AppsPrefs
}

// Rangée « Applications » : ordre choisi, apps masquées, filtre Amazon. Les packages
// viennent de tous les devices du profil : l'ordre d'une TV n'efface pas celui d'une autre.
export interface AppsPrefs {
  order?: string[]       // packages dans l'ordre voulu ; les autres suivent (usage, puis nom)
  hidden?: string[]      // masquées explicitement
  shown?: string[]       // affichées explicitement malgré le filtre Amazon
  hide_amazon?: boolean  // masque les apps système Amazon (Prime Video reste)
  show_system?: boolean  // réaffiche les outils système masqués par défaut (Fichiers, Downloader…)
}

// Élément « Reprendre » (continue watching) issu de playback_progress.
export interface ProgressItem {
  media_key: string
  catalog_id?: string
  app?: string
  title?: string
  thumb?: string          // URL absolue déjà proxifiée
  plex_id?: string
  iptv_stream_id?: string
  iptv_type?: string
  iptv_ext?: string
  // Média repéré via MediaSession, donc lancé hors Hub : on ne connaît que l'app qui
  // jouait, et parfois l'URI du média qu'elle publiait. Suffit pour la relancer.
  package?: string
  media_uri?: string
  media_id?: string
  // 1 quand l'app a enchaîné sur l'épisode suivant de la série : la ligne est à ~0 %
  // mais doit rester visible, présentée comme « Épisode suivant ».
  next_up?: number
  position: number
  duration: number
  percent: number
  updated_at: number
}

export interface MediaIds {
  imdb?: string
  tmdb?: number
  trakt?: number
  tvdb?: number
  plex_guid?: string
}
export interface ScrapedListItem {
  position: number
  title: string
  original_title?: string | null
  year?: number | null
  type: 'movie' | 'series'
  // Granularité Trakt (optionnelle ; SensCritique ne les fournit pas).
  kind?: 'movie' | 'episode' | 'show'
  show_title?: string
  season?: number | null
  episode?: number | null
  episode_title?: string | null
  ids?: MediaIds
  show_ids?: MediaIds
}
export interface ScrapedList {
  title: string
  cover?: string | null
  description?: string | null
  likes: number
  total: number
  source_url: string
  items: ScrapedListItem[]
}
export interface ScListResult {
  id: number
  title: string
  url: string
  cover?: string | null
  likes: number
  item_count?: number
}
export interface TraktAccount {
  user_id: number
  username?: string | null
  name?: string | null
  image?: string | null
}
export interface TraktStatus {
  app_configured: boolean
  accounts: TraktAccount[]
}
export interface TraktDeviceStart {
  device_code: string
  user_code: string
  verification_url: string
  interval: number
  expires_in: number
}
export interface TraktWatched {
  movies: { title: string; year: number | null }[]
  shows: { title: string; year: number | null; episodes: string[] }[]
}
export interface TraktDiscoverItem {
  type: 'movie' | 'show'
  title: string
  year: number | null
  ids?: MediaIds
  poster?: string | null
}
export interface TraktDiscover {
  movies: TraktDiscoverItem[]
  shows: TraktDiscoverItem[]
}

// app : 'iptv' | 'plex' | 'launchbox' | 'catalog'
export interface FavoriteInput {
  app: string
  ref_id: string
  ref_type?: string
  title?: string
  thumb?: string
}
export interface Favorite extends FavoriteInput {
  id: number
  created_at: number
}

// Suivi « vu » (film/série/saison/épisode/jeu). parent_id relie un épisode/saison à sa série.
export interface WatchedInput {
  app: string
  ref_id: string
  ref_type?: string
  title?: string
  thumb?: string
  parent_id?: string
}
export interface WatchedItem extends WatchedInput {
  id: number
  watched_at: number
}

// « Favori du moment » / en cours : série ou playlist épinglée par le profil.
export interface CurrentInput {
  key: string            // 'playlist:<id>' ou '<app>:<ref_id>'
  kind: string           // 'series' | 'show' | 'playlist' | 'movie' …
  app?: string
  ref_id?: string
  playlist_id?: number
  title?: string
  thumb?: string
}
export interface CurrentPick extends CurrentInput {
  id: number
  created_at: number
}

export interface PlaylistItem {
  id: number
  playlist_id: number
  position: number
  app: string
  ref_id?: string
  ref_type?: string
  title?: string
  year?: number
  thumb?: string
  lang?: string
  ext?: string
  status: 'resolved' | 'missing'
  work_id?: number
  season?: number
  episode?: number
  created_at: number
}
export interface Playlist {
  id: number
  owner_user_id: number
  owner_name?: string
  name: string
  description?: string
  cover?: string
  is_shared: number
  source: string
  source_url?: string
  trakt_list_url?: string | null
  trakt_pushed_at?: number | null
  item_count?: number
  created_at: number
  updated_at: number
  items?: PlaylistItem[]
}
export interface PlaylistItemInput {
  app: string
  ref_id?: string
  ref_type?: string
  title?: string
  year?: number
  thumb?: string
  lang?: string
  ext?: string
  status?: 'resolved' | 'missing'
  // Identité de l'œuvre (Chantier B) : IDs externes possédés + saison/épisode,
  // capturés à l'ajout pour la re-résolution souveraine.
  tmdb_id?: number
  imdb_id?: string
  tvdb_id?: number
  season?: number
  episode?: number
}

export interface Device {
  id: string
  name: string
  platform: string
  ip?: string
  last_seen: number
  capabilities: Capability[]
  ws_connected: boolean
}

export interface Capability {
  app: string
  package?: string
  can_receive: string[]
  launch_method: string
}

// Cibles de lecture valides. Les entrées « companion » sont des téléphones (partage
// TikTok), pas des lecteurs : elles portent le même nom que la TV (doublon « NVIDIA
// SHIELD Android TV » hors ligne) et, sélectionnées, donnent une cible muette où rien
// ne joue jamais. On ne les propose plus comme device de lecture.
export function playbackTargets(devices: Device[]): Device[] {
  return devices.filter(d => d.platform !== 'companion')
}

export interface CatalogEntry {
  id: string
  title: string
  type: string
  ean?: string
  year?: number
  plex_id?: string
  tivimate_id?: string
  thumbnail?: string
}

export interface PlaybackState {
  device_id: string
  device_name: string
  catalog_id?: string
  title?: string
  app?: string
  status: string
  started_at?: number
  ws_connected: boolean
}

export interface HistoryEntry {
  id: number
  device_id: string
  device_name: string
  catalog_id?: string
  title?: string
  app?: string
  started_at: number
  ended_at?: number
  requester: string
  user_id?: number
  user_name?: string
  user_color?: string
}

export interface DeviceConfig {
  xtream_server: string
  xtream_user: string
  xtream_pass: string
  xtream_ext: string
  plex_server_id: string
  app_mappings: Record<string, string>
  xtream_credential_id: number | null
  tvoverlay_enabled: boolean
  overlay_player_duration: number  // secondes, 0 = persistant
  iptv_player?: 'auto' | 'justplayer' | 'mxplayer' | 'vlc' | 'tivimate'
}

export interface TmdbKeyStatus {
  source: 'credential' | 'env' | 'none' | 'typed'
  has_key?: boolean
  key_kind?: 'v3' | 'v4' | null
  key_hint?: string
}
export interface TmdbKeyTest extends TmdbKeyStatus {
  ok: boolean
  status: 'ok' | 'invalid' | 'unreachable' | 'missing'
  message: string
}

export interface Credential {
  id: number
  name: string
  // tmdb : data ne contient jamais la clé, seulement { has_key, key_kind, key_hint }.
  type: 'xtream' | 'spotify_app' | 'trakt_app' | 'tmdb'
  data: Record<string, any>
  // Sources IPTV seulement : false = désactivée (gardée, mais sortie du catalogue et de la lecture).
  enabled?: boolean
  created_at: number
  updated_at: number
}

// ── Santé du Hub (Admin > Vue d'ensemble) ────────────────────────────────────
export type ServiceState = 'ok' | 'warn' | 'ko' | 'off'
export interface AdminHealth {
  build: { version: string; buildTime: string }
  now: number
  services: { key: string; label: string; state: ServiceState; detail: string; link?: string; at?: number }[]
  reco: { user_id: number; name: string; status: 'ready' | 'computing' | 'empty' | 'error' | null; error: string | null; computed_at: number | null; lectures: number }[]
  devices: { total: number; connected: number; stale: number }
}

// ── Spotify ──────────────────────────────────────────────────────────────────
export interface SpotifyAccount {
  user_id: number
  spotify_user_id: string | null
  display_name: string | null
  product: string | null  // 'premium' | 'free' | ...
  image: string | null
}
export interface SpotifyStatus {
  app_configured: boolean
  redirect_uri: string | null
  maison_user_id: number
  accounts: SpotifyAccount[]
}
export interface SpotifyControlInput {
  user_id?: number
  action: 'play' | 'pause' | 'next' | 'previous' | 'seek' | 'transfer' | 'volume' | 'shuffle' | 'repeat'
  device_id?: string
  context_uri?: string
  uris?: string[]
  offset?: { position?: number; uri?: string }
  position_ms?: number
  volume_percent?: number
  state?: boolean | 'off' | 'track' | 'context'
}

export interface PlayIntent {
  query?: string
  catalog_id?: string
  ean?: string
  plex_id?: string
  iptv_stream_id?: string
  iptv_type?: 'live' | 'vod' | 'series'
  iptv_ext?: string
  external_url?: string
  external_platform?: string
  // Reprise d'un média repéré via MediaSession : l'app à rouvrir, et l'URI du média
  // quand elle est connue (sinon l'app reprend d'elle-même, sans garantie).
  target_package?: string
  media_uri?: string
  media_id?: string
  spotify_uri?: string
  spotify_device_id?: string
  title?: string
  thumb?: string
  resume?: boolean
  resume_position_ms?: number  // reprise à une position précise (continue watching)
  up_next?: UpNextItem[]   // file des épisodes suivants (autoplay)
  series_duration_ms?: number  // durée attendue de l'épisode courant (détection fin IPTV)
  device_id?: string
  app?: string
  // Identité de l'œuvre (Chantier B) : permet au backend de re-résoudre le flux IPTV
  // si le stream_id stocké est périmé (changement de provider).
  work_id?: number
  tmdb_id?: number
  imdb_id?: string
  year?: number
  iptv_season?: number
  iptv_episode?: number
  preferred_lang?: string
  requester: string
}

export interface DiscoverItem {
  guid: string
  key?: string
  ratingKey?: string
  title: string
  year?: number
  type: 'movie' | 'show' | string
  thumb?: string
  art?: string
  summary?: string
  duration?: number
  score?: number
}

export interface DiscoverAvailability {
  platform: string  // "netflix" | "disney+" | "primevideo" | "iptv" | ...
  title: string     // libellé affiché ("Netflix", "IPTV (VOD)", "IPTV (Série)")
  url: string
  offerType?: 'subscription' | 'buy' | 'rent' | 'free' | string
  price?: number | null
  quality?: string
  // Présent uniquement pour platform="iptv"
  iptv_credential_id?: number
  iptv_stream_id?: string          // stream_id pour vod, series_id pour series
  iptv_kind?: 'vod' | 'series'
  iptv_language?: string           // "FR", "EN", ... — undefined si non détectée
}

// Résultat d'un scan réseau ADB (découverte de lecteurs)
export interface DiscoveredDevice {
  ip: string
  adb_port: number
  agent: { id: string; name: string; last_seen: number } | null
}
export interface DiscoverResult {
  subnet: string
  scanned: number
  devices: DiscoveredDevice[]
}

// État de lecture temps réel d'un device (barre « lecture en cours »)
// Élément de file d'attente autoplay (épisode suivant d'une série)
export interface UpNextItem {
  plex_id?: string
  iptv_stream_id?: string
  iptv_type?: string
  iptv_ext?: string
  title?: string
  thumb?: string
  duration_ms?: number   // durée attendue (repli détection fin côté IPTV)
}

export interface MediaNow {
  state: 'playing' | 'paused' | 'stopped' | 'between'  // 'between' = compte à rebours autoplay
  app?: string
  title?: string
  position: number   // ms (instantané au moment de updated_at)
  duration: number   // ms (0 = inconnu / live)
  seekable: boolean
  package?: string
  thumb?: string     // miniature (art MediaSession ou thumb persisté au lancement)
  volume?: number    // volume courant 0-100 (stream MUSIC du device)
  muted?: boolean
  up_next?: { title: string; launches_at: number }  // présent pendant le compte à rebours
  // Partie FrontStation en cours (bandeau « Quitter la partie »)
  game?: { req: string; state: 'starting' | 'playing'; joueur: string; rom_id: number | null; platform: string; host: boolean; started_at: number }
  updated_at: number // ms epoch — pour extrapoler la position pendant la lecture
}

// Métadonnées étendues du média en cours (panneau « lecture en cours »), résolues
// côté serveur depuis la source (Plex ou IPTV VOD).
export interface NowMeta {
  source: string
  app?: string
  ref_id?: string
  ref_type?: string
  title?: string
  thumb?: string
  plot?: string
  genre?: string
  cast?: string
  director?: string
  year?: number | string
  rating?: number | string
}

// Fiche détaillée d'un film VOD (façon Plex), agrégée par le provider (TMDB)
export interface IptvVodInfo {
  name: string; o_name: string
  cover: string; backdrop: string
  year: string; release_date: string; duration: string
  rating: number | null
  genre: string; country: string
  plot: string; director: string; cast: string
  trailer: string; tmdb_id: string; container_extension: string
}

export interface IptvCategory { id: string; name: string; state?: 'hidden' | 'locked' }
// Préférence de catégorie posée par l'admin : scope 'global' ou un user_id (texte).
// 'visible' (scope profil) = ré-affiche un groupe masqué/verrouillé globalement.
export interface IptvCategoryPref { category_id: string; scope: string; state: 'hidden' | 'locked' | 'visible' }
export interface IptvStream {
  stream_id: string
  name: string
  logo?: string
  category_id: string
  added?: string
  rating?: string
  year?: string
  language?: string
  type: 'live' | 'vod' | 'series'
}

export interface EpgEntry {
  id: string
  start_ts: number
  stop_ts: number
  title: string
  desc: string
}

export interface EpgReminder {
  id: number
  stream_id: string
  channel_name?: string
  title?: string
  start_ts: number
  device_id?: string
  lead_min: number
  notified: number
}

export interface IptvEpisode {
  episode_id: string
  episode_num: number
  title: string
  plot?: string
  duration?: string
  rating?: string
  air_date?: string
  container_extension: string
  movie_image?: string
}

export interface IptvSeason {
  season_number: number
  name: string
  cover?: string
  overview?: string
  episode_count: number
  episodes: IptvEpisode[]
}

export interface IptvSeriesInfo {
  info: {
    name: string
    cover?: string
    plot?: string
    cast?: string
    director?: string
    genre?: string
    release_date?: string
    rating?: string
  }
  seasons: IptvSeason[]
}

export interface PlexSection {
  id: string
  title: string
  type: string
  agent?: string
}

export interface PlexItem {
  ratingKey: string
  title: string
  year?: number
  type: string
  thumb?: string
  art?: string
  summary?: string
  duration?: number
  rating?: number
  contentRating?: string
  addedAt?: number
  viewCount?: number
  viewOffset?: number  // ms — si > 0, l'item est en cours de lecture
}

// Fiche détaillée d'un film Plex (aperçu avant lancement, pendant de IptvVodInfo)
export interface PlexMovieInfo {
  ratingKey: string
  title: string
  originalTitle?: string
  tagline?: string
  year?: number
  duration?: number
  rating?: number
  audienceRating?: number
  contentRating?: string
  studio?: string
  thumb?: string
  art?: string
  summary?: string
  viewOffset?: number
  genres: string[]
  directors: string[]
  cast: string[]
  countries: string[]
}

export interface PlexOnDeckItem extends PlexItem {
  viewedAt?: number
  grandparentTitle?: string
  parentIndex?: number
  index?: number
}

export interface PlexEpisode {
  ratingKey: string
  episode_number: number
  title: string
  summary?: string
  duration?: number
  viewOffset?: number
  viewCount?: number
  thumb?: string
  air_date?: string
  rating?: number
}

export interface PlexSeasonDetail {
  ratingKey: string
  season_number: number
  title: string
  thumb?: string
  episode_count: number
  viewed_count: number
  episodes: PlexEpisode[]
}

export interface PlexShowDetail {
  info: {
    ratingKey: string
    title: string
    year?: number
    thumb?: string
    art?: string
    summary?: string
    rating?: number
    contentRating?: string
    leafCount: number
    viewedLeafCount: number
  }
  seasons: PlexSeasonDetail[]
}

// ── LLM (Admin) ────────────────────────────────────────────────────────────
// Ids canoniques partages avec le backend (backend/src/llm.ts). Le libelle affiche
// pour 'openai' est « ChatGPT » cote UI, mais l'id envoye a l'API reste 'openai'.
export type LlmProvider = 'claude' | 'openai' | 'openrouter' | 'gemini' | 'ollama'
export interface LlmConfig {
  provider: LlmProvider
  has_key: boolean
  base_url?: string | null
  model?: string | null
  default_model?: string
  active: boolean
  fallback: boolean
}
// Quota renvoye par /llm/:provider/quota. supported=false : ce fournisseur n'expose
// rien (seul OpenRouter le fait aujourd'hui).
export interface LlmQuota {
  supported: boolean
  error?: string
  free?: { used: number; limit: number; remaining: number }
  credits?: { usage: number; limit: number | null; remaining: number | null }
  is_free_tier?: boolean
}

export interface LlmTestResult {
  ok: boolean
  latency_ms?: number
  model?: string
  sample?: string
  error?: string
}
export interface LlmUpdateInput {
  api_key?: string       // vide / absent = ne pas écraser la clé existante
  base_url?: string | null
  model?: string | null
}

// ── Companion (Découvertes) ──────────────────────────────────────────────────
export type CompanionConfidence = 'high' | 'medium' | 'low'
export interface CompanionCandidate {
  type: 'movie' | 'series' | string
  title?: string
  year?: number | null
  confidence?: CompanionConfidence
  ids?: MediaIds
}
export interface CompanionInboxItem {
  id: number
  status: 'pending' | 'validated' | 'wishlist' | 'ignored' | string
  thumb?: string | null
  caption?: string | null
  author?: string | null
  resolved_title?: string | null
  confidence?: CompanionConfidence
  candidates?: CompanionCandidate[]
  created_at?: number
  // Champs bruts renvoyés par le backend (companion_inbox). Utiles en repli quand
  // aucun candidat n'a pu être résolu (titre non identifié).
  thumbnail?: string | null
  author_name?: string | null
  source_url?: string | null
  title_guess?: string | null
}
export interface CompanionFiche {
  type: 'movie' | 'series' | string
  ids?: MediaIds
  poster?: string | null
  title: string
  year?: number | null
  director?: string | null
  cast?: string[] | null
  synopsis?: string | null
  genres?: string[] | null
  rating?: number | null
  trailer_youtube_key?: string | null
}
export interface CompanionMatchPlatform {
  platform: string
  label?: string
}
// Une version IPTV trouvée (par langue), telle que renvoyée par le backend /match.
export interface CompanionMatchIptv {
  credentialId: number
  kind: 'vod' | 'series'
  streamId: string
  language: string | null
  name: string
}
// Une dispo streaming (service) renvoyée par le backend /match.
export interface CompanionMatchStreaming {
  platform: string
  title?: string
  url?: string
  offerType?: string | null
  price?: number | null
  quality?: string | null
}
// Résultat d'un rescan d'inbox : même forme que la réponse /ingest.
export interface CompanionRescanResult {
  resolved_title?: string | null
  confidence?: CompanionConfidence
  candidates?: CompanionCandidate[]
  consensus?: boolean
}
export interface CompanionMatch {
  status: 'in_catalogue' | 'streaming_only' | 'not_found' | string
  // Champs réellement renvoyés par le backend companionMatch.
  plex?: { ratingKey?: string; title?: string; year?: number | null } | null
  iptv?: CompanionMatchIptv[]
  streaming?: CompanionMatchStreaming[]
  notes?: string[]
  sources?: string[]              // legacy : ex. ["Plex", "IPTV"] pour in_catalogue
  platforms?: CompanionMatchPlatform[]  // legacy : Netflix / Disney+ pour streaming_only
  // Pour ajout direct à une playlist quand dispo dans le catalogue
  item?: PlaylistItemInput
}


// ── Module Jeux (RomM + FrontStation) ────────────────────────────────────────
export interface GameAccount { linked: boolean; username?: string; expires_at?: number | null; expired?: boolean; romm_url?: string }
export interface GamePairing {
  id: string; user_id: number; status: 'pending' | 'ok' | 'expired' | 'denied' | 'error'
  user_code: string; verification_url: string; expires_at: number; interval: number; username?: string; error?: string
}
export interface GamePlatform { id: number; slug: string; name: string; rom_count: number }
export interface GameCollection { id: number; name: string; description: string; rom_count: number }
export interface GameRom {
  id: number; name: string; platform_id: number | null; platform_slug: string; platform_name: string
  cover_small: string | null; cover_large: string | null; summary: string; last_played: string | null
}
export interface GameRomDetail extends GameRom {
  genres: string[]; companies: string[]; player_count: string | number | null
  first_release_date: number | string | null; regions: string[]; languages: string[]; size_bytes: number | null
}
export interface GameTarget { id: string; name: string; platform: string; online: boolean; supported: boolean; reason?: string }
export type GameRequestState = 'sent' | 'starting' | 'playing' | 'ended' | 'error'
export interface GameRequest {
  req: string; device_id: string; rom_id: number; mode: 'solo' | 'host'; state: GameRequestState
  name: string; platform: string; cover_path: string; message: string; minutes: number | null; updated_at: number
}
export interface SharedGame {
  key: string; device_id: string; device_name: string; user_id: number | null; player: string
  rom_id: number | null; name: string; platform: string; cover_path: string; state: 'starting' | 'playing'; started_at: number
}
export const gameCoverUrl = (path: string | null | undefined) => path ? `/api/games/cover?path=${encodeURIComponent(path)}` : ''

// Erreur d'API avec le code machine (not_linked, token_expired…) en plus du message.
export class GameApiError extends Error { constructor(public code: string, message: string) { super(message) } }
async function gget<T>(path: string): Promise<T> {
  const r = await fetch(`${BASE}${path}`, { headers: authHeaders() })
  return gjson<T>(r)
}
async function gsend<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`${BASE}${path}`, { method, headers: authHeaders(body !== undefined), body: body !== undefined ? JSON.stringify(body) : undefined })
  return gjson<T>(r)
}
async function gjson<T>(r: Response): Promise<T> {
  const text = await r.text()
  let j: any = null
  try { j = JSON.parse(text) } catch { /* corps non JSON */ }
  if (!r.ok) throw new GameApiError(j?.error ?? `http_${r.status}`, j?.message ?? (typeof j?.error === 'string' ? j.error : (text || `HTTP ${r.status}`)))
  return j as T
}

// ── Suggestions « Pour toi » (/api/reco) ──
export type RecoFamily = 'suite' | 'coupee' | 'series' | 'films' | 'seconde_chance'
export interface RecoCard {
  tmdb_id: number
  kind: 'tv' | 'movie'
  title: string
  year: string
  poster: string | null
  backdrop: string | null
  genres: string[]
  vote: number
  overview: string
  /** Raison de la suggestion, en français. */
  why: string
  extra: string
  /** Présent dans Jellyfin (sinon « à ajouter »). */
  available: boolean
  jellyfin_id: string | null
  score: number
  /** Famille d'origine (cartes « à la une »). */
  family?: RecoFamily
}
export type RecoStatus = 'ready' | 'computing' | 'empty' | 'error'
export interface RecoResponse {
  status: RecoStatus
  computed_at: number | null
  error: string | null
  featured: RecoCard[]
  rows: Record<RecoFamily, RecoCard[]> | null
  stats: { lectures: number; series: number; films: number } | null
}
export type RecoVerdict = 'no' | 'seen'

async function extractError(r: Response): Promise<Error> {
  const text = await r.text()
  try {
    const j = JSON.parse(text)
    // Token admin invalide/expiré (ex. backend redéployé : les tokens sont en
    // mémoire serveur). On purge le token local et on re-verrouille la section
    // Admin (UserContext écoute cet événement) → re-saisie du PIN.
    if (r.status === 403 && j.error === 'admin_required') {
      setAdminToken(null)
      window.dispatchEvent(new Event('hub:admin-expired'))
      return new Error('Session admin expirée — re-saisis le PIN')
    }
    return new Error(typeof j.error === 'string' ? j.error : text)
  } catch {
    return new Error(text || `HTTP ${r.status}`)
  }
}

async function get<T>(path: string): Promise<T> {
  const r = await fetch(`${BASE}${path}`, { headers: authHeaders() })
  if (!r.ok) throw await extractError(r)
  return r.json()
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: authHeaders(true),
    body: JSON.stringify(body)
  })
  if (!r.ok) throw await extractError(r)
  return r.json()
}

async function put<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(`${BASE}${path}`, {
    method: 'PUT',
    headers: authHeaders(true),
    body: JSON.stringify(body)
  })
  if (!r.ok) throw await extractError(r)
  return r.json()
}

async function del<T>(path: string): Promise<T> {
  const r = await fetch(`${BASE}${path}`, { method: 'DELETE', headers: authHeaders() })
  if (!r.ok) throw await extractError(r)
  return r.json()
}

export const api = {
  games: {
    account: () => gget<GameAccount>('/games/account'),
    pair: (userId?: number) => gsend<GamePairing>('POST', '/games/account/pair', userId != null ? { user_id: userId } : {}),
    pairStatus: (id: string) => gget<GamePairing>(`/games/account/pair/${encodeURIComponent(id)}`),
    unlink: (userId: number) => gsend<{ ok: boolean }>('DELETE', `/games/account/${userId}`),
    platforms: () => gget<GamePlatform[]>('/games/platforms'),
    collections: () => gget<GameCollection[]>('/games/collections'),
    roms: (o: { platform_id?: number; collection_id?: number; q?: string; favorite?: boolean; limit?: number; offset?: number }) => {
      const p = new URLSearchParams()
      if (o.platform_id != null) p.set('platform_id', String(o.platform_id))
      if (o.collection_id != null) p.set('collection_id', String(o.collection_id))
      if (o.q) p.set('q', o.q)
      if (o.favorite) p.set('favorite', '1')
      p.set('limit', String(o.limit ?? 48)); p.set('offset', String(o.offset ?? 0))
      return gget<{ total: number; offset: number; limit: number; items: GameRom[] }>(`/games/roms?${p}`)
    },
    rom: (id: number) => gget<GameRomDetail>(`/games/roms/${id}`),
    recent: () => gget<GameRom[]>('/games/recent'),
    shared: () => gget<SharedGame[]>('/games/shared'),
    devices: () => gget<{ devices: GameTarget[]; default_device_id: string | null }>('/games/devices'),
    play: (b: { device_id: string; rom_id: number; mode?: 'host' }) => gsend<{ req: string }>('POST', '/games/play', b),
    request: (req: string) => gget<GameRequest>(`/games/requests/${encodeURIComponent(req)}`),
    quit: (deviceId: string) => gsend<{ ok: boolean }>('POST', '/frontstation/quit', { device_id: deviceId }),
  },
  modules: {
    list: () => get<HubModule[]>('/modules'),
    admin: () => get<AdminModule[]>('/modules/admin'),
    test: (id: string, input: Record<string, string>) => post<{ ok: boolean; detail: string }>(`/modules/${id}/test`, input),
    save: (id: string, input: Record<string, string>) => put<{ ok: boolean; enabled: boolean }>(`/modules/${id}/config`, input),
    setEnabled: (id: string, enabled: boolean) => put<{ ok: boolean }>(`/modules/${id}/enabled`, { enabled }),
    reset: (id: string) => del<{ ok: boolean }>(`/modules/${id}/config`),
    setLabel: (id: string, label: string) => put<{ ok: boolean; label: string }>(`/modules/${id}/label`, { label }),
    saveProfile: (id: string, userId: number, input: Record<string, string>) => put<{ ok: boolean; account: string }>(`/modules/${id}/profile/${userId}`, input),
    resetProfile: (id: string, userId: number) => del<{ ok: boolean }>(`/modules/${id}/profile/${userId}`),
  },
  abs: {
    libraries: () => get<{ id: string; name: string }[]>('/audiobookshelf/libraries'),
    items: (library: string, q = '', page = 0) =>
      get<{ total: number; page: number; limit: number; items: AbsBookSummary[] }>(`/audiobookshelf/items?library=${encodeURIComponent(library)}&q=${encodeURIComponent(q)}&page=${page}`),
    continueListening: () => get<AbsBookSummary[]>('/audiobookshelf/continue'),
    groups: (kind: AbsGroupKind, library: string) => get<AbsGroup[]>(`/audiobookshelf/groups/${kind}?library=${encodeURIComponent(library)}`),
    group: (kind: AbsGroupKind, id: string, library: string) =>
      get<{ id: string; name: string; description: string; books: AbsBookSummary[] }>(`/audiobookshelf/groups/${kind}/${encodeURIComponent(id)}?library=${encodeURIComponent(library)}`),
    book: (id: string) => get<AbsBook>(`/audiobookshelf/items/${encodeURIComponent(id)}`),
    echoPlayers: () => get<{ entity_id: string; name: string; state: string; online: boolean }[]>('/homeassistant/players'),
    sendToEcho: (id: string, entity_id: string) => post<{ ok: boolean; device: string; phrase: string }>(`/audiobookshelf/items/${encodeURIComponent(id)}/echo`, { entity_id }),
    createPlaylist: (library: string, name: string, item_id: string) => post<{ ok: boolean; id: string }>('/audiobookshelf/playlists', { library, name, item_id }),
    addToPlaylist: (id: string, item_id: string) => post<{ ok: boolean }>(`/audiobookshelf/playlists/${encodeURIComponent(id)}/items`, { item_id }),
    removeFromPlaylist: (id: string, item_id: string) => del<{ ok: boolean }>(`/audiobookshelf/playlists/${encodeURIComponent(id)}/items/${encodeURIComponent(item_id)}`),
    saveProgress: (id: string, current_s: number, duration_s: number, finished = false) =>
      put<{ ok: boolean; finished: boolean; synced: boolean }>(`/audiobookshelf/progress/${encodeURIComponent(id)}`, { current_s, duration_s, finished }),
    playOn: (id: string, device_id: string, from_start = false) =>
      post<{ ok: boolean; title: string; resumed_at_s: number; tracks: number }>(`/audiobookshelf/items/${encodeURIComponent(id)}/play`, { device_id, from_start }),
  },
  admin: {
    health: () => get<AdminHealth>('/admin/health'),
    removeStaleDevices: () => del<{ ok: boolean; removed: { id: string; name: string }[] }>('/admin/devices/stale'),
    // Sauvegarde de la configuration, sans secrets. Passe par fetch pour porter le jeton admin.
    exportConfig: async () => {
      const r = await fetch(`${BASE}/admin/export`, { headers: authHeaders() })
      if (!r.ok) throw new Error(r.status === 403 ? 'Session admin expirée.' : `Export impossible (${r.status}).`)
      const filename = /filename="([^"]+)"/.exec(r.headers.get('Content-Disposition') ?? '')?.[1] ?? 'hub-mediacenter.json'
      return { blob: await r.blob(), filename }
    },
    recomputeReco: () => post<{ ok: boolean; profiles: number }>('/admin/maintenance/reco', {}),
    clearArtwork: () => post<{ ok: boolean; removed: number }>('/admin/maintenance/artwork', {}),
  },
  devices: {
    list: () => get<Device[]>('/devices'),
    remove: (id: string) => del<{ ok: boolean }>(`/devices/${id}`),
    getConfig: (id: string) => get<DeviceConfig>(`/devices/${id}/config`),
    saveConfig: (id: string, cfg: DeviceConfig) => put<{ ok: boolean }>(`/devices/${id}/config`, cfg)
  },
  state: {
    all: () => get<PlaybackState[]>('/state'),
    history: (userFilter?: string) => get<HistoryEntry[]>(`/state/history${userFilter ? `?user_id=${userFilter}` : ''}`),
    deleteHistory: (id: number) => del<{ ok: boolean }>(`/state/history/${id}`),
    clearHistory: (userFilter?: string) => del<{ ok: boolean }>(`/state/history${userFilter ? `?user_id=${userFilter}` : ''}`),
    played: () => get<string[]>('/state/played'),
    progress: (all = false) => get<ProgressItem[]>(`/state/progress${all ? '?all=1' : ''}`),
    removeProgress: (mediaKey: string) => del<{ ok: boolean }>(`/state/progress?key=${encodeURIComponent(mediaKey)}`),
  },
  users: {
    list: () => get<User[]>('/users'),
    create: (u: { name: string; avatar_color?: string; is_admin?: boolean; pin?: string; nfc_token?: string; preferred_lang?: string }) => post<{ ok: boolean; id: number }>('/users', u),
    update: (id: number, u: { name?: string; avatar_color?: string; is_admin?: boolean; pin?: string; nfc_token?: string | null; preferred_lang?: string; default_device_id?: string | null; default_player?: string | null; autoplay_next?: boolean }) => put<{ ok: boolean }>(`/users/${id}`, u),
    remove: (id: number) => del<{ ok: boolean }>(`/users/${id}`),
    // Ce que la suppression du profil emporterait.
    footprint: (id: number) => get<ProfileFootprint[]>(`/users/${id}/footprint`),
    // Réglages perso (self-service) : layout dashboard + autoplay, du profil courant.
    savePrefs: (id: number, prefs: { dashboard_prefs?: DashboardPrefs; autoplay_next?: boolean; default_playlist_id?: number | null }) =>
      put<{ ok: boolean }>(`/users/${id}/prefs`, prefs),
    verifyPin: (pin: string) => post<{ ok: boolean; token: string; admin: { id: number; name: string } }>('/users/verify-pin', { pin }),
    // Vérifie le PIN sans obtenir de droits admin (déverrouillage parental)
    checkPin: (pin: string) => post<{ ok: boolean }>('/users/check-pin', { pin }),
    // Valide le token admin courant (403 admin_required si mort → re-PIN)
    adminPing: () => get<{ ok: boolean }>('/users/admin/ping'),
    adminLogout: () => post<{ ok: boolean }>('/users/admin/logout', {}),
  },
  favorites: {
    list: () => get<Favorite[]>('/favorites'),
    add: (f: FavoriteInput) => post<{ ok: boolean }>('/favorites', f),
    remove: (app: string, ref_id: string) => del<{ ok: boolean }>(`/favorites?app=${encodeURIComponent(app)}&ref_id=${encodeURIComponent(ref_id)}`),
  },
  watched: {
    list: () => get<WatchedItem[]>('/watched'),
    add: (w: WatchedInput) => post<{ ok: boolean }>('/watched', w),
    addBulk: (items: WatchedInput[]) => post<{ ok: boolean; count: number }>('/watched/bulk', { items }),
    remove: (app: string, ref_id: string) => del<{ ok: boolean }>(`/watched?app=${encodeURIComponent(app)}&ref_id=${encodeURIComponent(ref_id)}`),
    removeBulk: (app: string, ref_ids: string[]) => post<{ ok: boolean }>('/watched/unbulk', { app, ref_ids }),
  },
  current: {
    list: () => get<CurrentPick[]>('/current'),
    add: (c: CurrentInput) => post<{ ok: boolean }>('/current', c),
    remove: (key: string) => del<{ ok: boolean }>(`/current?key=${encodeURIComponent(key)}`),
  },
  playlists: {
    list: () => get<Playlist[]>('/playlists'),
    get: (id: number) => get<Playlist>(`/playlists/${id}`),
    create: (p: { name: string; description?: string; cover?: string; is_shared?: boolean; source?: string; source_url?: string }) => post<{ ok: boolean; id: number }>('/playlists', p),
    update: (id: number, p: { name?: string; description?: string | null; cover?: string | null; is_shared?: boolean }) => put<{ ok: boolean }>(`/playlists/${id}`, p),
    remove: (id: number) => del<{ ok: boolean }>(`/playlists/${id}`),
    addItem: (id: number, item: PlaylistItemInput) => post<{ ok: boolean; id: number }>(`/playlists/${id}/items`, item),
    // Remplace tous les items de la playlist (édition JSON en masse), dans l'ordre donné.
    replaceItems: (id: number, items: PlaylistItemInput[]) => put<{ ok: boolean; count: number }>(`/playlists/${id}/items`, { items }),
    updateItem: (id: number, itemId: number, item: PlaylistItemInput) => put<{ ok: boolean }>(`/playlists/${id}/items/${itemId}`, item),
    removeItem: (id: number, itemId: number) => del<{ ok: boolean }>(`/playlists/${id}/items/${itemId}`),
    // Re-résout un item IPTV cassé (changement de provider) par son identité.
    reresolveItem: (id: number, itemId: number) => post<{ ok: boolean; resolved: boolean; ref_id?: string; cred_id?: number; lang?: string }>(`/playlists/${id}/items/${itemId}/reresolve`, {}),
    reorder: (id: number, order: number[]) => put<{ ok: boolean }>(`/playlists/${id}/reorder`, { order }),
  },
  senscritique: {
    scrape: (url: string) => post<ScrapedList>('/senscritique/scrape', { url }),
    search: (q: string) => get<ScListResult[]>(`/senscritique/search?q=${encodeURIComponent(q)}`),
  },
  trakt: {
    scrape: (url: string) => post<ScrapedList>('/trakt/scrape', { url }),
    search: (q: string) => get<ScListResult[]>(`/trakt/search?q=${encodeURIComponent(q)}`),
    auth: {
      status: () => get<TraktStatus>('/trakt/auth/status'),
      deviceStart: (userId: number) => post<TraktDeviceStart>(`/trakt/auth/device/start?user_id=${userId}`, {}),
      devicePoll: (device_code: string) => post<{ status: 'pending' | 'linked' | 'expired' | 'denied' | 'error'; reason?: string; profile?: { username: string; name: string; image?: string } }>('/trakt/auth/device/poll', { device_code }),
      unlink: (userId: number) => del<{ ok: boolean }>(`/trakt/auth/unlink/${userId}`),
    },
    watched: () => get<TraktWatched>('/trakt/watched'),
    discover: () => get<TraktDiscover>('/trakt/discover'),
    // Crée une liste Trakt du profil actif et y verse les items de la playlist Hub
    // (résolution titre→ID Trakt côté backend). Renvoie l'URL + le bilan.
    pushList: (playlistId: number, opts: { privacy?: 'private' | 'friends' | 'public' } = {}) =>
      post<{ ok: boolean; url: string; list_name: string; resolved: number; added?: { movies?: number; shows?: number; episodes?: number }; reordered?: boolean; missing: string[] }>(
        '/trakt/lists/push', { playlist_id: playlistId, ...opts }),
  },
  play: (intent: PlayIntent) => post<{ ok: boolean; title: string; device_id: string; app: string }>('/play', intent),
  // « Continuer la lecture sur… » : enregistre la position, stoppe la source, relance sur la cible.
  transferPlayback: (from_device_id: string, to_device_id: string, player?: string) =>
    post<{ ok: boolean; title: string; device_id: string; app: string; transferred_position_ms: number | null }>('/play/transfer', { from_device_id, to_device_id, player }),
  credentials: {
    list: () => get<Credential[]>('/credentials'),
    create: (c: Omit<Credential, 'id' | 'created_at' | 'updated_at' | 'enabled'>) => post<{ ok: boolean; id: number }>('/credentials', c),
    update: (id: number, c: Omit<Credential, 'id' | 'created_at' | 'updated_at' | 'enabled'>) => put<{ ok: boolean }>(`/credentials/${id}`, c),
    remove: (id: number) => del<{ ok: boolean }>(`/credentials/${id}`),
    setEnabled: (id: number, enabled: boolean) => put<{ ok: boolean; enabled: boolean }>(`/credentials/${id}/enabled`, { enabled }),
    tmdbStatus: () => get<TmdbKeyStatus>('/credentials/tmdb/status'),
    // Sans api_key : teste la clé que le Hub utilise déjà.
    tmdbTest: (api_key?: string) => post<TmdbKeyTest>('/credentials/tmdb/test', { api_key: api_key ?? '' }),
  },
  spotify: {
    status: () => get<SpotifyStatus>('/spotify/status'),
    // Renvoie l'URL d'autorisation à ouvrir en popup pour lier le compte du profil.
    loginUrl: (userId: number) => get<{ url: string }>(`/spotify/login?user_id=${userId}`),
    unlink: (userId: number) => del<{ ok: boolean }>(`/spotify/unlink/${userId}`),
    me: (userId?: number) => get<any>(`/spotify/me${userId !== undefined ? `?user_id=${userId}` : ''}`),
    playlists: (userId?: number, opts: { limit?: number; offset?: number } = {}) => {
      const p = new URLSearchParams()
      if (userId !== undefined) p.set('user_id', String(userId))
      if (opts.limit) p.set('limit', String(opts.limit))
      if (opts.offset) p.set('offset', String(opts.offset))
      return get<any>(`/spotify/playlists?${p}`)
    },
    playlistTracks: (id: string, userId?: number, opts: { limit?: number; offset?: number } = {}) => {
      const p = new URLSearchParams()
      if (userId !== undefined) p.set('user_id', String(userId))
      if (opts.limit) p.set('limit', String(opts.limit))
      if (opts.offset) p.set('offset', String(opts.offset))
      return get<any>(`/spotify/playlists/${encodeURIComponent(id)}/tracks?${p}`)
    },
    search: (q: string, userId?: number, type = 'track,album,artist,playlist') => {
      const p = new URLSearchParams({ q, type })
      if (userId !== undefined) p.set('user_id', String(userId))
      return get<any>(`/spotify/search?${p}`)
    },
    recentlyPlayed: (userId?: number) => get<any>(`/spotify/recently-played${userId !== undefined ? `?user_id=${userId}` : ''}`),
    devices: (userId?: number) => get<{ devices: any[] }>(`/spotify/devices${userId !== undefined ? `?user_id=${userId}` : ''}`),
    player: (userId?: number) => get<any>(`/spotify/player${userId !== undefined ? `?user_id=${userId}` : ''}`),
    control: (input: SpotifyControlInput) => post<{ ok: boolean }>('/spotify/control', input),
  },
  discover: {
    scan: (subnet?: string) => get<DiscoverResult>(`/discover${subnet ? `?subnet=${subnet}` : ''}`),
    apkStatus: () => get<{ present: boolean; size?: number }>(`/discover/agent-apk`),
    uploadApk: async (file: File) => {
      const r = await fetch(`${BASE}/discover/agent-apk`, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/octet-stream' },
        body: file,
      })
      if (!r.ok) throw await extractError(r)
      return r.json() as Promise<{ ok: boolean; size: number }>
    },
    deploy: (ip: string) => post<{ status: 'ok' | 'authorize'; message: string }>(`/discover/${ip}/deploy`, {}),
    installPlayers: (ip: string) => post<{ status: 'ok' | 'authorize'; message: string }>(`/discover/${ip}/install-players`, {}),
    players: () => get<{ id: string; label: string; size: number }[]>(`/discover/players`),
    uploadPlayer: async (file: File, label: string) => {
      const r = await fetch(`${BASE}/discover/players?label=${encodeURIComponent(label)}`, {
        method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/octet-stream' }, body: file,
      })
      if (!r.ok) throw await extractError(r)
      return r.json() as Promise<{ ok: boolean; id: string; size: number }>
    },
    removePlayer: (id: string) => del<{ ok: boolean }>(`/discover/players/${id}`),
    fetchJustPlayer: () => post<{ ok: boolean; version: string; size: number }>(`/discover/players/fetch-justplayer`, {}),
    pullPlayer: (ip: string, pkg: string, label: string) =>
      post<{ ok?: boolean; status?: 'authorize'; message?: string; files?: number }>(`/discover/pull-from/${ip}`, { package: pkg, label }),
  },
  control: {
    send: (deviceId: string, action: 'play_pause' | 'play' | 'pause' | 'stop' | 'next' | 'previous' | 'volume_up' | 'volume_down' | 'mute') =>
      post<{ ok: boolean; action: string }>(`/control/${deviceId}/${action}`, {}),
    seek: (deviceId: string, positionMs: number) =>
      post<{ ok: boolean; action: string }>(`/control/${deviceId}/seek?position=${Math.max(0, Math.round(positionMs))}`, {}),
    setVolume: (deviceId: string, level: number) =>
      post<{ ok: boolean; action: string }>(`/control/${deviceId}/set_volume?level=${Math.max(0, Math.min(100, Math.round(level)))}`, {}),
    now: (deviceId: string) => get<MediaNow | null>(`/state/now/${deviceId}`),
    nowMeta: (deviceId: string) => get<NowMeta | null>(`/state/now-meta/${deviceId}`),
    // Autoplay « épisode suivant » : annuler le compte à rebours / lancer tout de suite.
    cancelNext: (deviceId: string) => post<{ ok: boolean }>(`/play/cancel-next/${deviceId}`, {}),
    playNextNow: (deviceId: string) => post<{ ok: boolean }>(`/play/play-next-now/${deviceId}`, {}),
    // Mini-télécommande (navigation TV via ADB) : up/down/left/right/ok/back/home/menu/power.
    nav: (deviceId: string, key: 'up' | 'down' | 'left' | 'right' | 'ok' | 'back' | 'home' | 'menu' | 'power') =>
      post<{ ok: boolean; status?: string; message?: string }>(`/control/${deviceId}/nav/${key}`, {}),
  },
  iptv: {
    credentials: () => get<{ id: number; name: string }[]>('/iptv/credentials'),
    categories: (credId: number, type: 'live' | 'vod' | 'series', all = false) => get<IptvCategory[]>(`/iptv/${credId}/categories?type=${type}${all ? '&all=1' : ''}`),
    categoryPrefs: (credId: number, type: 'live' | 'vod' | 'series') => get<IptvCategoryPref[]>(`/iptv/${credId}/category-prefs?type=${type}`),
    setCategoryPref: (credId: number, pref: { type: 'live' | 'vod' | 'series'; category_id: string; scope: string; state: 'hidden' | 'locked' | 'visible' | null }) =>
      put<{ ok: boolean }>(`/iptv/${credId}/category-prefs`, pref),
    setCategoryPrefsBulk: (credId: number, bulk: { type: 'live' | 'vod' | 'series'; scope: string; state: 'hidden' | 'locked' | 'visible' | null; category_ids: string[] }) =>
      put<{ ok: boolean; count: number }>(`/iptv/${credId}/category-prefs/bulk`, bulk),
    languages: (credId: number, type: 'live' | 'vod' | 'series') => get<{ code: string; count: number }[]>(`/iptv/${credId}/languages?type=${type}`),
    streams: (credId: number, opts: { type: 'live' | 'vod' | 'series'; category?: string; search?: string; languages?: string[]; start?: number; limit?: number; sort?: string }) => {
      const p = new URLSearchParams({ type: opts.type })
      if (opts.category) p.set('category', opts.category)
      if (opts.search) p.set('search', opts.search)
      if (opts.languages && opts.languages.length) p.set('languages', opts.languages.join(','))
      if (opts.start !== undefined) p.set('start', String(opts.start))
      if (opts.limit) p.set('limit', String(opts.limit))
      if (opts.sort) p.set('sort', opts.sort)
      return get<{ total: number; start: number; size: number; items: IptvStream[] }>(`/iptv/${credId}/streams?${p}`)
    },
    refresh: (credId: number, type: 'live' | 'vod' | 'series') => post<{ ok: boolean; count: number }>(`/iptv/${credId}/refresh?type=${type}`, {}),
    seriesInfo: (credId: number, seriesId: string) => get<IptvSeriesInfo>(`/iptv/${credId}/series/${seriesId}`),
    vodInfo: (credId: number, streamId: string) => get<IptvVodInfo>(`/iptv/${credId}/vod-info/${streamId}`),
    epgBatch: (credId: number, streamIds: string[]) => post<Record<string, EpgEntry[]>>(`/iptv/${credId}/epg/batch`, { stream_ids: streamIds }),
    reminders: {
      list: () => get<EpgReminder[]>('/iptv/reminders'),
      create: (r: { cred_id?: number; stream_id: string; channel_name?: string; title?: string; start_ts: number; device_id?: string; lead_min?: number; logo?: string }) => post<{ ok: boolean; id: number }>('/iptv/reminders', r),
      remove: (id: number) => del<{ ok: boolean }>(`/iptv/reminders/${id}`),
    },
    imageUrl: (url?: string) => url ? `${BASE}/iptv/image?url=${encodeURIComponent(url)}` : '',
  },
  plex: {
    // Médiathèque servie par Jellyfin depuis 2026-12 (mêmes formes que l'ancien /plex).
    // Le compte Plex (PIN, Découvertes) garde ses routes /plex.
    status: () => get<{ connected: boolean; server_url: string | null; server_machine_id: string | null }>('/jellyfin/status'),
    jellyfinAccounts: () => get<JellyfinAccount[]>('/jellyfin/accounts'),
    jellyfinConfig: () => get<JellyfinConfigInfo>('/jellyfin/config'),
    jellyfinTest: (url: string, api_key: string) => post<{ ok: boolean; message: string }>('/jellyfin/config/test', { url, api_key }),
    jellyfinSave: (url: string, api_key: string) => put<JellyfinConfigInfo & { ok: boolean; message: string }>('/jellyfin/config', { url, api_key }),
    jellyfinReset: () => del<JellyfinConfigInfo & { ok: boolean }>('/jellyfin/config'),
    plexStatus: () => get<PlexAccountStatus>('/plex/status'),
    setEnabled: (enabled: boolean) => put<{ ok: boolean; connected: boolean; disabled: boolean }>('/plex/enabled', { enabled }),
    startPin: () => post<{ id: number; pin: string; auth_url: string }>('/plex/pin', {}),
    pollPin: (id: number) => get<{ done: boolean; server_url?: string }>(`/plex/pin/${id}`),
    disconnect: () => del<{ ok: boolean }>('/plex/token'),
    sections: () => get<PlexSection[]>('/jellyfin/sections'),
    onDeck: (limit = 20) => get<PlexOnDeckItem[]>(`/jellyfin/onDeck?limit=${limit}`),
    show: (ratingKey: string) => get<PlexShowDetail>(`/jellyfin/show/${ratingKey}`),
    movieInfo: (ratingKey: string) => get<PlexMovieInfo>(`/jellyfin/movie/${ratingKey}`),
    discoverSearch: (q: string) => get<DiscoverItem[]>(`/plex/discover/search?q=${encodeURIComponent(q)}`),
    discoverAvailabilities: (ratingKey: string, title?: string, year?: number) => {
      const p = new URLSearchParams()
      if (title) p.set('title', title)
      if (year) p.set('year', String(year))
      const qs = p.toString()
      return get<DiscoverAvailability[]>(`/plex/discover/${ratingKey}/availabilities${qs ? '?' + qs : ''}`)
    },
    discoverImageUrl: (url?: string) => url ? `${BASE}/plex/discover/image?url=${encodeURIComponent(url)}` : '',
    sectionItems: (id: string, opts: { start?: number; size?: number; sort?: string; search?: string } = {}) => {
      const p = new URLSearchParams()
      if (opts.start !== undefined) p.set('start', String(opts.start))
      if (opts.size !== undefined) p.set('size', String(opts.size))
      if (opts.sort) p.set('sort', opts.sort)
      if (opts.search) p.set('search', opts.search)
      return get<{ total: number; start: number; size: number; items: PlexItem[] }>(`/jellyfin/sections/${id}/all?${p}`)
    },
    // Chemins Jellyfin (/Items/...) ou anciens chemins Plex (/library/...) encore
    // stockés dans les favoris et playlists.
    imageUrl: (path?: string) => !path ? ''
      : path.startsWith('/Items/') ? `${BASE}/jellyfin/image?path=${encodeURIComponent(path)}`
      : `${BASE}/plex/image?path=${encodeURIComponent(path)}`,
  },
  llm: {
    // Le backend renvoie { active_provider, providers: [...] } (un objet) : on le
    // transforme en LlmConfig[] avec le drapeau `active` calculé, sinon configs.find
    // plante au render (ecran noir).
    list: () =>
      get<{ active_provider: string | null; fallback_provider?: string | null; providers: Array<Omit<LlmConfig, 'active' | 'fallback'>> }>('/llm')
        .then(r => (r.providers ?? []).map(p => ({ ...p, active: p.provider === r.active_provider, fallback: p.provider === r.fallback_provider }))),
    save: (provider: LlmProvider, input: LlmUpdateInput) => put<{ ok: boolean }>(`/llm/${provider}`, input),
    // Les valeurs passées priment sur celles enregistrées : on teste la saisie avant de la garder.
    test: (provider: LlmProvider, input: { api_key?: string; base_url?: string; model?: string } = {}) => post<LlmTestResult>(`/llm/${provider}/test`, input),
    quota: (provider: LlmProvider) => get<LlmQuota>(`/llm/${provider}/quota`),
    remove: (provider: LlmProvider) => del<{ ok: boolean }>(`/llm/${provider}`),
    setActive: (provider: LlmProvider) => post<{ ok: boolean }>('/llm/active', { provider }),
    setFallback: (provider: LlmProvider | null) => post<{ ok: boolean }>('/llm/fallback', { provider }),
  },
  companion: {
    inbox: (status?: string) =>
      get<CompanionInboxItem[]>(`/companion/inbox${status ? `?status=${encodeURIComponent(status)}` : ''}`),
    fiche: (body: { type: string; ids?: MediaIds }) => post<CompanionFiche>('/companion/fiche', body),
    match: (body: { title: string; year?: number | null; type: string; ids?: MediaIds }) =>
      post<CompanionMatch>('/companion/match', body),
    // Recherche manuelle d'un titre (résolution à la main d'un partage non identifié).
    search: (q: string) => get<CompanionCandidate[]>(`/companion/search?q=${encodeURIComponent(q)}`),
    // Re-tente la résolution d'un item d'inbox (même format que /ingest).
    rescan: (id: number) => post<CompanionRescanResult>(`/companion/inbox/${id}/rescan`, {}),
    // Décision sur un item de la boîte de réception : sort l'item de 'pending'.
    decide: (id: number, action: 'validated' | 'wishlist' | 'ignored') =>
      post<{ ok: boolean }>(`/companion/inbox/${id}/decide`, { action }),
    // Suppression définitive d'un item de la boîte de réception.
    delete: (id: number) => del<{ ok: boolean }>(`/companion/inbox/${id}`),
  },
  settings: {
    get: () => get<{ iptv_refresh_hours: number }>('/settings'),
    update: (iptv_refresh_hours: number) =>
      put<{ ok: boolean; iptv_refresh_hours: number }>('/settings', { iptv_refresh_hours }),
  },
  // Visibilité des catalogues dans la navigation (réglage global, tous profils).
  // Masquer ne débranche pas le module : la route reste joignable en direct.
  catalogs: {
    hidden: () => get<{ hidden: CatalogKey[] }>('/catalogs/hidden'),
    setHidden: (hidden: CatalogKey[]) =>
      put<{ ok: boolean; hidden: CatalogKey[] }>('/catalogs/hidden', { hidden }),
  },
  // Suggestions « Pour toi » du profil actif. Le calcul tourne en fond côté backend :
  // get() renvoie le dernier résultat et le statut (computing tant qu'un calcul tourne).
  reco: {
    get: () => get<RecoResponse>('/reco'),
    refresh: () => post<{ ok: boolean; status: RecoStatus; error?: string }>('/reco/refresh', {}),
    feedback: (kind: RecoCard['kind'], tmdb_id: number, verdict: RecoVerdict) =>
      post<{ ok: boolean; removed: number }>('/reco/feedback', { kind, tmdb_id, verdict }),
    undoFeedback: (kind: RecoCard['kind'], tmdb_id: number) =>
      del<{ ok: boolean; restored: number }>(`/reco/feedback?kind=${kind}&tmdb_id=${tmdb_id}`),
    netflixImport: (userId: number, csv: string) => post<NetflixImportJob>('/reco/history/netflix', { user_id: userId, csv }),
    netflixStatus: (userId: number) => get<NetflixImportJob | null>(`/reco/history/netflix/${userId}`),
  },
}

export interface NetflixImportJob {
  status: 'running' | 'done' | 'error'
  phase: string
  done: number
  total: number
  started_at: number
  error?: string
  result?: {
    rows: number; matched: number; unmatched: number; unmatched_titles: string[]
    movies: number; episodes: number; hub_added: number
    trakt?: { linked: boolean; added_movies: number; added_episodes: number; not_found: number; error?: string }
  }
}

export interface JellyfinAccount { user_id: number; name: string | null; matched: boolean }
export interface ProfileFootprint { label: string; n: number; mode: 'purge' | 'detach' }
export interface JellyfinConfigInfo { url: string; has_key: boolean; key_hint: string; source: 'db' | 'env' | 'none'; env_available: boolean }
export interface PlexAccountStatus { connected: boolean; disabled?: boolean; server_url: string | null; server_machine_id: string | null }
