// Suggestions « Pour toi » : libellés des familles, chargement du résultat (avec
// interrogation toutes les 5 s pendant un calcul), retours optimistes avec annulation,
// et lancement d'un titre disponible dans Jellyfin.
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { SkipForward, CirclePause, Tv, Film, Repeat, type LucideIcon } from 'lucide-react'
import { api, type RecoCard, type RecoFamily, type RecoResponse, type RecoVerdict } from '../api'
import { useUser } from '../UserContext'
import { useCurrentDeviceId } from '../usePersistentDevice'

export const FAMILY_META: Record<RecoFamily, { label: string; icon: LucideIcon }> = {
  suite: { label: 'La suite est sortie', icon: SkipForward },
  coupee: { label: 'Restées en plan', icon: CirclePause },
  series: { label: 'Séries pour toi', icon: Tv },
  films: { label: 'Films pour toi', icon: Film },
  seconde_chance: { label: 'Une seconde chance ?', icon: Repeat },
}
export const FAMILY_ORDER: RecoFamily[] = ['suite', 'coupee', 'series', 'films', 'seconde_chance']

export const sameCard = (a: Pick<RecoCard, 'kind' | 'tmdb_id'>, b: Pick<RecoCard, 'kind' | 'tmdb_id'>) =>
  a.kind === b.kind && a.tmdb_id === b.tmdb_id
export const cardKey = (c: Pick<RecoCard, 'kind' | 'tmdb_id'>) => `${c.kind}:${c.tmdb_id}`

function without(d: RecoResponse | null, card: RecoCard): RecoResponse | null {
  if (!d) return d
  const rows = d.rows
    ? (Object.fromEntries(Object.entries(d.rows).map(([k, l]) => [k, l.filter(c => !sameCard(c, card))])) as RecoResponse['rows'])
    : null
  return { ...d, featured: d.featured.filter(c => !sameCard(c, card)), rows }
}

export interface RecoUndo { card: RecoCard; verdict: RecoVerdict; before: RecoResponse | null }

const UNDO_MS = 6000
const POLL_MS = 5000

// enabled = false : aucun appel (un accueil sans rangée de suggestions ne déclenche
// pas de calcul).
export function useReco(enabled = true) {
  const { currentUser } = useUser()
  const [data, setData] = useState<RecoResponse | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [undo, setUndo] = useState<RecoUndo | null>(null)
  const dataRef = useRef<RecoResponse | null>(null)
  dataRef.current = data

  const load = useCallback(() => {
    return api.reco.get()
      .then(d => { setData(d); setLoadError(null) })
      .catch(e => setLoadError((e as Error).message || 'Erreur de chargement'))
  }, [])

  useEffect(() => {
    if (!enabled) return
    setData(null)
    load()
  }, [currentUser?.id, enabled, load])

  // Pendant un calcul, on interroge le backend toutes les 5 secondes.
  useEffect(() => {
    if (!enabled || data?.status !== 'computing') return
    const t = setInterval(load, POLL_MS)
    return () => clearInterval(t)
  }, [enabled, data?.status, load])

  useEffect(() => {
    if (!undo) return
    const t = setTimeout(() => setUndo(null), UNDO_MS)
    return () => clearTimeout(t)
  }, [undo])

  // Retrait immédiat de la carte, puis enregistrement. Échec : on remet l'état d'avant.
  const sendFeedback = useCallback(async (card: RecoCard, verdict: RecoVerdict) => {
    const before = dataRef.current
    setData(d => without(d, card))
    setUndo({ card, verdict, before })
    try {
      await api.reco.feedback(card.kind, card.tmdb_id, verdict)
    } catch (e) {
      setData(before)
      setUndo(null)
      throw e
    }
  }, [])

  const undoFeedback = useCallback(async () => {
    const u = undo
    if (!u) return
    setUndo(null)
    if (u.before) setData(u.before)
    try { await api.reco.undoFeedback(u.card.kind, u.card.tmdb_id) } catch { /* l'état serveur sera relu */ }
    load()
  }, [undo, load])

  const refresh = useCallback(async () => {
    const r = await api.reco.refresh()
    if (!r.ok) {
      setData(d => ({ ...(d ?? { computed_at: null, featured: [], rows: null, stats: null }), status: 'error', error: r.error ?? null }))
      return
    }
    setData(d => ({ ...(d ?? { computed_at: null, featured: [], rows: null, stats: null, error: null }), status: 'computing', error: null }))
  }, [])

  return { data, loadError, undo, sendFeedback, undoFeedback, dismissUndo: () => setUndo(null), refresh, reload: load }
}

// « Regarder » : un film part directement sur le lecteur choisi ; une série ouvre sa
// fiche dans la médiathèque Jellyfin du Hub (choix de l'épisode).
export function useRecoWatch(flash: (msg: string, ok: boolean) => void) {
  const navigate = useNavigate()
  const deviceId = useCurrentDeviceId()
  return useCallback(async (card: RecoCard) => {
    if (!card.jellyfin_id) return
    if (card.kind === 'tv') {
      navigate('/catalog/plex', { state: { openShow: { ratingKey: card.jellyfin_id, title: card.title } } })
      return
    }
    if (!deviceId) { flash('Choisis un lecteur dans la barre de lecture', false); return }
    try {
      const r = await api.play({
        plex_id: card.jellyfin_id, title: card.title, thumb: `/Items/${card.jellyfin_id}/Images/Primary`,
        app: 'plex', device_id: deviceId, requester: 'manual',
      })
      flash(`Lecture lancée : ${r.title}`, true)
    } catch (e) {
      flash(`Échec : ${(e as Error).message}`, false)
    }
  }, [navigate, deviceId, flash])
}

// Mélange court pour l'accueil : la une, puis les meilleures séries et films en
// alternance, sans doublon.
export function recoTopMix(d: RecoResponse | null, max = 10): RecoCard[] {
  if (!d?.rows) return []
  const out: RecoCard[] = []
  const seen = new Set<string>()
  const add = (c: RecoCard | undefined) => {
    if (!c || out.length >= max || seen.has(cardKey(c))) return
    seen.add(cardKey(c)); out.push(c)
  }
  d.featured.forEach(add)
  const series = d.rows.series ?? [], films = d.rows.films ?? []
  for (let i = 0; out.length < max && (i < series.length || i < films.length); i++) {
    add(series[i]); add(films[i])
  }
  return out
}
