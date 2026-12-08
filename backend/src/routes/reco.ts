// /api/reco : suggestions « Pour toi » du profil actif (en-tête X-User-Id).
// Le calcul tourne toujours en tâche de fond (reco/service.ts) : ces routes ne font que
// lire le résultat stocké, le relancer ou enregistrer les retours.

import { Router } from 'express'
import { z } from 'zod'
import { db } from '../db'
import { requireAdmin } from '../auth'
import {
  getReco, startCompute, addFeedback, removeFeedback, insertHistory, invalidate, historyStats, dateToMs,
  tmdbReady, TMDB_MISSING_MSG, type HistRow,
} from '../reco/service'
import { startNetflixImport, netflixJob } from '../reco/netflixImport'

const router = Router()

const userOf = (req: any): number | null => (req as any).userId ?? null
const needUser = (res: any) => res.status(400).json({ error: 'Profil requis (en-tête X-User-Id).' })

// GET / : résultat stocké + statut. Relance un calcul en fond s'il manque ou a plus de 24 h.
router.get('/', async (req, res) => {
  const uid = userOf(req)
  if (uid == null) return needUser(res)
  try {
    res.json(await getReco(uid))
  } catch (e) {
    res.status(500).json({ error: (e as Error).message })
  }
})

// POST /refresh : force un recalcul en fond.
router.post('/refresh', async (req, res) => {
  const uid = userOf(req)
  if (uid == null) return needUser(res)
  if (!(await tmdbReady())) return res.json({ ok: false, status: 'error', error: TMDB_MISSING_MSG })
  startCompute(uid)
  res.json({ ok: true, status: 'computing' })
})

const FeedbackSchema = z.object({
  kind: z.enum(['movie', 'tv']),
  tmdb_id: z.coerce.number().int().positive(),
  verdict: z.enum(['no', 'seen']),
})

// POST /feedback {kind, tmdb_id, verdict} : enregistre le retour et retire le titre du
// résultat stocké tout de suite (pas de recalcul complet).
router.post('/feedback', async (req, res) => {
  const uid = userOf(req)
  if (uid == null) return needUser(res)
  const p = FeedbackSchema.safeParse(req.body)
  if (!p.success) return res.status(400).json({ error: 'Retour invalide.' })
  try {
    const removed = await addFeedback(uid, p.data.kind, p.data.tmdb_id, p.data.verdict)
    res.json({ ok: true, removed })
  } catch (e) {
    res.status(500).json({ error: (e as Error).message })
  }
})

// DELETE /feedback?kind=&tmdb_id= : annule un retour (la carte reprend sa place).
router.delete('/feedback', async (req, res) => {
  const uid = userOf(req)
  if (uid == null) return needUser(res)
  const p = FeedbackSchema.omit({ verdict: true }).safeParse(req.query)
  if (!p.success) return res.status(400).json({ error: 'Paramètres invalides.' })
  try {
    const restored = await removeFeedback(uid, p.data.kind, p.data.tmdb_id)
    res.json({ ok: true, restored })
  } catch (e) {
    res.status(500).json({ error: (e as Error).message })
  }
})

// POST /history/import (admin) {user_id, source, items} : items au format canonique
// { kind: 'episode' | 'movie', tmdb_id, season, episode, date: 'AAAA-MM-JJ' }.
// Le corps peut être gros (10 ans d'historique) : limite élargie dans index.ts.
const ImportSchema = z.object({
  user_id: z.coerce.number().int().positive(),
  source: z.enum(['netflix', 'jellyfin', 'hub']),
  items: z.array(z.object({
    kind: z.enum(['episode', 'movie']),
    tmdb_id: z.coerce.number().int().positive(),
    season: z.coerce.number().int().min(0).nullish(),
    episode: z.coerce.number().int().min(0).nullish(),
    date: z.string(),
  })).max(200000),
})

router.post('/history/import', requireAdmin, async (req, res) => {
  const p = ImportSchema.safeParse(req.body)
  if (!p.success) return res.status(400).json({ error: 'Import invalide.', details: p.error.issues.slice(0, 5) })
  const { user_id, source, items } = p.data
  try {
    const { rows } = await db.execute({ sql: 'SELECT id FROM users WHERE id = ?', args: [user_id] })
    if (!rows.length) return res.status(404).json({ error: 'Profil introuvable.' })
    const valid: HistRow[] = []
    let skipped = 0
    for (const it of items) {
      const at = dateToMs(it.date)
      if (at == null || (it.kind === 'episode' && (it.season == null || it.episode == null))) { skipped++; continue }
      valid.push({ kind: it.kind, tmdb_id: it.tmdb_id, season: it.season ?? 0, episode: it.episode ?? 0, watched_at: at })
    }
    const inserted = await insertHistory(user_id, source, valid)
    await invalidate(user_id)
    res.json({ ok: true, received: items.length, inserted, duplicates: valid.length - inserted, skipped })
  } catch (e) {
    res.status(500).json({ error: (e as Error).message })
  }
})

// POST /history/netflix : import en tâche de fond du CSV Netflix d'un profil
// (« Pour toi » + historique Trakt si le profil est lié). Suivi via GET.
router.post('/history/netflix', requireAdmin, async (req, res) => {
  const p = z.object({ user_id: z.coerce.number().int().positive(), csv: z.string().min(10).max(20_000_000) }).safeParse(req.body)
  if (!p.success) return res.status(400).json({ error: 'Profil et fichier CSV requis.' })
  try {
    const { rows } = await db.execute({ sql: 'SELECT id FROM users WHERE id = ?', args: [p.data.user_id] })
    if (!rows.length) return res.status(404).json({ error: 'Profil introuvable.' })
    res.json(await startNetflixImport(p.data.user_id, p.data.csv))
  } catch (e) {
    res.status(400).json({ error: (e as Error).message })
  }
})

router.get('/history/netflix/:userId', requireAdmin, (req, res) => {
  res.json(netflixJob(Number(req.params.userId)))
})

// GET /history/stats : nombre d'éléments par source pour le profil courant.
router.get('/history/stats', async (req, res) => {
  const uid = userOf(req)
  if (uid == null) return needUser(res)
  try {
    res.json(await historyStats(uid))
  } catch (e) {
    res.status(500).json({ error: (e as Error).message })
  }
})

export default router
