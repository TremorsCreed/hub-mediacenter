// /api/jellyfin : médiathèque du Hub servie par Jellyfin (remplace /api/plex).
// Les réponses reprennent EXACTEMENT les formes de /api/plex (ratingKey, thumb,
// viewOffset en ms...) pour que le front garde ses écrans : ratingKey = Id Jellyfin.
// Tout est lu AVEC l'utilisateur Jellyfin du profil Hub actif (en-tête X-User-Id) :
// médiathèques autorisées, « vu » et progression propres à chacun.

import { Router } from 'express'
import {
  jf, jfImage, jfUserIdForHubUser, jfItem, jfPrimary, jfSeriesPoster, jfBackdrop, ticksToMs,
  jellyfinConfigured, jellyfinUrl, isJellyfinId, JellyfinError,
  jellyfinConfigInfo, loadJellyfinConfig, testJellyfin, cleanJellyfinUrl, jfAccountMap,
} from '../jellyfin'
import { db } from '../db'
import { requireAdmin } from '../auth'

const router = Router()

const LIST_FIELDS = 'Overview,PrimaryImageAspectRatio,DateCreated,OfficialRating,CommunityRating'

const userOf = (req: any) => jfUserIdForHubUser((req as any).userId ?? null)

function fail(res: any, e: any) {
  const status = e instanceof JellyfinError ? (e.status === 404 ? 404 : 502) : 502
  res.status(status).json({ error: e?.message || 'jellyfin error' })
}

const typeOf = (t: string) => (t === 'Series' ? 'show' : t === 'Episode' ? 'episode' : t === 'Season' ? 'season' : 'movie')
const secs = (iso?: string) => (iso ? Math.floor(Date.parse(iso) / 1000) : undefined)

// Élément de liste au format PlexItem.
function toItem(it: any) {
  const ud = it.UserData || {}
  return {
    ratingKey: String(it.Id),
    title: it.Name as string,
    year: it.ProductionYear as number | undefined,
    type: typeOf(it.Type),
    thumb: jfPrimary(it),
    art: jfBackdrop(it),
    summary: it.Overview as string | undefined,
    duration: ticksToMs(it.RunTimeTicks) || undefined,
    rating: it.CommunityRating as number | undefined,
    contentRating: it.OfficialRating as string | undefined,
    addedAt: secs(it.DateCreated),
    viewCount: ud.Played ? Math.max(1, Number(ud.PlayCount || 0)) : 0,
    viewOffset: ticksToMs(ud.PlaybackPositionTicks) || undefined,
  }
}

// GET /status
router.get('/status', (_req, res) => {
  res.json({ connected: jellyfinConfigured(), server_url: jellyfinConfigured() ? jellyfinUrl() : null, server_machine_id: null })
})

// ── Connexion au serveur (Admin > Identifiants) ───────────────────────────────

// GET /config : adresse en service, origine (base ou stack). Jamais la clé.
router.get('/config', requireAdmin, (_req, res) => {
  res.json(jellyfinConfigInfo())
})

// POST /config/test { url?, api_key? } : essai sans enregistrement.
router.post('/config/test', requireAdmin, async (req, res) => {
  res.json(await testJellyfin(String(req.body?.url ?? ''), String(req.body?.api_key ?? '')))
})

// PUT /config { url, api_key? } : enregistre après un essai réussi. Clé vide = on garde
// celle déjà enregistrée ; tant que la clé vient de la stack, il faut la saisir.
router.put('/config', requireAdmin, async (req, res) => {
  const url = cleanJellyfinUrl(String(req.body?.url ?? ''))
  const typed = String(req.body?.api_key ?? '').trim()
  if (!url) return res.status(400).json({ error: 'Adresse du serveur requise' })
  const test = await testJellyfin(url, typed)
  if (!test.ok) return res.status(400).json({ error: test.message })
  if (typed) {
    await db.execute({ sql: 'UPDATE jellyfin_config SET url = ?, api_key = ?, updated_at = ? WHERE id = 1', args: [url, typed, Date.now()] })
  } else if (jellyfinConfigInfo().source === 'db') {
    await db.execute({ sql: 'UPDATE jellyfin_config SET url = ?, updated_at = ? WHERE id = 1', args: [url, Date.now()] })
  } else {
    return res.status(400).json({ error: 'Saisis la clé pour enregistrer une adresse différente de celle de la stack' })
  }
  await loadJellyfinConfig()
  res.json({ ok: true, message: test.message, ...jellyfinConfigInfo() })
})

// DELETE /config : oublie les valeurs saisies, retour aux variables de la stack.
router.delete('/config', requireAdmin, async (_req, res) => {
  await db.execute({ sql: "UPDATE jellyfin_config SET url = '', api_key = '', updated_at = ? WHERE id = 1", args: [Date.now()] })
  await loadJellyfinConfig()
  res.json({ ok: true, ...jellyfinConfigInfo() })
})

// GET /accounts : compte Jellyfin associé à chaque profil du Hub (Admin > Profils).
router.get('/accounts', requireAdmin, async (_req, res) => {
  try { res.json(await jfAccountMap()) } catch (e) { fail(res, e) }
})

