// Contrôle du moteur « Pour toi » hors du Hub : aucune base, aucun Jellyfin.
//
//   npx tsx scripts/reco-check.ts                 TMDB en direct (cache en mémoire)
//   npx tsx scripts/reco-check.ts --proto-cache   réutilise data/tmdb_cache.json du prototype
//
// Lit l'historique canonique du prototype (data/history_jess.json), fait tourner le
// moteur avec un index de disponibilité vide, imprime les 10 premiers titres de chaque
// famille et compare avec data/reco_A.json (sortie du prototype Python).
// La clé TMDB est lue dans C:\Users\david\.secrets.txt (ligne TMDB_API_TOKEN=) ou dans
// l'environnement ; elle n'est jamais affichée.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { computeReco, pickFeatured, FAMILIES, type HistItem, type FamilyId } from '../src/reco/engine'
import { makeTmdbFetch, type TmdbCache } from '../src/reco/tmdbClient'

const PROTO = process.env.RECO_PROTO_DIR || 'C:/Scripts/Projets/hub-reco-profils'
const SECRETS = process.env.SECRETS_FILE || 'C:/Users/david/.secrets.txt'
const useProtoCache = process.argv.includes('--proto-cache')

function readKey(): string {
  const env = (process.env.TMDB_API_KEY || process.env.TMDB_API_TOKEN || '').trim()
  if (env) return env
  if (!existsSync(SECRETS)) return ''
  const line = readFileSync(SECRETS, 'utf8').split(/\r?\n/).find(l => l.startsWith('TMDB_API_TOKEN='))
  return line ? line.slice('TMDB_API_TOKEN='.length).trim() : ''
}

async function main() {
  const key = readKey()
  if (!key) { console.error('Clé TMDB introuvable (TMDB_API_TOKEN).'); process.exit(1) }

  const history = JSON.parse(readFileSync(join(PROTO, 'data/history_jess.json'), 'utf8')) as HistItem[]
  const expected = JSON.parse(readFileSync(join(PROTO, 'data/reco_A.json'), 'utf8'))

  // Cache en mémoire, éventuellement amorcé avec celui du prototype (mêmes clés).
  const mem = new Map<string, any>()
  if (useProtoCache) {
    const f = join(PROTO, 'data/tmdb_cache.json')
    const proto = JSON.parse(readFileSync(f, 'utf8')) as Record<string, any>
    for (const [k, v] of Object.entries(proto)) mem.set(k, v)
    console.log(`Cache du prototype chargé : ${mem.size} entrées`)
  }
  const cache: TmdbCache = { get: async k => mem.get(k), set: async (k, v) => { mem.set(k, v) } }
  const tmdb = makeTmdbFetch(key, cache)

  const t0 = Date.now()
  const res = await computeReco({
    history, tmdb, today: expected.date, concurrency: 8,
    onProgress: s => console.log(`  ... ${s}`),
  })
  const secs = ((Date.now() - t0) / 1000).toFixed(1)
  console.log(`\nCalcul en ${secs} s, ${tmdb.stats.calls} appels TMDB, ${tmdb.stats.hits} lectures de cache, ${tmdb.stats.errors} échecs`)
  console.log('Stats :', JSON.stringify(res.stats))

  for (const fam of FAMILIES) {
    const list = res.rows[fam]
    console.log(`\n-- ${fam} (${list.length})`)
    for (const c of list.slice(0, 10)) {
      console.log(`   ${c.score.toFixed(2).padStart(7)}  ${c.title.slice(0, 38).padEnd(38)}  ${c.why.slice(0, 60)}  ${c.extra}`)
    }
  }

  console.log('\n-- À la une (jour de référence)')
  for (const c of pickFeatured(res.rows, res.date)) console.log(`   [${c.family}] ${c.title}`)

  // Comparaison avec le prototype : ensembles d'identifiants TMDB par famille.
  console.log('\n== Comparaison avec reco_A.json')
  const ids = (xs: any[]) => xs.map(x => Number(x.tmdb_id))
  for (const fam of FAMILIES as FamilyId[]) {
    const a = ids(expected.familles[fam] ?? [])
    const b = ids(res.rows[fam])
    const sa = new Set(a), sb = new Set(b)
    const inter = [...sa].filter(x => sb.has(x)).length
    const top10a = new Set(a.slice(0, 10))
    const inter10 = b.slice(0, 10).filter(x => top10a.has(x)).length
    const same = inter === sa.size && inter === sb.size
    console.log(`   ${fam.padEnd(15)} prototype ${String(a.length).padStart(3)}  moteur ${String(b.length).padStart(3)}  communs ${String(inter).padStart(3)}  top 10 communs ${inter10}/10${same ? '  (identiques)' : ''}`)
    if (!same && (fam === 'suite' || fam === 'coupee')) {
      const title = (id: number) => (expected.familles[fam].find((x: any) => x.tmdb_id === id)?.title) ?? res.rows[fam].find(x => x.tmdb_id === id)?.title
      const onlyA = [...sa].filter(x => !sb.has(x)).map(title)
      const onlyB = [...sb].filter(x => !sa.has(x)).map(title)
      if (onlyA.length) console.log(`      seulement prototype : ${onlyA.join(', ')}`)
      if (onlyB.length) console.log(`      seulement moteur    : ${onlyB.join(', ')}`)
    }
  }
}

main().catch(e => { console.error(e); process.exit(1) })
