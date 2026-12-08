// Banc de test local des routes /api/jellyfin (lecture seule). Usage :
//   DATABASE_URL=... JELLYFIN_API_KEY=... npx tsx scripts/jf-harness.ts
import express from 'express'
import { attachUser } from '../src/auth'
import jellyfinRouter from '../src/routes/jellyfin'
const app = express()
app.use(attachUser)
app.use('/api/jellyfin', jellyfinRouter)
app.listen(8199, () => console.log('harness :8199'))
