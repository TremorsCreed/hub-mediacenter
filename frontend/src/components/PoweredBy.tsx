import type { ModuleProduct } from '../api'

// Rend à César : le contenu d'un module vient d'un autre programme, le Hub ne fait
// que l'afficher. Logo (quand on en a un) + nom, avec un lien vers le projet.
export default function PoweredBy({ product, className = '' }: { product: ModuleProduct; className?: string }) {
  return (
    <a
      href={product.url}
      target="_blank"
      rel="noreferrer"
      title={`Ce catalogue affiche le contenu de ${product.name}`}
      className={`inline-flex items-center gap-1.5 text-[11px] text-zinc-500 hover:text-zinc-300 transition-colors ${className}`}
    >
      Propulsé par
      {product.logo && <img src={product.logo} alt="" className="h-4 w-4 object-contain" />}
      <span className="font-medium text-zinc-400">{product.name}</span>
    </a>
  )
}
