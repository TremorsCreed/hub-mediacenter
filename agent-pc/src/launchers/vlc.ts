// Lance VLC avec une URL de flux (IPTV, livre audio) et suit sa lecture.
// Détecte VLC dans le PATH ou les emplacements standards par OS.
//
// Suivi : VLC est lancé avec son interface HTTP, liée à 127.0.0.1 et protégée par un mot
// de passe tiré au hasard à chaque lancement. L'agent y lit l'état (lecture, position,
// durée, titre) et le remonte au Hub, qui s'en sert pour la reprise.

import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { platform } from 'node:os'
import type { LaunchResult } from '../types.js'

export interface VlcStatus { state: 'playing' | 'paused' | 'stopped'; title: string; positionMs: number; durationMs: number }
export interface VlcOptions { fullscreen?: boolean; startSeconds?: number; onStatus?: (s: VlcStatus) => void }

function findVlc(): string | null {
  const candidates: string[] = []
  switch (platform()) {
    case 'win32':
      candidates.push(
        'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe',
        'C:\\Program Files (x86)\\VideoLAN\\VLC\\vlc.exe'
      )
      break
    case 'darwin':
      candidates.push('/Applications/VLC.app/Contents/MacOS/VLC')
      break
    default:
      candidates.push('/usr/bin/vlc', '/usr/local/bin/vlc', '/snap/bin/vlc')
  }
  for (const c of candidates) if (existsSync(c)) return c
  // Fallback : on tente juste "vlc" et on espère qu'il est dans le PATH
  return 'vlc'
}

// Un seul VLC piloté à la fois : en lancer un nouveau ferme le précédent.
let current: { child: ChildProcess; timer: ReturnType<typeof setInterval> } | null = null

function stopCurrent() {
  if (!current) return
  clearInterval(current.timer)
  try { current.child.kill() } catch { /* déjà fermé */ }
  current = null
}

export async function launchVlc(streamUrl: string, opts: VlcOptions = {}): Promise<LaunchResult> {
  const vlc = findVlc()
  if (!vlc) return { kind: 'app_not_installed', what: 'vlc' }
  stopCurrent()
  try {
    const port = 42000 + Math.floor(Math.random() * 2000)
    const password = randomBytes(12).toString('hex')
    const args = [
      streamUrl, '--play-and-exit',
      '--extraintf=http', '--http-host=127.0.0.1', `--http-port=${port}`, `--http-password=${password}`,
    ]
    if (opts.fullscreen !== false) args.unshift('--fullscreen')
    if (opts.startSeconds && opts.startSeconds > 0) args.push(`--start-time=${Math.floor(opts.startSeconds)}`)
    const report = (s: VlcStatus) => { try { opts.onStatus?.(s) } catch { /* le suivi ne casse pas la lecture */ } }
    const child = spawn(vlc, args, { detached: true, stdio: 'ignore' })
    // VLC introuvable ou refusé : l'erreur arrive ici, pas dans le try. Sans cet écouteur
    // elle ferait tomber l'agent.
    child.once('error', (e) => { console.error('[vlc] lancement impossible :', e.message); report({ state: 'stopped', title: '', positionMs: 0, durationMs: 0 }) })
    child.unref()

    const auth = 'Basic ' + Buffer.from(`:${password}`).toString('base64')
    const timer = setInterval(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/requests/status.json`, { headers: { Authorization: auth }, signal: AbortSignal.timeout(2000) })
        if (!r.ok) return
        const j: any = await r.json()
        const meta = j?.information?.category?.meta ?? {}
        report({
          state: j.state === 'playing' ? 'playing' : j.state === 'paused' ? 'paused' : 'stopped',
          // VLC coupe « Artiste - Titre » en deux champs : on les recolle pour rendre au Hub
          // le nom de piste complet tel qu'il l'a écrit dans la liste de lecture.
          title: [meta.artist, meta.title ?? meta.filename].filter(Boolean).join(' - '),
          // `position` (0..1) × durée : plus fin que `time`, qui est en secondes entières.
          positionMs: Math.round((Number(j.position) || 0) * (Number(j.length) || 0) * 1000) || Math.round((Number(j.time) || 0) * 1000),
          durationMs: Math.round((Number(j.length) || 0) * 1000),
        })
      } catch { /* VLC démarre ou se ferme : on réessaie au prochain tour */ }
    }, 3000)
    const mine = { child, timer }
    current = mine
    child.once('exit', () => {
      clearInterval(timer)
      if (current === mine) current = null
      report({ state: 'stopped', title: '', positionMs: 0, durationMs: 0 })
    })
    return { kind: 'success' }
  } catch (e) {
    return { kind: 'error', reason: `vlc spawn failed: ${(e as Error).message}` }
  }
}