// GET /sections : médiathèques vidéo visibles par l'utilisateur (TV en direct exclue :
// elle passe par le module IPTV du Hub, branché sur Dispatcharr).
router.get('/sections', async (req, res) => {
  try {
    const uid = await userOf(req)
    const d = await jf<any>(`/Users/${uid}/Views`)
    const out = (d?.Items ?? [])
      .filter((v: any) => v.CollectionType === 'movies' || v.CollectionType === 'tvshows')
      .map((v: any) => ({ id: String(v.Id), title: v.Name as string, type: v.CollectionType === 'tvshows' ? 'show' : 'movie', agent: 'jellyfin' }))
    res.json(out)
  } catch (e) { fail(res, e) }
})

// Tri au format Plex (« champ[:desc] ») → Jellyfin.
const SORTS: Record<string, string> = {
  titleSort: 'SortName', addedAt: 'DateCreated', year: 'ProductionYear,SortName',
  rating: 'CommunityRating,SortName', lastViewedAt: 'DatePlayed', originallyAvailableAt: 'PremiereDate',
}
function sortParams(sort: string): string {
  const [f, dir] = sort.split(':')
  const by = SORTS[f] ?? 'SortName'
  return `SortBy=${by}&SortOrder=${dir === 'desc' ? 'Descending' : 'Ascending'}`
}

// GET /sections/:id/all?start=0&size=50&sort=titleSort&search=
router.get('/sections/:id/all', async (req, res) => {
  const start = Math.max(0, parseInt((req.query.start as string) ?? '0') || 0)
  const size = Math.min(parseInt((req.query.size as string) ?? '50') || 50, 200)
  const sort = (req.query.sort as string) || 'titleSort'
  const search = (req.query.search as string | undefined)?.trim()
  try {
    const uid = await userOf(req)
    const qs = [
      `ParentId=${encodeURIComponent(req.params.id)}`, 'Recursive=true', 'IncludeItemTypes=Movie,Series',
      `StartIndex=${start}`, `Limit=${size}`, sortParams(sort), `Fields=${LIST_FIELDS}`,
      'EnableTotalRecordCount=true', 'ImageTypeLimit=1', 'EnableImageTypes=Primary,Backdrop',
    ]
    if (search) qs.push(`SearchTerm=${encodeURIComponent(search)}`)
    // « Vus récemment » : seulement ce qui a été vu.
    if (sort.startsWith('lastViewedAt')) qs.push('Filters=IsPlayed')
    const d = await jf<any>(`/Users/${uid}/Items?${qs.join('&')}`, { timeoutMs: 20000 })
    const items = (d?.Items ?? []).map(toItem)
    res.json({ total: d?.TotalRecordCount ?? items.length, start, size, items })
  } catch (e) { fail(res, e) }
})

// GET /onDeck?limit=20 : « Reprendre » de l'utilisateur (en cours) + épisodes
// suivants des séries entamées (NextUp), comme le « On Deck » de Plex.
router.get('/onDeck', async (req, res) => {
  const limit = Math.min(parseInt((req.query.limit as string) ?? '20') || 20, 50)
  try {
    const uid = await userOf(req)
    const fields = 'Overview'
    const [resume, nextUp] = await Promise.all([
      jf<any>(`/Users/${uid}/Items/Resume?Limit=${limit}&MediaTypes=Video&Fields=${fields}&EnableTotalRecordCount=false`),
      jf<any>(`/Shows/NextUp?userId=${uid}&Limit=${limit}&Fields=${fields}&EnableTotalRecordCount=false&DisableFirstEpisode=true`).catch(() => ({ Items: [] })),
    ])
    const seenSeries = new Set<string>()
    const out: any[] = []
    const push = (it: any, viewedAt: number | undefined) => {
      if (it.Type === 'Episode' && it.SeriesId) {
        if (seenSeries.has(it.SeriesId)) return
        seenSeries.add(it.SeriesId)
      }
      out.push({
        ...toItem(it),
        type: typeOf(it.Type),
        // Épisode : affiche de la série (comme grandparentThumb chez Plex).
        thumb: it.Type === 'Episode' ? jfSeriesPoster(it) : jfPrimary(it),
        viewedAt,
        grandparentTitle: it.SeriesName as string | undefined,
        parentIndex: it.ParentIndexNumber as number | undefined,
        index: it.IndexNumber as number | undefined,
      })
    }
    for (const it of resume?.Items ?? []) push(it, secs(it.UserData?.LastPlayedDate))
    // NextUp n'a pas de date : on le range après les reprises, dans l'ordre Jellyfin
    // (série vue le plus récemment d'abord).
    for (const it of nextUp?.Items ?? []) push(it, undefined)
    res.json(out.slice(0, limit))
  } catch (e) { fail(res, e) }
})

