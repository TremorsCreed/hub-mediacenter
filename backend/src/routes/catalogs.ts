import { Router } from 'express'
import { z } from 'zod'
import { db } from '../db'
import { getModule } from '../modules/registry'

// Visibilité des catalogues dans la navigation (réglage global, stocké dans le
// singleton app_settings id=1). Masquer un catalogue le retire de la sidebar et
// des accès rapides du dashboard pour tous les profils : rien n'est supprimé en
// base et la route reste joignable en direct, c'est un réglage d'affichage.
// Volontairement hors requireAdmin : le bouton vit dans la sidebar, pas dans Admin.
const router = Router()

// Une clé de catalogue est l'identifiant d'un module du registre.
const KeySchema = z.string().refine(k => !!getModule(k), 'Catalogue inconnu')
export type CatalogKey = z.infer<typeof KeySchema>

async function readHidden(): Promise<CatalogKey[]> {
  const { rows } = await db.execute('SELECT hidden_catalogs FROM app_settings WHERE id = 1')
  const raw = rows.length ? (rows[0] as any).hidden_catalogs : null
  if (!raw) return []
  // Colonne TEXT contenant un tableau JSON. Une valeur corrompue ou une clé
  // inconnue (catalogue retiré du code) est ignorée plutôt que de casser la nav.
  try {
    const parsed = JSON.parse(String(raw))
    if (!Array.isArray(parsed)) return []
    return parsed.filter((k): k is CatalogKey => KeySchema.safeParse(k).success)
  } catch {
    return []
  }
}

router.get('/hidden', async (_req, res) => {
  res.json({ hidden: await readHidden() })
})

const Schema = z.object({ hidden: z.array(KeySchema) })

router.put('/hidden', async (req, res) => {
  const parsed = Schema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() })
  const hidden = [...new Set(parsed.data.hidden)]
  await db.execute({
    sql: 'UPDATE app_settings SET hidden_catalogs = ? WHERE id = 1',
    args: [JSON.stringify(hidden)],
  })
  res.json({ ok: true, hidden })
})

export default router
