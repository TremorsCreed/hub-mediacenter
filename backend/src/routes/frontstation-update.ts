import { Router, raw, json } from 'express'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { db } from '../db'
import { requireAdmin } from '../auth'

// Mises à jour de FrontStation (PC Windows), publiées par tools/publier.ps1 du dépôt FrontStation.
// Public (hub.tremors.tech) : FrontStation chez des amis vient lire le manifeste ici.
// Le Hub ne fait que servir des fichiers : c'est FrontStation qui vérifie la signature du
// manifeste (clé de David) et l'empreinte de chaque fichier avant de l'installer.
const router = Router()

const DIR = join(process.env.DATA_DIR || (process.env.DB_PATH ? dirname(process.env.DB_PATH) : process.cwd()), 'frontstation-releases')
const MANIFEST = join(DIR, 'latest.json')
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/

function readManifest(): any | null {
  try { return JSON.parse(readFileSync(MANIFEST, 'utf8')) } catch { return null }
}

function cleanIp(raw: string | undefined): string {
  return (raw ?? '').split(',')[0].replace(/^::ffff:/i, '').trim()
}

// Manifeste de la dernière version. La requête dit aussi qui demande (version installée,
// identifiant de la machine) : on la note pour la liste des installations.
router.get('/latest.json', async (req, res) => {
  const m = readManifest()
  res.set('Cache-Control', 'no-store')
  const id = String(req.query.id ?? '').slice(0, 80)
  if (id) {
    const now = Date.now()
    const ip = cleanIp(String(req.headers['x-forwarded-for'] ?? '')) || cleanIp(req.ip)
    try {
      await db.execute({
        sql: `INSERT INTO frontstation_installs (install_id, name, version, engine, ip, first_seen, last_seen)
              VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(install_id) DO UPDATE SET name = excluded.name, version = excluded.version,
                engine = excluded.engine, ip = excluded.ip, last_seen = excluded.last_seen`,
        args: [id, String(req.query.name ?? '').slice(0, 80), String(req.query.v ?? '').slice(0, 30),
          String(req.query.engine ?? '').slice(0, 30), ip, now, now],
      })
    } catch (e) { console.warn('[frontstation-update] installs:', (e as Error).message) }
  }
  if (!m) return res.status(404).json({ error: 'aucune version publiée' })
  res.json(m)
})

router.get('/files/:name', (req, res) => {
  const name = req.params.name
  if (!SAFE_NAME.test(name)) return res.status(400).end()
  const path = join(DIR, name)
  if (!existsSync(path)) return res.status(404).end()
  res.set('Content-Type', 'application/octet-stream')
  res.set('Content-Length', String(statSync(path).size))
  createReadStream(path).pipe(res)
})

// ── Publication (admin) ──────────────────────────────────────────────────────

router.post('/files/:name', requireAdmin, raw({ type: '*/*', limit: '400mb' }), (req, res) => {
  const name = req.params.name
  if (!SAFE_NAME.test(name) || name === 'latest.json') return res.status(400).json({ error: 'nom de fichier refusé' })
  const buf = req.body as Buffer
  if (!buf?.length) return res.status(400).json({ error: 'fichier vide' })
  mkdirSync(DIR, { recursive: true })
  const tmp = join(DIR, `.${name}.part`)
  writeFileSync(tmp, buf)
  renameSync(tmp, join(DIR, name))
  res.json({ ok: true, name, size: buf.length, sha256: createHash('sha256').update(buf).digest('hex') })
})

const Part = z.object({ file: z.string().regex(SAFE_NAME), sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().positive() })
const Manifest = z.object({
  version: z.string().regex(/^\d+(\.\d+){0,3}$/),
  engine: z.string().min(1).max(30),
  pck: Part,
  setup: Part.nullable(),
  signature: z.string().min(10),
  notes: z.string().max(2000).optional(),
  published_at: z.number().optional(),
}).passthrough()

// Remplace le manifeste, après avoir vérifié que les fichiers annoncés sont bien là, avec
// la bonne empreinte (évite d'annoncer une version à moitié envoyée).
router.put('/latest.json', requireAdmin, json({ limit: '64kb' }), (req, res) => {
  const parsed = Manifest.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'manifeste invalide', details: parsed.error.flatten() })
  const m = parsed.data
  for (const part of [m.pck, m.setup]) {
    if (!part) continue
    const path = join(DIR, part.file)
    if (!existsSync(path)) return res.status(409).json({ error: `${part.file} pas encore envoyé` })
    const sha = createHash('sha256').update(readFileSync(path)).digest('hex')
    if (sha !== part.sha256) return res.status(409).json({ error: `${part.file} : empreinte différente` })
  }
  mkdirSync(DIR, { recursive: true })
  writeFileSync(MANIFEST + '.part', JSON.stringify({ ...m, published_at: Date.now() }, null, 2))
  renameSync(MANIFEST + '.part', MANIFEST)
  console.log(`[frontstation-update] version ${m.version} publiée`)
  res.json({ ok: true, version: m.version })
})

// Installations vues (dernière vérification de chaque machine).
router.get('/installs', requireAdmin, async (_req, res) => {
  const { rows } = await db.execute('SELECT install_id, name, version, engine, ip, first_seen, last_seen FROM frontstation_installs ORDER BY last_seen DESC')
  res.json({ latest: readManifest()?.version ?? null, installs: rows })
})

export default router
