package dev.tremors.hubagent.launchers

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Log
import dev.tremors.hubagent.model.PlayCommand

/**
 * Dernier recours : relance un média repéré via MediaSession, donc lancé hors Hub
 * (Netflix, Crunchyroll, YouTube, Prime...). Les launchers spécialisés ne savent
 * traiter que les sources que le Hub pilote lui-même ; ici on n'a que le package,
 * et parfois l'URI du média publiée par l'app.
 *
 * Deux niveaux, du meilleur au moins bon :
 * 1. ACTION_VIEW sur l'URI du média (publiée par l'app, ou reconstruite depuis son
 *    media_id pour les apps connues), restreint au package : reprend LE média.
 * 2. Intent de lancement du package : rouvre l'app, qui reprend en général d'elle-même
 *    sur son propre « continuer à regarder », mais sans garantie et jamais à la seconde.
 *
 * Doit rester en fin de `buildLaunchers()` : `canHandle` est volontairement large.
 */
class AppLauncher : BaseLauncher {
    override val appId = "app"

    companion object {
        private const val TAG = "AppLauncher"

        // Liens profonds connus, construits depuis le media_id publié par l'app.
        // Vérifiés sur le Shield : Crunchyroll ouvre directement le lecteur, même à
        // froid, sans passer par l'écran « Qui regarde ? ».
        private val DEEP_LINKS = mapOf(
            "com.crunchyroll.crunchyroid" to "crunchyroll://episode/{id}",
        )

        /** Vrai quand la commande vise un média précis (pas une simple réouverture). */
        fun targetsMedia(cmd: PlayCommand): Boolean =
            !cmd.mediaUri.isNullOrEmpty() ||
                (!cmd.mediaId.isNullOrEmpty() && DEEP_LINKS.containsKey(cmd.targetPackage))
    }

    override fun canHandle(cmd: PlayCommand) = !cmd.targetPackage.isNullOrEmpty()

    override fun launch(ctx: Context, cmd: PlayCommand): LaunchResult {
        val pkg = cmd.targetPackage ?: return LaunchResult.Error("no package in command")
        val pm = ctx.packageManager
        // Beaucoup d'apps Android TV n'ont que la categorie LEANBACK_LAUNCHER : pour
        // elles getLaunchIntentForPackage renvoie null alors que l'app est bien la.
        val launchIntent = pm.getLeanbackLaunchIntentForPackage(pkg)
            ?: pm.getLaunchIntentForPackage(pkg)
            ?: return LaunchResult.AppNotInstalled(pkg)

        // Niveau 1 : l'app a publié une URI de média, on tente de l'ouvrir chez elle.
        // Beaucoup d'apps exposent une URI interne non résoluble ; en cas d'échec on
        // retombe sans bruit sur la simple réouverture plutôt que de ne rien faire.
        val uri = cmd.mediaUri
            ?: cmd.mediaId?.let { id -> DEEP_LINKS[pkg]?.replace("{id}", Uri.encode(id)) }
        if (!uri.isNullOrEmpty()) {
            try {
                val view = Intent(Intent.ACTION_VIEW, Uri.parse(uri)).apply {
                    setPackage(pkg)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                if (view.resolveActivity(pm) != null) {
                    ctx.startActivity(view)
                    Log.i(TAG, "Resumed $pkg via media uri")
                    return LaunchResult.Success
                }
                Log.i(TAG, "No activity for media uri in $pkg, falling back to launch")
            } catch (e: Exception) {
                Log.w(TAG, "Media uri failed for $pkg: ${e.message}, falling back to launch")
            }
        }

        // Niveau 2 : réouverture simple.
        return try {
            ctx.startActivity(launchIntent.apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) })
            Log.i(TAG, "Launched $pkg")
            LaunchResult.Success
        } catch (e: Exception) {
            LaunchResult.Error("Failed to launch $pkg: ${e.message}")
        }
    }
}
