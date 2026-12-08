import { Router } from 'express'
import { haConfig, haEchoPlayers, HaError } from '../modules/homeassistant'

const router = Router()

// GET /api/homeassistant/players : les Echo que le Hub peut viser. Liste vide si le
// module est éteint, pour que l'écran n'ait qu'à masquer le bouton.
let cache: { at: number; list: Awaited<ReturnType<typeof haEchoPlayers>> } | null = null
router.get('/players', async (req, res) => {
  if ((req as any).userId == null) return res.json([])
  const cfg = await haConfig()
  if (!cfg) return res.json([])
  try {
    if (!cache || Date.now() - cache.at > 30000) cache = { at: Date.now(), list: await haEchoPlayers(cfg) }
    res.json(cache.list)
  } catch (e) {
    res.status(e instanceof HaError ? e.status : 500).json({ error: String((e as any)?.message ?? e).slice(0, 200) })
  }
})

export default router
