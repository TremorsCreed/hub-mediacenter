import { useEffect, useState, type CSSProperties } from 'react'
import { ArtworkRef, ownArtworkUrl, fallbackArtworkUrl } from '../lib/artwork'

interface Props extends ArtworkRef {
  /** 'poster' (2:3) ou 'backdrop' (16:9) : pilote le cadrage demandé au backend. */
  variant?: 'poster' | 'backdrop'
  className?: string
  style?: CSSProperties
  alt?: string
  loading?: 'lazy' | 'eager'
  /** URL finalement affichée (teinte du hero, mesure de couleur…). */
  onResolved?: (url: string) => void
}

// Vignette qui a toujours un visuel. On tente d'abord l'image de la source ; si elle
// manque ou casse (URL morte, content:// d'une MediaSession), on bascule sur
// /api/artwork, qui retrouve l'affiche par le titre ou en génère une.
export default function Artwork({ variant = 'poster', className, style, alt, loading = 'lazy', onResolved, ...ref }: Props) {
  const own = ownArtworkUrl(ref)
  const fallback = fallbackArtworkUrl(ref, variant)
  const [src, setSrc] = useState(own || fallback)

  // La source peut changer sous nos pieds (poll du dashboard, changement de média) :
  // on repart de l'image propre plutôt que de rester collé au repli précédent.
  useEffect(() => { setSrc(own || fallback) }, [own, fallback])
  useEffect(() => { onResolved?.(src) }, [src])

  return (
    <img
      src={src}
      alt={alt ?? ref.title ?? ''}
      loading={loading}
      className={className}
      style={style}
      onError={() => { if (src !== fallback) setSrc(fallback) }}
    />
  )
}
