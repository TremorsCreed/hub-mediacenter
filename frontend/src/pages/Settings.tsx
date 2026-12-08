import { Link } from 'react-router-dom'
import { Lock } from 'lucide-react'

// Réglages de l'admin. Le compte Plex et les sources IPTV vivent dans Identifiants.
export default function Settings() {
  return (
    <div className="space-y-6 max-w-lg">
      <h1 className="text-2xl font-bold tracking-tight">Réglages</h1>

      <div className="bg-zinc-900 border border-zinc-800 rounded-lg p-5 space-y-3">
        <div className="flex items-center gap-2">
          <Lock size={16} className="text-amber-400" />
          <span className="font-medium text-sm">Sécurité</span>
        </div>
        <p className="text-xs text-zinc-500">
          Le PIN administrateur protège cette section et les catégories verrouillées. Il se change dans Profils,
          avec le bouton « PIN » sur la ligne d'un administrateur, de 4 à 8 chiffres : préfère 6 chiffres ou plus. Après 5 essais
          ratés, la saisie est bloquée 1 minute, puis de plus en plus longtemps.
        </p>
        <p className="text-xs text-zinc-500">
          Une session admin dure 8 heures et reste valable après une mise à jour du Hub. « Verrouiller » la ferme tout de suite.
        </p>
        <Link to="/admin/profiles" className="inline-flex items-center gap-1.5 text-sm bg-zinc-800 hover:bg-zinc-700 text-zinc-200 rounded px-3 py-2 transition-colors">
          Changer le PIN dans Profils
        </Link>
      </div>

      <p className="text-xs text-zinc-500">
        Le compte Plex et les sources IPTV se règlent dans{' '}
        <Link to="/admin/credentials" className="text-amber-400 hover:underline">Identifiants</Link>.
      </p>
    </div>
  )
}
