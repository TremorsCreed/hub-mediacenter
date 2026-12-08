import { useEffect, useState } from 'react'
import { api, CATALOGS_CHANGED, type HubModule } from './api'

// Liste des modules (nom choisi par l'admin, programme d'origine), partagée entre le
// menu, les pages de catalogue et la mention « Propulsé par ». Une seule requête pour
// tout l'écran, relancée quand un module change.
let cache: HubModule[] = []
let inflight: Promise<HubModule[]> | null = null
const subs = new Set<(m: HubModule[]) => void>()

export function refreshModules(): Promise<HubModule[]> {
  if (!inflight) {
    inflight = api.modules.list()
      .then(list => { cache = list; subs.forEach(f => f(list)); return list })
      .catch(() => cache)
      .finally(() => { inflight = null })
  }
  return inflight
}

if (typeof window !== 'undefined') window.addEventListener(CATALOGS_CHANGED, () => { refreshModules() })

export function useModules(): HubModule[] {
  const [mods, setMods] = useState(cache)
  useEffect(() => {
    subs.add(setMods)
    if (!cache.length) refreshModules(); else setMods(cache)
    return () => { subs.delete(setMods) }
  }, [])
  return mods
}

// Nom à afficher pour un module, avec un repli tant que la liste n'est pas arrivée.
export function useModuleLabel(id: string, fallback: string): string {
  return useModules().find(m => m.id === id)?.label ?? fallback
}
