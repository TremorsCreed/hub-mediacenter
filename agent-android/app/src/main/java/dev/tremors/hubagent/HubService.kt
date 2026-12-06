package dev.tremors.hubagent

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import android.view.KeyEvent
import androidx.core.app.NotificationCompat
import dev.tremors.hubagent.launchers.*
import dev.tremors.hubagent.model.*
import java.util.concurrent.atomic.AtomicReference
import okhttp3.*
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class HubService : Service() {

    companion object {
        private const val TAG = "HubService"
        private const val CHANNEL_ID = "hub_agent"
        private const val NOTIF_ID = 1
        const val PREFS = "hub_agent"
        const val PREF_HUB_URL = "hub_url"
        const val PREF_DEVICE_NAME = "device_name"
        const val PREF_DEVICE_ID = "device_id"
        const val DEFAULT_HUB_PORT = "8020"

        // Au-delà, une MediaSession en pause est considérée comme abandonnée par
        // son app et n'est plus comptée comme lecture en cours (voir isLiveSession).
        private const val PAUSED_TTL_MS = 15 * 60 * 1000L

        // Fenêtre pendant laquelle une carte poussée par le Hub est prioritaire sur
        // les métadonnées de la MediaSession qui s'ouvre derrière (le Hub a le vrai
        // titre et l'affiche TMDB, l'app souvent rien).
        private const val HUB_OVERLAY_GRACE_MS = 15_000L

        var statusCallback: ((String) -> Unit)? = null

        fun start(ctx: Context) {
            val intent = Intent(ctx, HubService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(intent)
            else ctx.startService(intent)
        }

        fun stop(ctx: Context) = ctx.stopService(Intent(ctx, HubService::class.java))
    }

    // OkHttpClient recréé à chaque connect() : si l'executor a été shutdown par un
    // onDestroy précédent (sticky service relancé par Android), l'instance précédente
    // refuse toute tâche avec "executor rejected" et l'agent boucle sur 60s reconnect.
    private fun buildClient() = OkHttpClient.Builder()
        .pingInterval(30, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    private var client: OkHttpClient = buildClient()
    private var webSocket: WebSocket? = null
    private var reconnectAttempts = 0
    private val maxReconnectDelay = 60_000L
    private val hubConfig = AtomicReference<HubConfig?>(null)
    // Reconnexion : un SEUL handler/runnable, pour garantir au plus un reconnect en vol.
    private val reconnectHandler = android.os.Handler(android.os.Looper.getMainLooper())
    private val reconnectRunnable = Runnable { connect() }

    private val deviceId by lazy {
        val prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        prefs.getString(PREF_DEVICE_ID, null) ?: run {
            val id = java.util.UUID.randomUUID().toString().replace("-", "").take(16)
            prefs.edit().putString(PREF_DEVICE_ID, id).apply()
            id
        }
    }

    private fun prefs() = getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private val deviceName get() =
        prefs().getString(PREF_DEVICE_NAME, null) ?: "${Build.MANUFACTURER} ${Build.MODEL}"

    private val hubUrl get() =
        prefs().getString(PREF_HUB_URL, "ws://192.168.1.15:$DEFAULT_HUB_PORT")!!

    private fun buildLaunchers(): List<BaseLauncher> {
        val cfg = hubConfig.get()
        val xtreamConfig = if (cfg != null) XtreamConfig(
            serverUrl = cfg.xtreamServer,
            username = cfg.xtreamUser,
            password = cfg.xtreamPass,
            ext = cfg.xtreamExt
        ) else XtreamConfig("", "", "", "ts")
        return listOfNotNull(
            PlexLauncher(),
            if (xtreamConfig.isConfigured()) XtreamLauncher(xtreamConfig) else TiviMateLauncher(),
            KodiLauncher(),
            ExternalUrlLauncher(),
            // Toujours en dernier : son canHandle est large (n'importe quel package),
            // il ne doit prendre la main que si aucune source pilotée ne correspond.
            AppLauncher()
        )
    }

    // L'inventaire des apps partait seulement à la connexion : une app installée ensuite
    // (FrontStation, 2026-12) restait absente du Hub jusqu'au redémarrage de l'agent.
    // On le renvoie à chaque installation, mise à jour ou désinstallation, regroupées sur 3 s.
    private val sendInventory = Runnable {
        try { webSocket?.send(AppInventory.inventoryMessage(this@HubService)) }
        catch (e: Exception) { Log.w(TAG, "apps inventory: ${e.message}") }
    }

    private val packagesReceiver = object : android.content.BroadcastReceiver() {
        override fun onReceive(ctx: Context, intent: Intent) {
            cmdHandler.removeCallbacks(sendInventory)
            cmdHandler.postDelayed(sendInventory, 3000L)
        }
    }

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
        startForeground(NOTIF_ID, buildNotification("Connecting..."))
        val filter = android.content.IntentFilter().apply {
            addAction(Intent.ACTION_PACKAGE_ADDED)
            addAction(Intent.ACTION_PACKAGE_REPLACED)
            addAction(Intent.ACTION_PACKAGE_REMOVED)
            addDataScheme("package")
        }
        try {
            if (Build.VERSION.SDK_INT >= 33) registerReceiver(packagesReceiver, filter, Context.RECEIVER_EXPORTED)
            else registerReceiver(packagesReceiver, filter)
        } catch (e: Exception) { Log.w(TAG, "packages receiver: ${e.message}") }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        connect()
        // Démarre le monitor des sessions media actives (toutes les 4s).
        // postDelayed plutôt que post : laisse le temps à la connexion WS de s'établir.
        cmdHandler.removeCallbacks(sessionMonitor)
        cmdHandler.postDelayed(sessionMonitor, 4000L)
        // Event-driven : notification instantanée des changements de session/métadonnées
        // (un peu après, le temps que la permission notif soit prête).
        cmdHandler.postDelayed({ startSessionListener() }, 4500L)
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        try { unregisterReceiver(packagesReceiver) } catch (_: Exception) {}
        cmdHandler.removeCallbacks(sendInventory)
        try { watchedController?.unregisterCallback(mediaCallback) } catch (_: Exception) {}
        try { (getSystemService(Context.MEDIA_SESSION_SERVICE) as? MediaSessionManager)?.removeOnActiveSessionsChangedListener(sessionsChangedListener) } catch (_: Exception) {}
        webSocket?.close(1000, "Service stopped")
        client.dispatcher.executorService.shutdown()
        super.onDestroy()
    }

    private fun connect() {
        // Si le client a été shutdown par onDestroy, recréer une instance fraîche
        if (client.dispatcher.executorService.isShutdown) {
            Log.i(TAG, "OkHttpClient executor was shutdown — rebuilding")
            client = buildClient()
        }
        // Anti-storm : Fire OS redémarre le service agressivement (onStartCommand rappelle
        // connect()) et un reconnect peut être en attente. On annule le reconnect programmé
        // et on coupe la socket précédente AVANT d'en ouvrir une neuve, sinon des connexions
        // concurrentes s'évincent mutuellement côté hub en boucle. Le stale-guard dans
        // onFailure/onClosed empêche le listener de l'ancienne socket de relancer un reconnect.
        reconnectHandler.removeCallbacks(reconnectRunnable)
        webSocket?.let { old -> webSocket = null; old.cancel() }

        val wsUrl = "${hubUrl.trimEnd('/').let {
            if (it.startsWith("http://")) it.replace("http://", "ws://")
            else if (it.startsWith("https://")) it.replace("https://", "wss://")
            else it
        }}/ws?device_id=$deviceId"

        Log.i(TAG, "Connecting to $wsUrl")
        updateNotification("Connecting...")

        val request = Request.Builder().url(wsUrl).build()
        webSocket = client.newWebSocket(request, object : WebSocketListener() {

            override fun onOpen(ws: WebSocket, response: Response) {
                Log.i(TAG, "Connected")
                reconnectAttempts = 0
                updateNotification("Connected — ${deviceName}")
                ws.send(buildRegisterMessage(
                    deviceId = deviceId,
                    name = deviceName,
                    platform = detectPlatform(),
                    ip = getLocalIp(),
                    capabilities = buildCapabilities()
                ))
                // Noms et logos des apps pour l'affichage côté Hub (hors thread WS : le
                // PackageManager peut prendre quelques centaines de ms).
                cmdHandler.post {
                    try { webSocket?.send(AppInventory.inventoryMessage(this@HubService)) }
                    catch (e: Exception) { Log.w(TAG, "apps inventory: ${e.message}") }
                }
            }

            override fun onMessage(ws: WebSocket, text: String) {
                try {
                    val json = JSONObject(text)
                    if (json.optString("type") == "config") {
                        hubConfig.set(HubConfig.fromJson(json))
                        Log.i(TAG, "Config received from Hub")
                        updateNotification("Connected — $deviceName")
                    } else {
                        handleMessage(json)
                    }
                } catch (e: Exception) { Log.e(TAG, "Parse error: $text", e) }
            }

            override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) {
                // Socket déjà remplacée par un connect() plus récent → on ignore son échec,
                // sinon chaque ancienne socket relancerait un reconnect (storm auto-entretenu).
                if (ws !== webSocket) return
                Log.e(TAG, "WS failure: ${t.message}")
                scheduleReconnect()
            }

            override fun onClosed(ws: WebSocket, code: Int, reason: String) {
                if (ws !== webSocket) return
                Log.i(TAG, "WS closed: $code $reason")
                if (code != 1000) scheduleReconnect()
            }
        })
    }

    private val handlerThread = android.os.HandlerThread("hub-cmd").apply { start() }
    private val cmdHandler = android.os.Handler(handlerThread.looper)
    private val overlay by lazy { OverlayManager(applicationContext) }

    private fun handleMessage(json: JSONObject) {
        when (json.optString("type")) {
            // handlePlay déclenche Intent + MediaSessionManager — peut bloquer plusieurs
            // centaines de ms. On l'exécute hors du thread WebSocket pour pas rater de PING.
            "play" -> cmdHandler.post { try { handlePlay(json) } catch (e: Exception) { Log.e(TAG, "handlePlay", e) } }
            "stop" -> { updateNotification("Connected — $deviceName"); sendState("stopped") }
            "notify" -> {
                val text = json.optString("text").ifEmpty { "Activité Hub" }
                Log.i(TAG, "Notify: $text")
                updateNotification(text)
            }
            "need_app_icons" -> cmdHandler.post {
                val pkgs = json.optJSONArray("packages") ?: return@post
                for (i in 0 until pkgs.length()) {
                    val msg = try { AppInventory.iconMessage(this, pkgs.optString(i)) } catch (e: Exception) { null }
                    msg?.let { webSocket?.send(it) }
                }
                Log.i(TAG, "Sent ${pkgs.length()} app icons")
            }
            "control" -> cmdHandler.post { try { handleControl(json) } catch (e: Exception) { Log.e(TAG, "handleControl", e) } }
            "overlay" -> {
                val action = json.optString("action")
                if (action == "hide") { overlay.hideAll(); return }
                val style = json.optString("style", "small")
                val title = json.optString("title").ifEmpty { "Hub MediaCenter" }
                val message = json.optString("message")
                val duration = json.optInt("duration", if (style == "player") 0 else 4)
                if (message.isEmpty()) return
                if (style == "player") {
                    val image = json.optString("image").ifEmpty { null }
                    val appLabel = json.optString("app_label").ifEmpty { null }
                    val imageKind = json.optString("image_kind").ifEmpty { "poster" }
                    val streamId = json.optString("stream_id").ifEmpty { null }
                    // Le Hub connaît mieux que nous le titre et l'affiche du média
                    // qu'il lance : on note l'instant (et la durée voulue pour ce
                    // device) pour ne pas écraser sa carte juste après, quand la
                    // MediaSession de l'app s'ouvre derrière.
                    lastHubOverlayAtMs = SystemClock.elapsedRealtime()
                    lastHubOverlayDuration = duration
                    if (json.optBoolean("interactive") && streamId != null) {
                        // Rappel EPG : carte avec bouton « Regarder » focusable. Le clic
                        // synthétise une commande play locale (même pipeline que le hub :
                        // kill du lecteur en cours, choix auto du lecteur, etc.).
                        overlay.showReminder(title, message, appLabel, image, imageKind, duration) {
                            val play = JSONObject().apply {
                                put("type", "play")
                                put("app", "iptv")
                                put("tivimate_channel", streamId)
                                put("iptv_type", json.optString("iptv_type").ifEmpty { "live" })
                                put("title", title)
                                put("requester", "reminder")
                            }
                            cmdHandler.post { try { handlePlay(play) } catch (e: Exception) { Log.e(TAG, "reminder play", e) } }
                        }
                    } else {
                        overlay.showPlayer(title, message, appLabel, image, imageKind, duration)
                    }
                } else {
                    overlay.show(title, message, duration)
                }
            }
            "pong" -> Log.d(TAG, "pong")
            else -> Log.w(TAG, "Unknown: ${json.optString("type")}")
        }
    }

    private fun handleControl(json: JSONObject) {
        val action = json.optString("action")
        Log.i(TAG, "Control: $action")
        val am = getSystemService(Context.AUDIO_SERVICE) as AudioManager
        when (action) {
            // Saut à une position absolue (ms) — VOD/séries seekable uniquement.
            "seek" -> {
                val pos = json.optLong("position", -1L)
                if (pos >= 0) activeMediaController()?.transportControls?.seekTo(pos)
            }
            // play/pause via transportControls de la session active (fiable et ciblé,
            // comme le seek) ; repli sur les touches média si aucune session lisible.
            "play_pause" -> {
                val c = activeMediaController()
                if (c != null) {
                    if (c.playbackState?.state == PlaybackState.STATE_PLAYING) c.transportControls.pause()
                    else c.transportControls.play()
                } else sendMediaKey(am, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE)
            }
            "play" -> activeMediaController()?.transportControls?.play() ?: sendMediaKey(am, KeyEvent.KEYCODE_MEDIA_PLAY)
            "pause" -> activeMediaController()?.transportControls?.pause() ?: sendMediaKey(am, KeyEvent.KEYCODE_MEDIA_PAUSE)
            "stop" -> {
                // KEYCODE_MEDIA_STOP est ignoré par YouTube/Netflix/etc. On force le stop
                // sur toutes les sessions actives via transportControls (déjà éprouvé
                // dans le pré-launcher Plex).
                stopAllActiveMediaSessions()
                sendMediaKey(am, KeyEvent.KEYCODE_MEDIA_STOP)
                updateNotification("Connected — $deviceName")
                overlay.hideAll()
                sendState("stopped")
            }
            "next" -> sendMediaKey(am, KeyEvent.KEYCODE_MEDIA_NEXT)
            "previous" -> sendMediaKey(am, KeyEvent.KEYCODE_MEDIA_PREVIOUS)
            // adjustVolume() sans stream cible le contexte audio actif (ce qui joue),
            // alors que adjustStreamVolume(MUSIC) est souvent ignoré quand l'app n'utilise
            // pas ce stream précis. FLAG_SHOW_UI affiche l'overlay volume Android.
            "volume_up" -> am.adjustVolume(AudioManager.ADJUST_RAISE, AudioManager.FLAG_SHOW_UI)
            "volume_down" -> am.adjustVolume(AudioManager.ADJUST_LOWER, AudioManager.FLAG_SHOW_UI)
            "mute" -> am.adjustVolume(AudioManager.ADJUST_TOGGLE_MUTE, AudioManager.FLAG_SHOW_UI)
            // Volume absolu (slider du Hub) : 0-100 → index sur le stream MUSIC.
            "set_volume" -> {
                val level = json.optInt("level", -1)
                if (level in 0..100) {
                    val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
                    val idx = Math.round(level * max / 100f)
                    am.setStreamVolume(AudioManager.STREAM_MUSIC, idx, AudioManager.FLAG_SHOW_UI)
                }
            }
            else -> Log.w(TAG, "Unknown control action: $action")
        }
        // Feedback rapide : on re-rapporte l'état ~400ms après l'action (sans attendre
        // le prochain tick de 4s) pour que la barre du Hub réagisse vite.
        if (action != "stop") cmdHandler.postDelayed({ try { reportActiveSession() } catch (_: Exception) {} }, 400L)
    }

    private fun stopAllActiveMediaSessions() {
        try {
            val mgr = getSystemService(Context.MEDIA_SESSION_SERVICE) as MediaSessionManager
            val component = ComponentName(this, HubNotificationListener::class.java)
            for (ctrl in mgr.getActiveSessions(component)) {
                if (ctrl.packageName == packageName) continue
                Log.i(TAG, "Force stop: ${ctrl.packageName}")
                try { ctrl.transportControls.stop() } catch (_: Exception) {}
                try { ctrl.transportControls.pause() } catch (_: Exception) {}
            }
        } catch (e: SecurityException) {
            Log.w(TAG, "stop: notification listener permission missing")
        } catch (e: Exception) {
            Log.w(TAG, "stopAllActiveMediaSessions: ${e.message}")
        }
    }

    private fun sendMediaKey(am: AudioManager, keyCode: Int) {
        val now = SystemClock.uptimeMillis()
        am.dispatchMediaKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0))
        am.dispatchMediaKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_UP, keyCode, 0))
    }

    private fun stopOtherMediaSessions(except: String? = null) {
        try {
            val mgr = getSystemService(Context.MEDIA_SESSION_SERVICE) as MediaSessionManager
            val component = ComponentName(this, HubNotificationListener::class.java)
            val sessions = mgr.getActiveSessions(component)
            val myPkg = packageName
            for (ctrl in sessions) {
                if (ctrl.packageName == myPkg) continue
                // L'app qu'on s'apprête à reprendre : la stopper fermerait son lecteur
                // et, chez Crunchyroll, la renverrait sur le choix du profil.
                if (except != null && ctrl.packageName == except) continue
                val state = ctrl.playbackState?.state
                val isActive = state == PlaybackState.STATE_PLAYING
                    || state == PlaybackState.STATE_BUFFERING
                    || state == PlaybackState.STATE_FAST_FORWARDING
                    || state == PlaybackState.STATE_REWINDING
                if (!isActive) continue
                Log.i(TAG, "Stopping active media session: ${ctrl.packageName}")
                // stop() ne marche pas sur toutes les apps ; on tente plusieurs approches
                try { ctrl.transportControls.stop() } catch (_: Exception) {}
                try { ctrl.transportControls.pause() } catch (_: Exception) {}
                try {
                    ctrl.dispatchMediaButtonEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_MEDIA_STOP))
                    ctrl.dispatchMediaButtonEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_MEDIA_STOP))
                } catch (_: Exception) {}
            }
        } catch (e: SecurityException) {
            Log.w(TAG, "MediaSessionManager: permission \"Notification access\" not granted — Plex foreground may be blocked by other apps")
        } catch (e: Exception) {
            Log.w(TAG, "stopOtherMediaSessions: ${e.message}")
        }
    }

    private fun handlePlay(json: JSONObject) {
        val cmd = PlayCommand.fromJson(json, hubConfig.get())
        Log.i(TAG, "Play: ${cmd.title} via ${cmd.app}")
        updateNotification("Playing: ${cmd.title}")
        // Libère le focus media avant de lancer la nouvelle app — contourne le blocage
        // Android 12+ qui empêche le bring-to-foreground depuis un service en background.
        stopOtherMediaSessions(except = cmd.targetPackage)

        val launcher = buildLaunchers().firstOrNull { it.canHandle(cmd) }
        if (launcher == null) {
            Log.w(TAG, "No launcher for app: ${cmd.app}")
            sendState("error", cmd.catalogId, cmd.app)
            return
        }
        when (val r = launcher.launch(this, cmd)) {
            is LaunchResult.Success -> {
                sendState("playing", cmd.catalogId, cmd.app)
                // Remonte vite la nouvelle session à la barre du Hub, sans attendre le
                // tick : la session met un peu à apparaître (lancement + buffering),
                // d'où plusieurs tentatives échelonnées.
                cmdHandler.postDelayed({ try { reportActiveSession() } catch (_: Exception) {} }, 1500L)
                cmdHandler.postDelayed({ try { reportActiveSession() } catch (_: Exception) {} }, 3500L)
                cmdHandler.postDelayed({ try { reportActiveSession() } catch (_: Exception) {} }, 6000L)
                // Reprise : Just Player seek à la position mais reste EN PAUSE (API_POSITION
                // ne déclenche pas playWhenReady, et aucun extra ne force le play). On relance
                // donc la lecture une fois la session prête (2 tentatives pour la fiabilité).
                // Reprise 'app' (lien profond vers l'épisode) : l'app démarre au début ou
                // à sa propre position, pas forcément celle du Hub. On saute donc à la
                // position mémorisée une fois la session de CE package apparue, en
                // retentant tant que le lecteur n'a pas pris la main (démarrage à froid).
                if (cmd.resumeMs > 0 && !cmd.targetPackage.isNullOrEmpty()
                    && dev.tremors.hubagent.launchers.AppLauncher.targetsMedia(cmd)) {
                    seekWhenReady(cmd.targetPackage, cmd.resumeMs, attempt = 0)
                }
                if (cmd.resumeMs > 0) {
                    cmdHandler.postDelayed({ try { activeMediaController()?.transportControls?.play() } catch (_: Exception) {} }, 2500L)
                    cmdHandler.postDelayed({
                        try {
                            val c = activeMediaController()
                            if (c != null && c.playbackState?.state != PlaybackState.STATE_PLAYING) c.transportControls.play()
                        } catch (_: Exception) {}
                    }, 4500L)
                }
            }
            is LaunchResult.AppNotInstalled -> { Log.e(TAG, "Not installed: ${r.pkg}"); sendState("error", cmd.catalogId, cmd.app) }
            is LaunchResult.Error -> { Log.e(TAG, "Error: ${r.reason}"); sendState("error", cmd.catalogId, cmd.app) }
        }
    }

    private fun sendState(status: String, catalogId: String? = null, app: String? = null, title: String? = null) {
        webSocket?.send(buildStateUpdate(status, catalogId, app, title))
    }

    // Monitor périodique des MediaSession actives → permet au dashboard de voir ce qui
    // joue actuellement même si la lecture n'a pas été lancée depuis le Hub (YouTube,
    // Netflix, navigation directe dans Plex, etc.). Réutilise la permission Notification
    // access. Tourne sur cmdHandler pour pas bloquer le thread WS.
    @Volatile private var lastReportedSessionState: String? = null

    // Identité de la carte affichée : package de la session qu'elle décrit, et date
    // du dernier bandeau poussé par le Hub. Sert à détecter qu'une AUTRE app a pris
    // la lecture sous une carte déjà posée (voir reportActiveSession).
    @Volatile private var lastSessionPkg: String? = null
    @Volatile private var lastHubOverlayAtMs: Long = 0L
    // Durée demandée par le Hub pour ce device (0 = carte persistante) : une carte
    // reconstruite doit s'effacer comme l'aurait fait celle qu'elle remplace.
    @Volatile private var lastHubOverlayDuration: Int = 0

    private val sessionMonitor = object : Runnable {
        override fun run() {
            try { reportActiveSession() } catch (e: Exception) { Log.w(TAG, "session monitor", e) }
            cmdHandler.postDelayed(this, 2000L)
        }
    }

    // ── Sessions en pause périmées ──────────────────────────────────────────────
    // Spotify TV (entre autres) ne libère jamais sa MediaSession : elle reste
    // `active=true` en STATE_PAUSED des heures après qu'on a quitté l'app. Comme on
    // comptait toute session en pause comme une lecture en cours, on ne voyait
    // jamais « plus aucune session » : le bandeau TV ne se fermait plus et le Hub
    // croyait à une lecture éternelle (bandeau figé 2h34 sur un titre YouTube avec
    // l'état d'une session Spotify fantôme).
    //
    // Une pause est jugée périmée au-delà de PAUSED_TTL_MS, mesuré sur le plus
    // ancien des deux signaux disponibles : la dernière position publiée par l'app,
    // et l'instant où nous avons vu cette session en pause (pour celles qui
    // republient leur PlaybackState sans que rien n'avance).
    private val pausedSince = java.util.concurrent.ConcurrentHashMap<String, Long>()

    private fun sessionKey(c: android.media.session.MediaController): String =
        "${c.packageName}#${c.sessionToken.hashCode()}"

    private fun isLiveSession(c: android.media.session.MediaController): Boolean {
        val st = c.playbackState ?: return false
        return when (st.state) {
            PlaybackState.STATE_PLAYING, PlaybackState.STATE_BUFFERING -> {
                pausedSince.remove(sessionKey(c))
                true
            }
            PlaybackState.STATE_PAUSED -> {
                val now = SystemClock.elapsedRealtime()
                val seenPausedAt = pausedSince.putIfAbsent(sessionKey(c), now) ?: now
                val reportedAt = st.lastPositionUpdateTime.takeIf { it > 0L } ?: now
                now - minOf(seenPausedAt, reportedAt) <= PAUSED_TTL_MS
            }
            else -> false
        }
    }

    // ── Suivi event-driven des MediaSessions ────────────────────────────────────
    // Au lieu d'attendre le tick de 2s, on s'abonne aux changements : Just Player qui
    // swappe son flux (onMetadataChanged) ou une nouvelle app qui ouvre une session
    // (OnActiveSessionsChangedListener) → on remonte l'info au Hub quasi instantanément.
    @Volatile private var watchedController: android.media.session.MediaController? = null

    private val mediaCallback = object : android.media.session.MediaController.Callback() {
        override fun onMetadataChanged(metadata: android.media.MediaMetadata?) { reportActiveSessionSoon() }
        override fun onPlaybackStateChanged(state: PlaybackState?) { reportActiveSessionSoon() }
        override fun onSessionDestroyed() { reportActiveSessionSoon() }
    }

    private val sessionsChangedListener =
        MediaSessionManager.OnActiveSessionsChangedListener { attachActiveSession() }

    private val reportSoonRunnable = Runnable { try { reportActiveSession() } catch (_: Exception) {} }

    // Coalesce les rafales d'événements (un swap émet plusieurs callbacks) en un seul report.
    private fun reportActiveSessionSoon() {
        cmdHandler.removeCallbacks(reportSoonRunnable)
        cmdHandler.postDelayed(reportSoonRunnable, 150L)
    }

    // (Ré)attache le callback à la session active courante quand elle change.
    private fun attachActiveSession() {
        try {
            val mgr = getSystemService(Context.MEDIA_SESSION_SERVICE) as? MediaSessionManager ?: return
            val component = ComponentName(this, HubNotificationListener::class.java)
            val ctrl = mgr.getActiveSessions(component).firstOrNull { isLiveSession(it) }
            if (ctrl?.sessionToken != watchedController?.sessionToken) {
                watchedController?.let { try { it.unregisterCallback(mediaCallback) } catch (_: Exception) {} }
                watchedController = ctrl
                ctrl?.registerCallback(mediaCallback, cmdHandler)
            }
            reportActiveSessionSoon()
        } catch (_: SecurityException) { /* permission notif pas encore accordée */ }
        catch (e: Exception) { Log.w(TAG, "attachActiveSession: ${e.message}") }
    }

    private fun startSessionListener() {
        try {
            val mgr = getSystemService(Context.MEDIA_SESSION_SERVICE) as? MediaSessionManager ?: return
            val component = ComponentName(this, HubNotificationListener::class.java)
            mgr.addOnActiveSessionsChangedListener(sessionsChangedListener, component, cmdHandler)
            attachActiveSession()
            Log.i(TAG, "Session listener event-driven actif")
        } catch (e: SecurityException) {
            Log.w(TAG, "startSessionListener: permission Notification access manquante")
        } catch (e: Exception) { Log.w(TAG, "startSessionListener: ${e.message}") }
    }

    private fun reportActiveSession() {
        val mgr = getSystemService(Context.MEDIA_SESSION_SERVICE) as? MediaSessionManager ?: return
        val component = ComponentName(this, HubNotificationListener::class.java)
        val sessions = try { mgr.getActiveSessions(component) } catch (_: SecurityException) { return }
        // Les sessions disparues n'ont plus à occuper la table des pauses.
        if (pausedSince.isNotEmpty()) pausedSince.keys.retainAll(sessions.map { sessionKey(it) }.toSet())
        val active = sessions.firstOrNull { isLiveSession(it) }
        if (active == null) {
            lastSessionPkg = null
            if (lastReportedSessionState != "stopped") {
                lastReportedSessionState = "stopped"
                overlay.hidePlayer()
                sendState("stopped")
                webSocket?.send(buildMediaUpdate("stopped", null, null, 0, 0, false, null))
            }
            return
        }

        val pkg = active.packageName
        val title = active.metadata?.getString(android.media.MediaMetadata.METADATA_KEY_TITLE)
            ?: active.metadata?.getString(android.media.MediaMetadata.METADATA_KEY_DISPLAY_TITLE)
        val playbackState = active.playbackState
        val isPaused = playbackState?.state == PlaybackState.STATE_PAUSED
        val isPlaying = playbackState?.state == PlaybackState.STATE_PLAYING ||
                        playbackState?.state == PlaybackState.STATE_BUFFERING
        val state = if (isPaused) "paused" else "playing"
        val appLabel = packageToAppLabel(pkg)

        // Position + durée. Pour PLAYING, position est l'instantané ; on l'extrapole
        // pour pas faire saccader la barre quand on tick toutes les 4s.
        val rawPosition = playbackState?.position ?: 0L
        val positionUpdatedAt = playbackState?.lastPositionUpdateTime ?: 0L
        val position = if (isPlaying && positionUpdatedAt > 0)
            rawPosition + (android.os.SystemClock.elapsedRealtime() - positionUpdatedAt)
        else rawPosition
        val duration = active.metadata?.getLong(android.media.MediaMetadata.METADATA_KEY_DURATION) ?: 0L
        // Seekable = la session expose ACTION_SEEK_TO (faux pour le live TV → pas de
        // scrubber côté Hub, juste play/pause/stop).
        val seekable = ((playbackState?.actions ?: 0L) and PlaybackState.ACTION_SEEK_TO) != 0L

        // Miniature : URI de pochette exposée par la MediaSession (le Hub ne garde que
        // les URL http(s) ; les content:// ne sont pas joignables depuis le Hub).
        val art = active.metadata?.let { md ->
            md.getString(android.media.MediaMetadata.METADATA_KEY_ART_URI)
                ?: md.getString(android.media.MediaMetadata.METADATA_KEY_ALBUM_ART_URI)
                ?: md.getString(android.media.MediaMetadata.METADATA_KEY_DISPLAY_ICON_URI)
        }?.takeIf { it.startsWith("http://") || it.startsWith("https://") }

        // Identité du média telle que l'app la publie. Beaucoup d'apps ne renseignent
        // rien, mais quand c'est là c'est la seule façon de reprendre le bon épisode
        // plus tard (sinon on ne sait que rouvrir l'app).
        val mediaUri = active.metadata?.getString(android.media.MediaMetadata.METADATA_KEY_MEDIA_URI)
            ?.takeIf { it.isNotBlank() }
        val mediaId = active.metadata?.getString(android.media.MediaMetadata.METADATA_KEY_MEDIA_ID)
            ?.takeIf { it.isNotBlank() }

        // Volume courant (stream MUSIC = celui des apps vidéo sur Android TV) en %.
        val am = getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val maxVol = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
        val volPct = if (maxVol > 0) Math.round(am.getStreamVolume(AudioManager.STREAM_MUSIC) * 100f / maxVol) else -1
        // isStreamMute = API 23 ; minSdk 22 → repli sur « volume nul » sous Android 5.1.
        val muted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M)
            am.isStreamMute(AudioManager.STREAM_MUSIC) else volPct == 0

        // La carte à l'écran décrit-elle toujours la bonne app ? updatePlayerStatus ne
        // touche que l'état et la progression : quand une AUTRE app prend la lecture
        // (on quitte YouTube, la session Spotify reprend la main), le titre, le tag et
        // l'affiche restent ceux du média précédent, d'où des cartes incohérentes du
        // genre « YouTube » + « En pause · SPOTIFY ». On la reconstruit alors avec ce
        // que publie la nouvelle session.
        //
        // Deux garde-fous : uniquement si une carte est déjà affichée (ne jamais en
        // faire surgir une que personne n'a demandée, les overlays se désactivent par
        // device), et pas dans la foulée d'un bandeau du Hub, dont le titre et
        // l'affiche valent mieux que des métadonnées souvent vides.
        val previousPkg = lastSessionPkg
        lastSessionPkg = pkg
        val appTookOver = previousPkg != null && previousPkg != pkg
        val hubJustPosted = SystemClock.elapsedRealtime() - lastHubOverlayAtMs < HUB_OVERLAY_GRACE_MS
        if (appTookOver && !hubJustPosted && overlay.isPlayerVisible()) {
            val shownName = displayAppName(pkg, appLabel)
            Log.i(TAG, "Overlay: $previousPkg -> $pkg, carte reconstruite")
            overlay.showPlayer(title ?: shownName, "", shownName, art, "poster", lastHubOverlayDuration)
        }

        // Toujours update l'overlay à chaque tick (sinon la barre de progression ne bouge
        // pas et le badge ⏸/▶ ne reflète pas le state).
        // Le bandeau TV affiche un nom lisible : pour une app que packageToAppLabel ne
        // connaît pas (il renvoie alors le package brut), on prend son nom système.
        // appLabel, lui, reste inchangé côté Hub : il entre dans la clé de « Reprendre ».
        overlay.updatePlayerStatus(isPlaying, isPaused, position, duration, displayAppName(pkg, appLabel))

        // Barre « lecture en cours » du Hub : envoyée à CHAQUE tick (la position avance).
        webSocket?.send(buildMediaUpdate(state, appLabel, title, position, duration, seekable, pkg, art, volPct, muted, mediaUri, mediaId))

        // Anti-spam WS : on n'envoie state_update (notif/dashboard) que si état/title/app
        // ont changé.
        val snapshot = "$state|$pkg|$title"
        if (snapshot == lastReportedSessionState) return
        lastReportedSessionState = snapshot
        Log.i(TAG, "Active session changed: $appLabel ($pkg) — $title — $state")
        sendState(state, null, appLabel, title)
    }

    // MediaController de la session active (pour seek/play/pause ciblés).
    private fun seekWhenReady(pkg: String, positionMs: Long, attempt: Int) {
        if (attempt >= 8) { Log.w(TAG, "seekWhenReady: no session for $pkg"); return }
        cmdHandler.postDelayed({
            try {
                val mgr = getSystemService(Context.MEDIA_SESSION_SERVICE) as MediaSessionManager
                val ctrl = mgr.getActiveSessions(ComponentName(this, HubNotificationListener::class.java))
                    .firstOrNull { it.packageName == pkg }
                val st = ctrl?.playbackState
                val ready = st != null && (st.state == PlaybackState.STATE_PLAYING || st.state == PlaybackState.STATE_PAUSED)
                    && (ctrl.metadata?.getLong(android.media.MediaMetadata.METADATA_KEY_DURATION) ?: 0L) > 0L
                if (!ready) { seekWhenReady(pkg, positionMs, attempt + 1); return@postDelayed }
                // Déjà au bon endroit (l'app a repris d'elle-même) : on ne touche à rien.
                if (kotlin.math.abs(st!!.position - positionMs) > 15_000L) {
                    Log.i(TAG, "seekWhenReady: $pkg ${st.position} -> $positionMs")
                    ctrl!!.transportControls.seekTo(positionMs)
                }
            } catch (e: Exception) { Log.w(TAG, "seekWhenReady: ${e.message}") }
        }, if (attempt == 0) 3000L else 1500L)
    }

    private fun activeMediaController(): android.media.session.MediaController? {
        return try {
            val mgr = getSystemService(Context.MEDIA_SESSION_SERVICE) as? MediaSessionManager ?: return null
            val component = ComponentName(this, HubNotificationListener::class.java)
            mgr.getActiveSessions(component).firstOrNull { isLiveSession(it) }
        } catch (e: Exception) { Log.w(TAG, "activeMediaController: ${e.message}"); null }
    }

    private val displayNames = java.util.concurrent.ConcurrentHashMap<String, String>()
    private fun displayAppName(pkg: String, shortLabel: String): String {
        if (shortLabel != pkg) return shortLabel
        return displayNames.getOrPut(pkg) {
            try { packageManager.getApplicationLabel(packageManager.getApplicationInfo(pkg, 0)).toString() }
            catch (e: Exception) { pkg }
        }
    }

    private fun packageToAppLabel(pkg: String): String = when {
        pkg.startsWith("com.plexapp") -> "plex"
        pkg.startsWith("com.google.android.youtube") -> "youtube"
        pkg == "com.netflix.ninja" || pkg.startsWith("com.netflix") -> "netflix"
        pkg.startsWith("ar.tvplayer") -> "tivimate"
        pkg.startsWith("org.videolan") -> "vlc"
        pkg == "com.brouken.player" -> "justplayer"
        pkg.startsWith("com.mxtech") -> "mxplayer"
        pkg.startsWith("com.spotify") -> "spotify"
        pkg.startsWith("com.disney") -> "disney+"
        pkg.contains("kodi") -> "kodi"
        else -> pkg
    }

    private fun scheduleReconnect() {
        reconnectAttempts++
        val delay = minOf(1000L * reconnectAttempts * reconnectAttempts, maxReconnectDelay)
        updateNotification("Reconnecting in ${delay / 1000}s...")
        // Au plus un reconnect en vol : on annule l'éventuel précédent avant de reprogrammer.
        reconnectHandler.removeCallbacks(reconnectRunnable)
        reconnectHandler.postDelayed(reconnectRunnable, delay)
    }

    private fun detectPlatform(): String {
        val mfr = Build.MANUFACTURER.lowercase()
        val model = Build.MODEL.lowercase()
        return when {
            "amazon" in mfr || "fire" in model -> "fire_tv"
            "nvidia" in mfr || "shield" in model -> "shield"
            else -> "android_tv"
        }
    }

    private fun buildCapabilities(): List<DeviceCapability> {
        val pm = packageManager
        val caps = mutableListOf<DeviceCapability>()

        if (pm.getLaunchIntentForPackage(PlexLauncher.PKG) != null
            || pm.getLeanbackLaunchIntentForPackage(PlexLauncher.PKG) != null)
            caps.add(DeviceCapability("plex", PlexLauncher.PKG, listOf("movie", "episode", "music"), "intent_deep_link"))

        val cfg = hubConfig.get()
        if (cfg != null && cfg.xtreamServer.isNotEmpty() && cfg.xtreamUser.isNotEmpty()) {
            caps.add(DeviceCapability("iptv", "xtream", listOf("live_channel", "vod"), "xtream_direct"))
        } else if (pm.getLaunchIntentForPackage(TiviMateLauncher.PKG) != null) {
            caps.add(DeviceCapability("iptv", TiviMateLauncher.PKG, listOf("live_channel", "vod"), "intent_custom"))
        }

        for (pkg in listOf("org.xbmc.kodi", "tv.kodi.kodi"))
            if (pm.getLaunchIntentForPackage(pkg) != null) {
                caps.add(DeviceCapability("kodi", pkg, listOf("movie", "episode", "music", "vod"), "intent_launch"))
                break
            }

        // Reprise d'un média vu via MediaSession : pas lié à une app précise, l'agent
        // sait rouvrir n'importe quel package installé (et viser l'URI du média si elle
        // est connue). Déclaré pour que le Hub sache qu'il peut proposer « Reprendre »
        // sur les lignes qui n'ont qu'un package.
        caps.add(DeviceCapability("app", "*", listOf("resume_session"), "intent_launch"))

        return caps
    }

    private fun getLocalIp(): String? {
        return try {
            val cm = applicationContext.getSystemService(CONNECTIVITY_SERVICE) as android.net.ConnectivityManager
            val network = cm.activeNetwork ?: return null
            val props = cm.getLinkProperties(network) ?: return null
            props.linkAddresses
                .map { it.address }
                .filterIsInstance<java.net.Inet4Address>()
                .firstOrNull { !it.isLoopbackAddress }
                ?.hostAddress
        } catch (e: Exception) { null }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(CHANNEL_ID, "Hub Agent", NotificationManager.IMPORTANCE_LOW)
                .apply { description = "Hub MediaCenter agent" }
            getSystemService(NotificationManager::class.java).createNotificationChannel(ch)
        }
    }

    private fun buildNotification(status: String): Notification =
        NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Hub Agent")
            .setContentText(status)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setOngoing(true)
            .build()

    private fun updateNotification(status: String) {
        (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
            .notify(NOTIF_ID, buildNotification(status))
        android.os.Handler(mainLooper).post { statusCallback?.invoke(status) }
    }
}
