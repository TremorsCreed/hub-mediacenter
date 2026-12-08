// Proxy de jaquette de repli : /api/artwork?title=… renvoie TOUJOURS une image.
// Servir par le backend plutôt que de laisser le navigateur taper TMDB directement
// évite le mixed-content derrière le reverse-proxy HTTPS, garde la clé API côté
// serveur, et permet le cache disque (mêmes bénéfices que pour les vignettes IPTV).
import { Router } from 'express'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveArtwork, placeholderSvg, placeholderHue, cleanTitle, tmdbConfigured } from '../artwork'
import { isDead, markDead } from '../imageNegCache'

const router = Router()

const CACHE_DIR = join(process.env.DATA_DIR || (process.env.DB_PATH ? dirname(process.env.DB_PATH) : process.cwd()), 'artwork-cache')
if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true })

function sendCached(res: any, buf: Buffer, ct: string, tag: string) {
  res.set('Content-Type', ct)
  res.set('Cache-Control', 'public, max-age=2592000, immutable')
  res.set('X-Artwork', tag)
  res.send(buf)
}

// Sert l'image distante trouvée, en la gardant sur disque : une affiche TMDB ne change
// jamais, inutile de repasser par le réseau au prochain rendu du dashboard.
async function proxyRemote(res: any, url: string, source: string): Promise<boolean> {
  const hash = createHash('md5').update(url).digest('hex')
  const file = join(CACHE_DIR, hash)
  const ctFile = join(CACHE_DIR, hash + '.ct')
  if (existsSync(file)) {
    try {
      sendCached(res, readFileSync(file), existsSync(ctFile) ? readFileSync(ctFile, 'utf-8') : 'image/jpeg', `${source}-disk`)
      return true
    } catch { /* on retombe sur le fetch */ }
  }
  if (isDead(hash)) return false
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(6000) } as any)
    if (!r.ok) { markDead(hash); return false }
    const ct = r.headers.get('content-type') ?? 'image/jpeg'
    const buf = Buffer.from(await r.arrayBuffer())
    try { writeFileSync(file, buf); writeFileSync(ctFile, ct) } catch {}
    sendCached(res, buf, ct, source)
    return true
  } catch {
    markDead(hash)
    return false
  }
}

// GET /api/artwork?title=…&kind=movie|series&app=…&media_id=…&media_uri=…&variant=poster|backdrop
// Répond 200 dans tous les cas : si rien ne résout, une vignette générée. Les appelants
// peuvent donc pointer un <img> dessus sans gérer d'état d'erreur.
router.get('/', async (req, res) => {
  const title = String(req.query.title ?? '')
  const variant = req.query.variant === 'backdrop' ? 'backdrop' : 'poster'
  const art = await resolveArtwork({
    title,
    kind: req.query.kind ? String(req.query.kind) : undefined,
    app: req.query.app ? String(req.query.app) : undefined,
    media_id: req.query.media_id ? String(req.query.media_id) : undefined,
    media_uri: req.query.media_uri ? String(req.query.media_uri) : undefined,
  })
  // Un backdrop manquant retombe sur l'affiche (et inversement) : mieux vaut la bonne
  // œuvre au mauvais cadrage qu'une vignette générique.
  const url = variant === 'backdrop' ? (art.backdrop || art.poster) : (art.poster || art.backdrop)
  if (url && await proxyRemote(res, url, art.source)) return

  // Repli : image générée. Cache court, pour que l'ajout d'une clé TMDB (ou l'arrivée
  // d'un identifiant YouTube) se voie sans attendre l'expiration d'un cache d'un mois.
  const svg = variant === 'backdrop' ? placeholderSvg(title, 780, 440) : placeholderSvg(title, 500, 750)
  res.set('Content-Type', 'image/svg+xml')
  res.set('Cache-Control', 'public, max-age=3600')
  res.set('X-Artwork', 'placeholder')
  res.send(svg)
})

// GET /api/artwork/info?title=… — version JSON (sans les octets) : utile pour savoir
// si une vraie jaquette existe, et pour la teinte du repli quand aucune image n'est
// chargée (le hero doit rester coloré même sans visuel).
router.get('/info', async (req, res) => {
  const title = String(req.query.title ?? '')
  const art = await resolveArtwork({
    title,
    kind: req.query.kind ? String(req.query.kind) : undefined,
    app: req.query.app ? String(req.query.app) : undefined,
    media_id: req.query.media_id ? String(req.query.media_id) : undefined,
    media_uri: req.query.media_uri ? String(req.query.media_uri) : undefined,
  })
  res.set('Cache-Control', 'public, max-age=900')
  res.json({
    found: art.source !== 'none',
    source: art.source,
    tmdb_id: art.tmdb_id ?? null,
    hue: placeholderHue(cleanTitle(title)),
    tmdb_configured: await tmdbConfigured(),
  })
})

export default router