// GET /show/:id : série + saisons + épisodes (vus / position de l'utilisateur).
router.get('/show/:id', async (req, res) => {
  try {
    const uid = await userOf(req)
    const id = req.params.id
    const [show, seasons, episodes] = await Promise.all([
      jfItem(uid, id, 'Overview,RecursiveItemCount'),
      jf<any>(`/Shows/${id}/Seasons?userId=${uid}&Fields=ItemCounts`),
      jf<any>(`/Shows/${id}/Episodes?userId=${uid}&Fields=Overview`, { timeoutMs: 20000 }),
    ])
    const bySeason = new Map<string, any[]>()
    for (const ep of episodes?.Items ?? []) {
      const k = String(ep.SeasonId ?? '')
      if (!bySeason.has(k)) bySeason.set(k, [])
      bySeason.get(k)!.push(ep)
    }
    const seasonsOut = (seasons?.Items ?? [])
      .sort((a: any, b: any) => (a.IndexNumber ?? 0) - (b.IndexNumber ?? 0))
      .map((s: any) => {
        const eps = (bySeason.get(String(s.Id)) ?? []).sort((a, b) => (a.IndexNumber ?? 0) - (b.IndexNumber ?? 0))
        return {
          ratingKey: String(s.Id),
          season_number: Number(s.IndexNumber ?? 0),
          title: s.Name as string,
          thumb: jfPrimary(s),
          episode_count: eps.length,
          viewed_count: eps.filter(e => e.UserData?.Played).length,
          episodes: eps.map(ep => ({
            ratingKey: String(ep.Id),
            episode_number: Number(ep.IndexNumber ?? 0),
            title: ep.Name as string,
            summary: ep.Overview as string | undefined,
            duration: ticksToMs(ep.RunTimeTicks) || undefined,
            viewOffset: ticksToMs(ep.UserData?.PlaybackPositionTicks) || undefined,
            viewCount: ep.UserData?.Played ? Math.max(1, Number(ep.UserData?.PlayCount || 0)) : 0,
            thumb: jfPrimary(ep),
            air_date: ep.PremiereDate ? String(ep.PremiereDate).slice(0, 10) : undefined,
            rating: ep.CommunityRating as number | undefined,
          })),
        }
      })
    const allEps = episodes?.Items ?? []
    res.json({
      info: {
        ratingKey: String(show.Id),
        title: show.Name as string,
        year: show.ProductionYear as number | undefined,
        thumb: jfPrimary(show),
        art: jfBackdrop(show),
        summary: show.Overview as string | undefined,
        rating: show.CommunityRating as number | undefined,
        contentRating: show.OfficialRating as string | undefined,
        leafCount: allEps.length,
        viewedLeafCount: allEps.filter((e: any) => e.UserData?.Played).length,
      },
      seasons: seasonsOut,
    })
  } catch (e) { fail(res, e) }
})

// GET /movie/:id : fiche détaillée (aperçu avant lancement).
router.get('/movie/:id', async (req, res) => {
  try {
    const uid = await userOf(req)
    const m = await jfItem(uid, req.params.id)
    const people = (kind: string, max = 0) => {
      const t = (m.People ?? []).filter((p: any) => p.Type === kind).map((p: any) => String(p.Name))
      return max > 0 ? t.slice(0, max) : t
    }
    res.json({
      ratingKey: String(m.Id),
      title: m.Name as string,
      originalTitle: m.OriginalTitle as string | undefined,
      tagline: (m.Taglines ?? [])[0] as string | undefined,
      year: m.ProductionYear as number | undefined,
      duration: ticksToMs(m.RunTimeTicks) || undefined,
      rating: m.CommunityRating as number | undefined,
      audienceRating: m.CriticRating != null ? Number(m.CriticRating) / 10 : undefined,
      contentRating: m.OfficialRating as string | undefined,
      studio: (m.Studios ?? [])[0]?.Name as string | undefined,
      thumb: jfPrimary(m),
      art: jfBackdrop(m),
      summary: m.Overview as string | undefined,
      viewOffset: ticksToMs(m.UserData?.PlaybackPositionTicks) || undefined,
      genres: (m.Genres ?? []) as string[],
      directors: people('Director'),
      cast: people('Actor', 10),
      countries: (m.ProductionLocations ?? []) as string[],
    })
  } catch (e) { fail(res, e) }
})

// GET /image?path=/Items/{id}/Images/{Primary|Backdrop} : proxy d'image (clé API
// côté serveur). Taille bornée : une affiche n'a pas besoin de l'original 4K.
router.get('/image', async (req, res) => {
  const path = String(req.query.path ?? '')
  const m = path.match(/^\/Items\/([0-9a-f]{32})\/Images\/(Primary|Backdrop|Thumb|Logo)(?:\/\d+)?$/i)
  if (!m || !isJellyfinId(m[1])) return res.status(400).end()
  const kind = m[2].toLowerCase()
  const size = kind === 'backdrop' ? 'maxWidth=1920' : 'maxHeight=900'
  try {
    const r = await jfImage(`${path}?${size}&quality=90`)
    if (!r.ok) return res.status(r.status).end()
    res.set('Content-Type', r.headers.get('content-type') ?? 'image/jpeg')
    res.set('Cache-Control', 'public, max-age=86400')
    res.send(Buffer.from(await r.arrayBuffer()))
  } catch {
    res.status(502).end()
  }
})

export default router
