// Vérifie la correspondance ancien ratingKey Plex -> Jellyfin sur les items de playlists.
import { db } from '../src/db'
import { mapLegacyPlexId } from '../src/jellyfin'
async function main() {
  const { rows } = await db.execute(`SELECT ref_id, ref_type, title FROM playlist_items WHERE app = 'plex' ORDER BY id DESC LIMIT 8`)
  for (const r of rows as any[]) {
    const id = /^\d+$/.test(r.ref_id) ? await mapLegacyPlexId(String(r.ref_id), 2) : '(déjà Jellyfin)'
    console.log(`${r.ref_type}\t${r.ref_id}\t${id}\t${r.title}`)
  }
  process.exit(0)
}
main()
