// Réveil d'un appareil Android TV avant un lancement.
//
// Constat (Shield, Android 11, 2026-12-08) : pendant l'économiseur d'écran, l'agent
// lance bien l'activité demandée, mais elle reste DERRIÈRE la DreamActivity de
// l'économiseur (mWakefulness=Dreaming) : à l'écran, rien ne se passe. Un agent sans
// permission système ne peut pas fermer l'économiseur ; `input keyevent KEYCODE_WAKEUP`
// par ADB, si (repasse à Awake en ~2 s, sans autre effet quand l'appareil est déjà
// éveillé). On lit donc l'état, on réveille seulement si besoin, et on attend que
// l'appareil soit réellement éveillé avant de laisser partir le lancement.
//
// Tout est « au mieux » : sans IP, sans ADB autorisé ou si l'appareil ne répond pas,
// on rend la main et le lancement part comme avant.
import { db } from './db'
import { adb } from './routes/discover'

export type WakeResult = 'awake' | 'woken' | 'timeout' | 'skipped'

const ANDROID_PLATFORMS = new Set(['android_tv', 'fire_tv', 'shield'])
const READ_TIMEOUT_MS = 2500     // lecture de l'état (170 ms mesurés sur la Shield en Wi-Fi)
const RECONNECT_WAIT_MS = 5000   // attente max d'une réponse après un `adb connect`
const WAKE_WAIT_MS = 6000       // attente max du passage à Awake après le WAKEUP
const SETTLE_MS = 300            // laisse l'économiseur finir de se fermer

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// 'Awake' | 'Dreaming' | 'Asleep' | 'Dozing', ou null si ADB ne répond pas.
async function readWakefulness(serial: string): Promise<string | null> {
  const r = await adb(['-s', serial, 'shell', 'dumpsys', 'power'], READ_TIMEOUT_MS)
  const m = /mWakefulness=(\w+)/.exec(r.out)
  return r.code === 0 && m ? m[1] : null
}

async function wake(deviceId: string): Promise<WakeResult> {
  const { rows } = await db.execute({ sql: 'SELECT ip, platform FROM devices WHERE id = ?', args: [deviceId] })
  const dev = rows[0] as any
  const ip = dev?.ip as string | undefined
  if (!ip || !ANDROID_PLATFORMS.has(String(dev?.platform))) return 'skipped'
  const serial = `${ip}:5555`

  let state = await readWakefulness(serial)
  if (state === null) {
    // Connexion ADB tombée (redémarrage du Hub ou de l'appareil) : on la rétablit une fois.
    // Juste après le connect, l'appareil reste quelques instants « offline » le temps de
    // l'échange de clés : une seule relecture échouait (vu au 1er lancement après un
    // redéploiement). On relit donc jusqu'à obtenir une réponse.
    // Le démon adb, lui, ne doit jamais être démarré par une commande à délai court :
    // si le client est tué avant que le démon ait fini de démarrer, le démon s'arrête
    // aussi (vu en prod : « daemon not running » après chaque essai). D'où le
    // start-server explicite, avec un délai large.
    await adb(['start-server'], 20000)
    await adb(['connect', serial], 10000)
    const t = Date.now()
    while (state === null && Date.now() - t < RECONNECT_WAIT_MS) {
      await sleep(300)
      state = await readWakefulness(serial)
    }
  }
  if (state === null) {
    console.warn(`[wake] ${ip} : ADB ne répond pas, lancement envoyé sans réveil`)
    return 'skipped'
  }
  if (state === 'Awake') return 'awake'

  const t0 = Date.now()
  await adb(['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'], 8000)
  while (Date.now() - t0 < WAKE_WAIT_MS) {
    if (await readWakefulness(serial) === 'Awake') {
      await sleep(SETTLE_MS)
      console.log(`[wake] ${ip} : ${state} → Awake en ${Date.now() - t0} ms`)
      return 'woken'
    }
    await sleep(250)
  }
  console.warn(`[wake] ${ip} : toujours pas éveillé après ${WAKE_WAIT_MS} ms (état de départ ${state})`)
  return 'timeout'
}

// Démon adb lancé dès le démarrage du backend : le premier lancement après un
// redéploiement n'a plus à l'attendre.
void adb(['start-server'], 30000).then(r => { if (r.code !== 0) console.warn('[wake] adb start-server :', r.out.trim().slice(0, 200)) })

// Un seul réveil à la fois par appareil : deux lancements rapprochés partagent l'attente.
const inFlight = new Map<string, Promise<WakeResult>>()

// À appeler avant tout lancement sur un appareil. Ne lève jamais.
export function ensureAwake(deviceId: string): Promise<WakeResult> {
  let p = inFlight.get(deviceId)
  if (!p) {
    p = wake(deviceId)
      .catch((e): WakeResult => { console.warn('[wake] échec', e?.message ?? e); return 'skipped' })
      .finally(() => inFlight.delete(deviceId))
    inFlight.set(deviceId, p)
  }
  return p
}
