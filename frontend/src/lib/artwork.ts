// Jaquettes : une URL d'image utilisable pour n'importe quel élément, même sans
// visuel propre. Le backend (/api/artwork) retrouve l'affiche par le titre et, en
// dernier recours, génère une vignette colorée : un <img> pointé là ne casse jamais.
import { useEffect, useState } from 'react'
import { api } from '../api'

export interface ArtworkRef {
  /** Valeur brute stockée en base (chemin Plex, URL IPTV, URL absolue…). */
  thumb?: string | null
  /** Source de l'élément : décide comment interpréter `thumb`. */
  app?: string | null
  title?: string | null
  /** 'movie' | 'series' | … : affine la recherche externe. */
  kind?: string | null
  /** Identifiant de média remonté par l'agent (permet la vraie miniature YouTube). */
  mediaId?: string | null
  mediaUri?: string | null
}

// Image propre à l'élément, si la source en fournit une. Chaîne vide sinon.
// On se fie à la forme de la valeur autant qu'au champ `app` : la progression stocke
// indifféremment un chemin Plex relatif, une URL d'affiche IPTV ou une URL de
// pochette remontée par l'agent, et l'`app` associée n'est pas toujours la bonne.
export function ownArtworkUrl(ref: ArtworkRef): string {
  const t = ref.thumb
  if (!t) return ''
  if (ref.app === 'launchbox') return t
  // Un content:// (MediaSession Android) n'est pas joignable depuis le navigateur :
  // autant le traiter comme absent et laisser le repli faire son travail.
  if (/^(content|android\.resource|file):/i.test(t)) return ''
  if (t.startsWith('/library/') || t.startsWith('/photo/') || (ref.app === 'plex' && !/^https?:/i.test(t))) return api.plex.imageUrl(t)
  // Toute URL absolue passe par le proxy image du backend : cache disque et pas de
  // mixed-content derrière le reverse-proxy HTTPS.
  if (/^https?:\/\//i.test(t)) return api.iptv.imageUrl(t)
  return t
}

// Repli : laisse le backend chercher l'affiche puis, s'il ne trouve rien, générer
// une vignette. Réponse toujours en 200, donc pas d'état d'erreur à gérer.
export function fallbackArtworkUrl(ref: ArtworkRef, variant: 'poster' | 'backdrop' = 'poster'): string {
  const p = new URLSearchParams()
  p.set('title', ref.title || '')
  if (ref.kind) p.set('kind', ref.kind)
  if (ref.app) p.set('app', ref.app)
  if (ref.mediaId) p.set('media_id', ref.mediaId)
  if (ref.mediaUri) p.set('media_uri', ref.mediaUri)
  if (variant === 'backdrop') p.set('variant', 'backdrop')
  return `/api/artwork?${p.toString()}`
}

// ── Teinte dominante ─────────────────────────────────────────────────────────
// Lue sur l'image réellement affichée (affiche TMDB comme vignette générée), pour
// que le hero paraisse teinté par son visuel. Côté client : aucune dépendance,
// aucune couleur à stocker, et ça suit automatiquement la jaquette qui change.
const FALLBACK_TINT: [number, number, number] = [63, 63, 70] // zinc-700, neutre

function extract(img: HTMLImageElement): [number, number, number] | null {
  try {
    const n = 24
    const cv = document.createElement('canvas')
    cv.width = n; cv.height = n
    const ctx = cv.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    ctx.drawImage(img, 0, 0, n, n)
    const { data } = ctx.getImageData(0, 0, n, n)
    let r = 0, g = 0, b = 0, w = 0
    for (let i = 0; i < data.length; i += 4) {
      const [pr, pg, pb, pa] = [data[i], data[i + 1], data[i + 2], data[i + 3]]
      if (pa < 128) continue
      const max = Math.max(pr, pg, pb), min = Math.min(pr, pg, pb)
      // Les pixels quasi noirs ou quasi blancs (bandes noires, logos) ne disent rien
      // de la couleur de l'œuvre ; les pixels saturés pèsent davantage.
      if (max < 28 || min > 232) continue
      const weight = 1 + (max - min) / 255 * 3
      r += pr * weight; g += pg * weight; b += pb * weight; w += weight
    }
    if (!w) return null
    return [Math.round(r / w), Math.round(g / w), Math.round(b / w)]
  } catch {
    // Canvas « tainted » : l'image vient d'une origine qui n'autorise pas la lecture.
    return null
  }
}

// Remonte la saturation et borne la luminosité : la moyenne d'une affiche tire vers
// un gris boueux, inexploitable en fond de hero.
function punch([r, g, b]: [number, number, number]): [number, number, number] {
  const avg = (r + g + b) / 3
  const boost = (v: number) => Math.max(0, Math.min(255, Math.round(avg + (v - avg) * 1.8)))
  let [rr, gg, bb] = [boost(r), boost(g), boost(b)]
  const lum = 0.2126 * rr + 0.7152 * gg + 0.0722 * bb
  if (lum < 42) { const k = 42 / Math.max(lum, 1); rr = Math.min(255, rr * k); gg = Math.min(255, gg * k); bb = Math.min(255, bb * k) }
  if (lum > 170) { const k = 170 / lum; rr *= k; gg *= k; bb *= k }
  return [Math.round(rr), Math.round(gg), Math.round(bb)]
}

export function useDominantColor(src: string | undefined): [number, number, number] {
  const [rgb, setRgb] = useState<[number, number, number]>(FALLBACK_TINT)
  useEffect(() => {
    if (!src) { setRgb(FALLBACK_TINT); return }
    let alive = true
    let objectUrl: string | undefined
    // On passe par un blob plutôt que par une Image crossOrigin : une même URL chargée
    // une fois sans CORS et une fois avec donne deux entrées de cache incompatibles
    // dans Chrome, et c'est le <img> affiché qui finit par échouer. Un blob est
    // same-origin par construction, donc le canvas reste lisible sans rien perturber.
    ;(async () => {
      try {
        const blob = await fetch(src).then(r => r.ok ? r.blob() : Promise.reject())
        if (!alive) return
        objectUrl = URL.createObjectURL(blob)
        const img = new Image()
        img.onload = () => { if (alive) { const c = extract(img); setRgb(c ? punch(c) : FALLBACK_TINT) } }
        img.onerror = () => { if (alive) setRgb(FALLBACK_TINT) }
        img.src = objectUrl
      } catch { if (alive) setRgb(FALLBACK_TINT) }
    })()
    return () => { alive = false; if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [src])
  return rgb
}

export const rgba = ([r, g, b]: [number, number, number], a: number) => `rgba(${r}, ${g}, ${b}, ${a})`
