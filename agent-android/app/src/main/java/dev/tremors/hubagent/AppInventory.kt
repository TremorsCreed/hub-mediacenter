package dev.tremors.hubagent

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.Drawable
import android.os.Build
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream

/**
 * Inventaire des apps lançables du device, pour que le Hub affiche « Crunchyroll » et
 * son logo au lieu de « com.crunchyroll.crunchyroid » (comme l'accueil Android TV).
 *
 * Deux temps, pour ne pas renvoyer ~40 images à chaque reconnexion :
 * 1. `apps` : package, nom, version (léger, envoyé à chaque connexion) ;
 * 2. `app_icon` : icône + bannière TV, seulement pour les packages que le Hub réclame
 *    (nouveaux ou mis à jour) via `need_app_icons`.
 * La visibilité des autres packages vient des <queries> MAIN/LAUNCHER du manifeste.
 */
object AppInventory {

    private data class App(val pkg: String, val label: String, val version: Long)

    private fun launchable(ctx: Context): List<App> {
        val pm = ctx.packageManager
        val seen = LinkedHashMap<String, App>()
        for (cat in listOf(Intent.CATEGORY_LEANBACK_LAUNCHER, Intent.CATEGORY_LAUNCHER)) {
            val intent = Intent(Intent.ACTION_MAIN).addCategory(cat)
            for (ri in pm.queryIntentActivities(intent, 0)) {
                val pkg = ri.activityInfo?.packageName ?: continue
                if (pkg == ctx.packageName || seen.containsKey(pkg)) continue
                val label = try {
                    pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
                } catch (e: Exception) { ri.loadLabel(pm).toString() }
                seen[pkg] = App(pkg, label, versionOf(pm, pkg))
            }
        }
        return seen.values.toList()
    }

    private fun versionOf(pm: PackageManager, pkg: String): Long = try {
        val pi = pm.getPackageInfo(pkg, 0)
        if (Build.VERSION.SDK_INT >= 28) pi.longVersionCode else @Suppress("DEPRECATION") pi.versionCode.toLong()
    } catch (e: Exception) { 0L }

    fun inventoryMessage(ctx: Context): String {
        val arr = JSONArray()
        for (a in launchable(ctx)) {
            arr.put(JSONObject().put("package", a.pkg).put("label", a.label).put("version_code", a.version))
        }
        return JSONObject().put("type", "apps").put("apps", arr).toString()
    }

    /** Message `app_icon` d'un package, ou null s'il n'est plus installé. */
    fun iconMessage(ctx: Context, pkg: String): String? {
        val pm = ctx.packageManager
        return try {
            val icon = pm.getApplicationIcon(pkg)
            // Bannière Android TV (16:9, celle de l'écran d'accueil) : déclarée au niveau
            // de l'app ou seulement sur l'activité leanback, selon les apps.
            val banner = pm.getApplicationBanner(pkg)
                ?: pm.getLeanbackLaunchIntentForPackage(pkg)?.let { i ->
                    pm.resolveActivity(i, 0)?.activityInfo?.loadBanner(pm)
                }
            JSONObject().apply {
                put("type", "app_icon")
                put("package", pkg)
                put("version_code", versionOf(pm, pkg))
                put("icon", toPngB64(icon, 128, 128))
                banner?.let { put("banner", toPngB64(it, 320, 180)) }
            }.toString()
        } catch (e: Exception) { null }
    }

    private fun toPngB64(d: Drawable, w: Int, h: Int): String {
        val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        val c = Canvas(bmp)
        d.setBounds(0, 0, w, h)
        d.draw(c)
        val out = ByteArrayOutputStream()
        bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
        bmp.recycle()
        return Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
    }
}
