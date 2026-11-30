package dev.tremors.hubagent.model

import org.json.JSONArray
import org.json.JSONObject

data class DeviceCapability(
    val app: String,
    val pkg: String,
    val canReceive: List<String>,
    val launchMethod: String
) {
    fun toJson() = JSONObject().apply {
        put("app", app)
        put("package", pkg)
        put("can_receive", JSONArray(canReceive))
        put("launch_method", launchMethod)
    }
}

data class PlayCommand(
    val catalogId: String,
    val app: String,
    val title: String,
    val plexId: String?,
    val plexServerId: String?,
    val plexWatchUrl: String?,
    val tiviMateChannel: String?,
    val iptvType: String?,
    val streamUrl: String?,
    val iptvContainer: String?,      // conteneur réel (mkv/mp4/ts...) → MIME précis
    val externalUrl: String?,        // Netflix/Disney+/... deep link
    val externalPlatform: String?,   // "netflix" | "disney+" | ...
    // Reprise d'un média repéré via MediaSession, donc lancé hors Hub : on connaît le
    // package et parfois l'URI du média. Aucun launcher spécialisé ne sait les traiter,
    // d'où AppLauncher en dernier recours.
    val targetPackage: String?,
    val mediaUri: String?,
    // Identifiant du média tel que l'app le publie (ex. Crunchyroll : GE00340370FRFR).
    // Sert à reconstruire un lien profond quand l'app ne publie pas d'URI.
    val mediaId: String? = null,
    val player: String? = null,      // lecteur IPTV préféré : auto/mxplayer/vlc/tivimate
    val resumeMs: Long = 0,          // position de départ (transfert « continuer sur… »/reprise)
    val requester: String
) {
    companion object {
        fun fromJson(json: JSONObject, config: HubConfig? = null) = PlayCommand(
            catalogId = json.optString("catalog_id"),
            app = json.optString("app"),
            title = json.optString("title"),
            plexId = json.optString("plex_id").ifEmpty { null },
            plexServerId = config?.plexServerId?.ifEmpty { null },
            plexWatchUrl = json.optString("plex_watch_url").ifEmpty { null },
            tiviMateChannel = json.optString("tivimate_channel").ifEmpty { null },
            iptvType = json.optString("iptv_type").ifEmpty { null },
            streamUrl = json.optString("stream_url").ifEmpty { null },
            iptvContainer = json.optString("iptv_container").ifEmpty { null },
            externalUrl = json.optString("external_url").ifEmpty { null },
            externalPlatform = json.optString("external_platform").ifEmpty { null },
            targetPackage = json.optString("package").ifEmpty { null },
            mediaUri = json.optString("media_uri").ifEmpty { null },
            mediaId = json.optString("media_id").ifEmpty { null },
            player = json.optString("player").ifEmpty { null } ?: config?.iptvPlayer?.ifEmpty { null },
            resumeMs = json.optLong("resume_ms", 0),
            requester = json.optString("requester", "unknown")
        )
    }
}

fun buildRegisterMessage(
    deviceId: String,
    name: String,
    platform: String,
    ip: String?,
    capabilities: List<DeviceCapability>
): String = JSONObject().apply {
    put("type", "register")
    put("device_id", deviceId)
    put("name", name)
    put("platform", platform)
    ip?.let { put("ip", it) }
    put("capabilities", JSONArray(capabilities.map { it.toJson() }))
}.toString()

fun buildStateUpdate(status: String, catalogId: String? = null, app: String? = null, title: String? = null): String =
    JSONObject().apply {
        put("type", "state_update")
        put("status", status)
        catalogId?.let { put("catalog_id", it) }
        app?.let { put("app", it) }
        title?.let { put("title", it) }
    }.toString()

data class HubConfig(
    val xtreamServer: String,
    val xtreamUser: String,
    val xtreamPass: String,
    val xtreamExt: String,
    val plexServerId: String,
    val appMappings: Map<String, String>,
    val iptvPlayer: String = "auto"   // lecteur IPTV préféré du device
) {
    companion object {
        fun fromJson(json: JSONObject) = HubConfig(
            xtreamServer = json.optString("xtream_server"),
            xtreamUser = json.optString("xtream_user"),
            xtreamPass = json.optString("xtream_pass"),
            xtreamExt = json.optString("xtream_ext", "ts"),
            plexServerId = json.optString("plex_server_id"),
            appMappings = json.optJSONObject("app_mappings")?.let { obj ->
                obj.keys().asSequence().associateWith { obj.getString(it) }
            } ?: emptyMap(),
            iptvPlayer = json.optString("iptv_player", "auto").ifEmpty { "auto" }
        )
    }
}

// État de lecture détaillé pour la barre « lecture en cours » du Hub. Envoyé à
// chaque tick du monitor de session (position qui avance), contrairement au
// state_update (anti-spam, seulement sur changement).
fun buildMediaUpdate(
    state: String, app: String?, title: String?,
    positionMs: Long, durationMs: Long, seekable: Boolean, pkg: String?,
    art: String? = null, volume: Int = -1, muted: Boolean = false,
    mediaUri: String? = null, mediaId: String? = null,
): String = JSONObject().apply {
    put("type", "media")
    put("state", state)
    app?.let { put("app", it) }
    title?.let { put("title", it) }
    put("position", positionMs)
    put("duration", durationMs)
    put("seekable", seekable)
    pkg?.let { put("package", it) }
    // Poignée de relecture, quand l'app la publie : permet au Hub de reprendre CE
    // média plus tard, au lieu de seulement rouvrir l'app et espérer.
    mediaUri?.let { put("media_uri", it) }
    mediaId?.let { put("media_id", it) }
    art?.let { put("art", it) }
    if (volume >= 0) put("volume", volume)
    put("muted", muted)
}.toString()

fun buildPing(): String = JSONObject().apply { put("type", "ping") }.toString()
