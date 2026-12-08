import { Router } from 'express'
import { z } from 'zod'
import fs from 'fs'
import { db } from '../db'
import { isValidAdminToken } from '../auth'
import { matchCatalogue } from '../companionMatch'
import { traktPublicClientId } from '../traktKeys'

// Sprint Companion : on reçoit un partage (URL TikTok au départ, généralisable),
// on résout la caption via oEmbed, on en extrait un titre candidat, et on stocke
// dans une boîte de réception à traiter.
//
// Étape 1 (ici) : la cascade de résolution du titre. Sur le format dominant
// (résumés / edits de films), le titre n'est PAS dans la caption mais dans les
// COMMENTAIRES (quelqu'un répond « le titre c'est X »). Ordre de priorité :
//   1) commentaires (signal le plus fort), via tikwm
//   2) caption + hashtags (heuristique existante)
//   3) (plus tard) vision sur la vignette
//   4) boîte de réception manuelle (validation UI)
// Puis recherche TMDb / Trakt pour transformer le titre en candidat scoré.

const router = Router()

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const TRAKT_API = 'https://api.trakt.tv'

function clean(s: any): string {
  return String(s ?? '').replace(/\s+/g, ' ').trim()
}

function ctx(req: any) {
  return {
    userId: (req.userId ?? null) as number | null,
    isAdmin: isValidAdminToken(req.header('X-Admin-Token') ?? undefined),
  }
}

// Détecte la plateforme d'origine à partir de l'hôte de l'URL.
function detectPlatform(url: string): string {
  const h = url.toLowerCase()
  if (h.includes('tiktok.com')) return 'tiktok'
  if (h.includes('youtube.com') || h.includes('youtu.be')) return 'youtube'
  if (h.includes('instagram.com')) return 'instagram'
  return 'unknown'
}

// Extrait la première URL d'un texte de partage (TikTok envoie souvent un libellé
// + le lien dans un seul champ text/plain).
function firstUrl(text: string): string | null {
  const m = text.match(/https?:\/\/[^\s]+/i)
  return m ? m[0] : null
}

// Suit les redirections des liens courts (vm.tiktok.com / vt.tiktok.com) pour
// récupérer l'URL canonique attendue par l'oEmbed.
async function resolveShortUrl(url: string): Promise<string> {
  try {
    const r = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(10000) as any,
    })
    return r.url || url
  } catch {
    return url
  }
}

// Appel oEmbed TikTok (public, sans authentification). Renvoie la caption (title),
// l'auteur et la vignette, ou null si indisponible.
async function fetchTikTokOembed(url: string): Promise<any | null> {
  try {
    const r = await fetch(`https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(15000) as any,
    })
    if (!r.ok) return null
    return await r.json()
  } catch {
    return null
  }
}

// Extraction heuristique étage 1 : hashtags, mentions, année, et texte de prose
// nettoyé (best effort). Pas encore de matching ici, juste de quoi voir ce qu'on
// récupère et calibrer la suite.
function extractHeuristic(caption: string, authorName: string | null) {
  const cap = clean(caption)
  const hashtags = Array.from(cap.matchAll(/#([\p{L}\p{N}_]+)/gu)).map((m) => m[1])
  const mentions = Array.from(cap.matchAll(/@([\p{L}\p{N}_.]+)/gu)).map((m) => m[1])
  const yearMatch = cap.match(/\b(19\d{2}|20\d{2})\b/)
  const yearGuess = yearMatch ? Number(yearMatch[1]) : null

  // Prose = caption sans URLs, hashtags, mentions, ni emojis. C'est souvent (pas
  // toujours) le titre ou une phrase qui le contient.
  const prose = cap
    .replace(/https?:\/\/[^\s]+/gi, ' ')
    .replace(/#[\p{L}\p{N}_]+/gu, ' ')
    .replace(/@[\p{L}\p{N}_.]+/gu, ' ')
    .replace(/[\p{Extended_Pictographic}‍️]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  const titleGuess = prose.length >= 2 ? prose.slice(0, 160) : null

  return { hashtags, mentions, yearGuess, titleGuess, prose, authorName: authorName ? clean(authorName) : null }
}

// ── Extraction de titre depuis la CAPTION (posts d'annonce / bande-annonce) ───

// Un titre candidat extrait de la caption, avec son annee si trouvee, ordonne par
// force du signal. 'paren' = motif « Titre (Annee) » (le plus fort) ; 'release' =
// titre avant une formule de sortie (« X is releasing this fall »).
type CaptionTitle = { title: string; year: number | null; via: 'paren' | 'release' }

// Nettoie un fragment de titre issu de la caption : retire emojis, hashtags, URLs,
// guillemets, ponctuation de fin, et coupe a une longueur raisonnable.
function cleanCaptionFragment(s: string): string {
  return clean(s)
    .replace(/https?:\/\/[^\s]+/gi, ' ')
    .replace(/#[\p{L}\p{N}_]+/gu, ' ')
    .replace(/[\p{Extended_Pictographic}‍️]/gu, ' ')
    .replace(/[«»“”"]/g, ' ')
    .replace(/^[\s:,.\-]+/, '')
    .replace(/[\s:,.\-]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
}

// Formules de sortie : ce qui suit annonce une sortie, donc ce qui PRECEDE est le titre.
// FR + EN. On capture la portion avant la formule comme titre candidat.
const RELEASE_PHRASES = [
  'is releasing', 'is coming', 'out now', 'coming soon', 'this fall', 'this spring',
  'this summer', 'this winter', 'in theaters', 'in theatres', 'streaming now',
  'now streaming', 'hits theaters', 'arrives',
  'sortie', 'disponible', 'en salle', 'en salles', 'bientot', 'bientôt',
]

// Extrait 0..n titres candidats de la CAPTION, ordonnes par force decroissante.
//   1) Motif « Titre (Annee) » : le plus fort (post d'annonce). Plusieurs occurrences
//      possibles ; on les garde toutes dans l'ordre d'apparition.
//   2) Titre avant une formule de sortie (« X is releasing this fall » -> « X »).
// Les candidats junk (hashtag generique seul, fragment vide) sont ecartes en aval
// par isJunkCandidate au moment de la selection.
function extractCaptionTitles(caption: string): CaptionTitle[] {
  const cap = clean(caption)
  if (!cap) return []
  const out: CaptionTitle[] = []
  const seen = new Set<string>()

  const push = (rawTitle: string, year: number | null, via: CaptionTitle['via']) => {
    const title = cleanCaptionFragment(rawTitle)
    if (title.length < 2) return
    const k = `${title.toLowerCase()}|${year ?? ''}`
    if (seen.has(k)) return
    seen.add(k)
    out.push({ title, year, via })
  }

  // (1) « Titre (Annee) » : un libelle court suivi d'une annee entre parentheses.
  // Le titre est non-greedy et borne en longueur pour ne pas avaler une phrase entiere.
  const parenRe = /([\p{L}][\p{L}\p{N} :'!?&.-]{0,48}?)\s*\((19|20)\d{2}\)/gu
  for (const m of cap.matchAll(parenRe)) {
    const yearStr = cap.slice(m.index! + m[0].length - 5, m.index! + m[0].length - 1)
    const year = Number(yearStr)
    push(m[1], Number.isFinite(year) ? year : null, 'paren')
  }

  // (2) Titre avant une formule de sortie. On cherche la 1ere formule et on prend ce
  // qui la precede sur la meme « phrase » (depuis le debut ou apres un separateur fort).
  const lower = cap.toLowerCase()
  for (const phrase of RELEASE_PHRASES) {
    const idx = lower.indexOf(phrase)
    if (idx <= 0) continue
    let before = cap.slice(0, idx)
    // On se limite au dernier segment de phrase (apres . ! ? ou retour ligne) pour ne
    // pas embarquer le texte d'avant. Retire aussi une annee parenthesee residuelle.
    const seg = before.split(/[.!?\n]/).pop() ?? before
    const candidate = seg.replace(/\((19|20)\d{2}\)/g, ' ')
    const ym = seg.match(/\((19|20)(\d{2})\)/)
    const year = ym ? Number(`${ym[1]}${ym[2]}`) : null
    push(candidate, year, 'release')
    break
  }

  return out
}

// ── Cascade 1 : commentaires TikTok via tikwm ────────────────────────────────

// Un commentaire normalisé (sous-ensemble de ce que tikwm renvoie).
type TikComment = { text: string; diggCount: number; replyTotal: number; nickname: string | null }

// Un titre candidat extrait d'un commentaire (ou de la caption), avec la trace de
// comment il a été trouvé. Sert ensuite à calculer le score de confiance.
type TitleCandidate = {
  title: string
  source: 'comment' | 'caption'
  // 'pattern' : motif explicite (« le titre c'est X »), 'quoted' : entre guillemets,
  // 'bare' : commentaire brut sans motif (signal plus faible).
  via: 'pattern' | 'quoted' | 'bare'
  diggCount: number
}

// Récupère jusqu'à `count` commentaires d'une vidéo TikTok via tikwm (service tiers
// gratuit qui gère la signature TikTok). Renvoie null en cas d'échec (jamais d'erreur
// lancée). tikwm a un rate limit (environ 1 req/s) : on garde un timeout serré.
async function fetchTikTokComments(videoUrl: string, count = 20): Promise<TikComment[] | null> {
  try {
    const u = `https://www.tikwm.com/api/comment/list?url=${encodeURIComponent(videoUrl)}&count=${count}&cursor=0`
    const r = await fetch(u, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(15000) as any,
    })
    if (!r.ok) return null
    const j: any = await r.json()
    if (!j || j.code !== 0 || !j.data?.comments) return null
    return (j.data.comments as any[]).map((c) => ({
      text: clean(c?.text),
      diggCount: Number(c?.digg_count ?? 0),
      replyTotal: Number(c?.reply_total ?? 0),
      nickname: c?.user?.nickname ? clean(c.user.nickname) : null,
    }))
  } catch {
    return null
  }
}

// Motifs explicites FR + EN du type « le titre c'est X ». On capture le reste du
// commentaire après le motif comme titre candidat. Les apostrophes / guillemets
// "courbes" de TikTok (’ « » “ ”) sont gérés en plus des versions droites.
// Note (étape 2) : un LLM local viendra renforcer cette extraction (motifs
// implicites, fautes, titres noyés dans une phrase) en complément de ces regex.
// Apostrophe droite (U+0027) ou courbe (U+2019, que TikTok renvoie souvent).
const APOS = "['’]"
// Le séparateur du motif (« c'est », « : », « , ») est OBLIGATOIRE : il évite de
// confondre une vraie réponse (« le titre c'est X ») avec une simple demande
// (« le titre svp », « titre ? ») qui ne contient aucun titre.
const TITLE_PATTERNS: RegExp[] = [
  // FR
  new RegExp(`(?:le\\s+)?titre\\s*(?:c${APOS}est|:|,)\\s*(.+)`, 'i'),
  new RegExp(`(?:le\\s+)?nom\\s+du\\s+film\\s*(?:c${APOS}est|:|,)\\s*(.+)`, 'i'),
  new RegExp(`(?:le\\s+)?film\\s+(?:c${APOS}est|s${APOS}appelle)\\s*(.+)`, 'i'),
  new RegExp(`(?:ca|ça)\\s+s${APOS}appelle\\s*(.+)`, 'i'),
  new RegExp(`(?:le\\s+film|le\\s+titre)\\s*:\\s*(.+)`, 'i'),
  // FR series (une serie, pas seulement un film)
  new RegExp(`(?:le\\s+)?nom\\s+de\\s+la\\s+s[ée]rie\\s*(?:c${APOS}est|:|,)\\s*(.+)`, 'i'),
  new RegExp(`(?:la\\s+)?s[ée]rie\\s+(?:c${APOS}est|s${APOS}appelle)\\s*(.+)`, 'i'),
  // EN
  /(?:the\s+)?title\s+is\s*:?\s*(.+)/i,
  /it['’]?s\s+called\s*:?\s*(.+)/i,
  /(?:the\s+)?(?:movie|film|series|show)\s+is\s*:?\s*(.+)/i,
  /name\s+of\s+the\s+(?:movie|film|series|show)\s+is\s*:?\s*(.+)/i,
]

// Indique si le pool évoque une SÉRIE (et pas un film) : cues série/saison/épisode.
// Sert à typer correctement un candidat titre-seul (sans match Trakt pour trancher).
function poolLooksLikeSeries(texts: string[]): boolean {
  const re = /\b(s[ée]rie|saison|[ée]pisode|series|seasons?|episodes?|\bshow\b)\b/i
  return texts.some((t) => re.test(t))
}

// Titre cité entre guillemets : « X », “ X ”, " X ". Renvoie le 1er groupe non vide.
const QUOTED_PATTERNS: RegExp[] = [
  /«\s*([^»]{2,80})\s*»/,
  /[“"]\s*([^”"]{2,80})\s*[”"]/,
]

// Nettoie un titre candidat brut : retire guillemets résiduels, ponctuation de fin,
// emojis, et coupe à une longueur raisonnable.
function cleanCandidateTitle(s: string): string {
  return clean(s)
    .replace(/[«»“”"']/g, ' ')
    .replace(/[\p{Extended_Pictographic}‍️]/gu, ' ')
    .replace(/^[\s:,.\-]+/, '')
    .replace(/[\s:,.\-]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
}

// Extrait les titres candidats d'une liste de commentaires, ordonnés par force du
// signal puis par nombre de likes. On privilégie les commentaires épinglés / top
// (souvent en tête de liste et fortement likés).
function extractTitlesFromComments(comments: TikComment[]): TitleCandidate[] {
  const out: TitleCandidate[] = []
  for (const c of comments) {
    const text = c.text
    if (!text) continue

    // 1) Motif explicite : le plus fort. On prend le 1er motif qui matche.
    let matchedPattern = false
    for (const re of TITLE_PATTERNS) {
      const m = text.match(re)
      if (m && m[1]) {
        const title = cleanCandidateTitle(m[1])
        if (title.length >= 2) {
          out.push({ title, source: 'comment', via: 'pattern', diggCount: c.diggCount })
          matchedPattern = true
          break
        }
      }
    }
    if (matchedPattern) continue

    // 2) Titre cité entre guillemets, sans motif explicite autour.
    for (const re of QUOTED_PATTERNS) {
      const m = text.match(re)
      if (m && m[1]) {
        const title = cleanCandidateTitle(m[1])
        if (title.length >= 2) {
          out.push({ title, source: 'comment', via: 'quoted', diggCount: c.diggCount })
          break
        }
      }
    }
  }

  // Tri : motif explicite avant citation, puis par likes décroissants.
  const rank = (v: TitleCandidate['via']) => (v === 'pattern' ? 0 : v === 'quoted' ? 1 : 2)
  out.sort((a, b) => rank(a.via) - rank(b.via) || b.diggCount - a.diggCount)

  // Dédoublonnage par titre (insensible à la casse), en gardant le 1er (mieux classé).
  const seen = new Set<string>()
  const deduped: TitleCandidate[] = []
  for (const c of out) {
    const k = c.title.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    deduped.push(c)
  }
  return deduped
}

// ── Consensus : pool commentaires + reponses, scoring par nombre de proposeurs ──

// Une occurrence d'un titre candidat dans le pool (un commentaire OU une reponse).
// likes = digg_count du commentaire/reponse qui propose ce titre.
type TitleOccurrence = { title: string; via: 'pattern' | 'quoted' | 'bare'; likes: number }

// Recupere les reponses d'un commentaire via tikwm. Renvoie [] en cas d'echec (jamais
// d'erreur lancee). videoId = aweme id ; commentId = id du commentaire parent.
async function fetchTikTokReplies(videoId: string, commentId: string, count = 30): Promise<TikComment[]> {
  try {
    const u = `https://www.tikwm.com/api/comment/reply?video_id=${encodeURIComponent(videoId)}&comment_id=${encodeURIComponent(commentId)}&count=${count}&cursor=0`
    const r = await fetch(u, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) as any })
    if (!r.ok) return []
    const j: any = await r.json()
    if (!j || j.code !== 0 || !j.data?.comments) return []
    return (j.data.comments as any[]).map((c) => ({
      text: clean(c?.text),
      diggCount: Number(c?.digg_count ?? 0),
      replyTotal: Number(c?.reply_total ?? 0),
      nickname: c?.user?.nickname ? clean(c.user.nickname) : null,
    }))
  } catch {
    return []
  }
}

// Recupere la liste brute des commentaires (avec leur id et video_id) pour pouvoir
// ensuite aller chercher les reponses. tikwm renvoie cid (id du commentaire) et
// video_id (aweme id) sur chaque entree.
type RawComment = TikComment & { cid: string | null; videoId: string | null }
async function fetchTikTokCommentsRaw(videoUrl: string, count = 30): Promise<RawComment[] | null> {
  try {
    const u = `https://www.tikwm.com/api/comment/list?url=${encodeURIComponent(videoUrl)}&count=${count}&cursor=0`
    const r = await fetch(u, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) as any })
    if (!r.ok) return null
    const j: any = await r.json()
    if (!j || j.code !== 0 || !j.data?.comments) return null
    return (j.data.comments as any[]).map((c) => ({
      text: clean(c?.text),
      diggCount: Number(c?.digg_count ?? 0),
      replyTotal: Number(c?.reply_total ?? 0),
      nickname: c?.user?.nickname ? clean(c.user.nickname) : null,
      cid: c?.cid != null ? String(c.cid) : (c?.id != null ? String(c.id) : null),
      videoId: c?.video_id != null ? String(c.video_id) : (c?.aweme_id != null ? String(c.aweme_id) : null),
    }))
  } catch {
    return null
  }
}

// Un commentaire court qui ressemble a un titre (peu de mots, pas une phrase / question).
// Sert a capter les reponses du type « We Bury the Dead » donnees sans motif explicite.
function looksLikeBareTitle(text: string): string | null {
  const t = clean(text)
  if (!t) return null
  // Ecarte les questions et les demandes (« titre ? », « c'est quoi », etc.).
  if (/[?]/.test(t)) return null
  if (/\b(titre|title|svp|please|quoi|name|nom)\b/i.test(t)) return null
  const cleaned = cleanCandidateTitle(t)
  if (cleaned.length < 2 || cleaned.length > 60) return null
  const words = cleaned.split(/\s+/)
  // Un titre fait en general 1 a 7 mots ; au-dela c'est une phrase / une blague.
  if (words.length < 1 || words.length > 7) return null
  return cleaned
}

// Extrait toutes les occurrences de titres candidats d'un pool (commentaires + reponses).
// Chaque commentaire peut produire AU PLUS une occurrence (la plus forte : pattern >
// quoted > bare), pour ne pas qu'un meme commentaire compte plusieurs fois.
function extractOccurrences(pool: TikComment[]): TitleOccurrence[] {
  const out: TitleOccurrence[] = []
  for (const c of pool) {
    const text = c.text
    if (!text) continue

    let matched = false
    // 1) Motif explicite.
    for (const re of TITLE_PATTERNS) {
      const m = text.match(re)
      if (m && m[1]) {
        const title = cleanCandidateTitle(m[1])
        if (title.length >= 2) { out.push({ title, via: 'pattern', likes: c.diggCount }); matched = true; break }
      }
    }
    if (matched) continue

    // 2) Titre entre guillemets.
    for (const re of QUOTED_PATTERNS) {
      const m = text.match(re)
      if (m && m[1]) {
        const title = cleanCandidateTitle(m[1])
        if (title.length >= 2) { out.push({ title, via: 'quoted', likes: c.diggCount }); matched = true; break }
      }
    }
    if (matched) continue

    // 3) Commentaire court ressemblant a un titre (signal faible mais cumulable).
    const bare = looksLikeBareTitle(text)
    if (bare) out.push({ title: bare, via: 'bare', likes: c.diggCount })
  }
  return out
}

// Un titre distinct apres regroupement des occurrences equivalentes.
type ConsensusGroup = {
  title: string        // forme d'affichage (occurrence la plus likee du groupe)
  proposers: number    // nombre d'occurrences distinctes proposant ce titre
  likes: number        // somme des likes plafonnes (min(likes, plafond)) du groupe
  score: number        // proposers * POIDS + somme(min(likes, plafond))
  strongest: 'pattern' | 'quoted' | 'bare'
}

// Le NOMBRE de personnes qui proposent un titre prime ; les likes ne sont qu'un bonus
// plafonne (anti viral unique : 50 likes sur une blague ne battent pas 3 personnes).
const CONSENSUS_PROPOSER_WEIGHT = 100
const CONSENSUS_LIKES_CAP = 50

// Regroupe les occurrences par titre normalise et calcule le score consensus.
function consensusGroups(occurrences: TitleOccurrence[]): ConsensusGroup[] {
  const viaRank = (v: TitleOccurrence['via']) => (v === 'pattern' ? 0 : v === 'quoted' ? 1 : 2)
  const groups = new Map<string, { occ: TitleOccurrence[]; }>()
  for (const o of occurrences) {
    const k = normForCompare(o.title)
    if (!k) continue
    if (!groups.has(k)) groups.set(k, { occ: [] })
    groups.get(k)!.occ.push(o)
  }
  const out: ConsensusGroup[] = []
  for (const { occ } of groups.values()) {
    const proposers = occ.length
    const likeBonus = occ.reduce((s, o) => s + Math.min(o.likes, CONSENSUS_LIKES_CAP), 0)
    const score = proposers * CONSENSUS_PROPOSER_WEIGHT + likeBonus
    // Forme d'affichage : l'occurrence la mieux classee (motif fort, puis plus likee).
    const display = [...occ].sort((a, b) => viaRank(a.via) - viaRank(b.via) || b.likes - a.likes)[0]
    const strongest = occ.reduce<'pattern' | 'quoted' | 'bare'>((best, o) => viaRank(o.via) < viaRank(best) ? o.via : best, 'bare')
    out.push({ title: display.title, proposers, likes: likeBonus, score, strongest })
  }
  out.sort((a, b) => b.score - a.score)
  return out
}

// ── Cascade : recherche TMDb / Trakt ─────────────────────────────────────────

type MatchCandidate = {
  type: 'movie' | 'show'
  title: string
  year: number | null
  ids: { imdb?: string; tmdb?: number; trakt?: number }
}

// Recherche texte Trakt (films + séries). Renvoie une liste de candidats normalisés.
// Si TRAKT_CLIENT_ID est absent (cas local), renvoie un tableau vide sans échouer :
// la résolution des commentaires doit rester testable sans clé.
async function searchTraktByTitle(title: string, limit = 8): Promise<MatchCandidate[]> {
  const TRAKT_CLIENT_ID = await traktPublicClientId()
  if (!TRAKT_CLIENT_ID) return []
  try {
    const u = `${TRAKT_API}/search/movie,show?query=${encodeURIComponent(title)}&extended=full&limit=${limit}`
    const r = await fetch(u, {
      headers: {
        'Content-Type': 'application/json',
        'trakt-api-version': '2',
        'trakt-api-key': TRAKT_CLIENT_ID,
        'User-Agent': UA,
      },
      signal: AbortSignal.timeout(15000) as any,
    })
    if (!r.ok) return []
    const data = (await r.json()) as any[]
    return (data ?? [])
      .map((it: any): MatchCandidate | null => {
        const node = it.type === 'movie' ? it.movie : it.type === 'show' ? it.show : null
        if (!node) return null
        const ids: MatchCandidate['ids'] = {}
        if (node.ids?.imdb) ids.imdb = node.ids.imdb
        if (node.ids?.tmdb) ids.tmdb = Number(node.ids.tmdb)
        if (node.ids?.trakt) ids.trakt = Number(node.ids.trakt)
        return {
          type: it.type as 'movie' | 'show',
          title: clean(node.title),
          year: typeof node.year === 'number' ? node.year : null,
          ids,
        }
      })
      .filter((x): x is MatchCandidate => !!x && !!x.title)
  } catch {
    return []
  }
}

// ── Score de confiance ───────────────────────────────────────────────────────

// Normalise un titre pour comparaison (minuscules, sans accents ni ponctuation).
function normForCompare(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// Vrai si le meilleur candidat TMDb correspond de près au titre extrait (égalité
// après normalisation, ou inclusion forte). Sert à distinguer high / medium.
function hasCloseMatch(extracted: string, candidates: MatchCandidate[]): boolean {
  if (!candidates.length) return false
  const a = normForCompare(extracted)
  if (!a) return false
  const top = normForCompare(candidates[0].title)
  return top === a || top.includes(a) || a.includes(top)
}

// ── Filtre des faux candidats (junk) et match Trakt STRICT ────────────────────

// Mots de politesse / requete / plateformes qui, SEULS, ne sont jamais un titre.
// « merci », « svp », « netflix », « la suite », « le titre »... On rejette aussi
// les fragments interrogatifs (« sur quel site... », « on peut le regarder... »).
const JUNK_STOPWORDS = new Set([
  'merci', 'mercii', 'svp', 'stp', 'please', 'pls', 'thanks', 'thx',
  'suite', 'la suite', 'streaming', 'stream', 'netflix', 'prime', 'disney',
  'le film', 'film', 'le titre', 'titre', 'title', 'name', 'nom',
  'lien', 'link', 'wsh', 'wlh', 'frr', 'frere', 'bro',
])

// Mots qui, presents dans un candidat court, trahissent une QUESTION ou une demande
// (« sur quel site », « on peut le regarder ou », « c'est quoi »...) plutot qu'un titre.
const JUNK_QUESTION_WORDS = /\b(quel|quelle|quoi|ou|comment|site|plateforme|regarder|trouver|voir|peut|peux|dispo|disponible|c['’ ]?est)\b/i

// Vrai si un candidat est du junk (a exclure AVANT toute selection / verification).
function isJunkCandidate(title: string): boolean {
  const n = normForCompare(title)
  if (!n) return true
  if (n.length < 2) return true
  // Mot / locution de politesse ou de plateforme, pris isolement.
  if (JUNK_STOPWORDS.has(n)) return true
  const words = n.split(/\s+/)
  // Mono-mot tres commun (deja couvert par les stopwords, mais on garde le filet).
  if (words.length === 1 && JUNK_STOPWORDS.has(words[0])) return true
  // Fragment interrogatif / demande (souvent capture par le bare-title sans « ? »).
  if (JUNK_QUESTION_WORDS.test(n)) return true
  return false
}

// Match Trakt STRICT : on n'accepte qu'une quasi-egalite apres normalisation. Le but
// est d'ENRICHIR un titre (attacher les ids pour la fiche), jamais de promouvoir un
// faux titre : « Merci » → « Mercy » ne doit PAS compter. On tolere juste la difference
// d'un eventuel article / annee en fin, mais pas une orthographe differente.
function strictTraktMatch(title: string, candidates: MatchCandidate[]): MatchCandidate | null {
  const a = normForCompare(title)
  if (!a) return null
  for (const c of candidates) {
    const b = normForCompare(c.title)
    if (!b) continue
    if (b === a) return c
    // Tolerance « article en tete » : « the X » vs « X » (et inverse).
    if (b === `the ${a}` || a === `the ${b}`) return c
  }
  return null
}

// Match Trakt STRICT en tenant compte de l'annee (pour desambiguiser un titre caption
// « Titre (Annee) »). On exige la quasi-egalite du titre. Quand une annee est fournie, le
// match n'est valide QUE si l'annee du candidat Trakt est compatible (|ecart| <= 1 an,
// pour absorber le drift annonce/sortie). Si aucun candidat meme-titre n'est dans cette
// tolerance, on renvoie null : PAS de fallback title-only sur une autre annee (sinon on
// attacherait les ids d'un homonyme : « Hope » 2026 ne doit pas devenir « Hope » 2013).
// Sans annee fournie, on accepte le 1er match de titre.
const CAPTION_YEAR_TOLERANCE = 1
function strictTraktMatchWithYear(title: string, year: number | null, candidates: MatchCandidate[]): MatchCandidate | null {
  const a = normForCompare(title)
  if (!a) return null
  const titleMatches = candidates.filter((c) => {
    const b = normForCompare(c.title)
    return !!b && (b === a || b === `the ${a}` || a === `the ${b}`)
  })
  if (!titleMatches.length) return null
  if (year == null) return titleMatches[0]
  // Annee fournie : exige une annee Trakt compatible, sinon AUCUN match (null).
  return titleMatches.find((c) => c.year != null && Math.abs(c.year - year) <= CAPTION_YEAR_TOLERANCE) ?? null
}

// Calcule le score de confiance global de la résolution.
//   high   : titre via motif explicite ou hashtag exact, ET match TMDb proche
//   medium : titre depuis commentaire sans motif, ou match TMDb seulement fuzzy
//   low    : seulement la prose de caption, ou aucun match TMDb solide
function scoreConfidence(
  chosen: TitleCandidate | null,
  candidates: MatchCandidate[],
): 'high' | 'medium' | 'low' {
  if (!chosen) return 'low'
  const close = hasCloseMatch(chosen.title, candidates)
  const strongSource = chosen.via === 'pattern' || chosen.via === 'quoted'

  if (strongSource && close) return 'high'
  if (close || chosen.source === 'comment') return 'medium'
  return 'low'
}

// ── Resolution par consensus : commentaires + reponses → titre verifie Trakt ──

// Une ligne de la moulinette d'inspection : un groupe consensus candidat, avec
// le detail de son score et le fait qu'il ait ete confirme (ou non) par Trakt.
type ConsensusDebugRow = {
  title: string
  proposers: number
  likes: number
  score: number
  trakt_matched: boolean
  junk: boolean
  // 'comment' (consensus commentaires/reponses) ou 'caption' (extrait de la legende).
  source: 'comment' | 'caption'
}

// Resultat de la resolution par les commentaires (forme alignee sur /ingest).
type ConsensusResult = {
  resolvedTitle: string | null
  // Plusieurs propositions classees par score de consensus decroissant : la 1ere est
  // la plus probable, les suivantes alimentent le choix manuel (« Autres pistes »).
  candidates: MatchCandidate[]
  confidence: 'high' | 'medium' | 'low' | null
  // Pour la trace / le debug front : tous les groupes consensus candidats avec leur
  // score et leur statut de verification Trakt, tries par score.
  groups: ConsensusDebugRow[]
}

// Petit delai entre appels tikwm pour respecter le rate limit (environ 1 req/s).
function delay(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)) }

// Resout le titre par CONSENSUS. Principe : le NOMBRE de proposeurs arbitre la confiance ;
// Trakt ne sert qu'a ENRICHIR (attacher les ids pour la fiche) et a departager quand le
// consensus est faible (1 seul proposeur). Il ne FILTRE jamais le titre retenu : un film
// trop recent absent de Trakt (« Seven Snipers », 4 proposeurs) doit gagner malgre tout.
//
// Algorithme :
//   1) groupes de consensus, score = proposers*100 + somme(min(likes, 50)).
//   2) on retire les faux candidats (junk : politesse, plateformes, questions) AVANT tout.
//   3) match Trakt STRICT par groupe (quasi-egalite ; « Merci »→« Mercy » ne compte pas).
//   4) resolved_title :
//        maxProposers >= 2  → le groupe non-junk le mieux score (Trakt optionnel).
//        maxProposers == 1  → le mieux score AVEC match Trakt strict ; sinon le mieux
//                             score non-junk (confiance basse). Departage aux likes.
//   5) candidates = top groupes non-junk par score, avec ids Trakt si match strict,
//      sinon titre-seul (l'UI fera recherche manuelle / wishlist).
//   6) confiance : high si #1 >= 3 proposeurs OU (>= 2 ET Trakt) ; medium si 2 prop.,
//      ou 1 prop. + Trakt strict ; low sinon.
async function resolveByConsensus(videoUrl: string, fallbackVideoId: string | null): Promise<ConsensusResult> {
  const empty: ConsensusResult = { resolvedTitle: null, candidates: [], confidence: null, groups: [] }
  const raw = await fetchTikTokCommentsRaw(videoUrl)
  if (!raw || !raw.length) return empty

  // Pool = tous les commentaires (+ reponses des plus repondus).
  const pool: TikComment[] = raw.map((c) => ({ text: c.text, diggCount: c.diggCount, replyTotal: c.replyTotal, nickname: c.nickname }))

  // On va chercher les reponses des ~8 commentaires les plus repondus (rate limit).
  const withReplies = raw
    .filter((c) => c.replyTotal > 0 && c.cid)
    .sort((a, b) => b.replyTotal - a.replyTotal)
    .slice(0, 8)
  for (const c of withReplies) {
    const vid = c.videoId || fallbackVideoId
    if (!vid || !c.cid) continue
    const replies = await fetchTikTokReplies(vid, c.cid)
    for (const r of replies) pool.push(r)
    await delay(1100)
  }

  // Occurrences → groupes consensus tries par score.
  // Type par défaut des candidats titre-seul (sans match Trakt) : série si le pool
  // évoque une série/saison/épisode, sinon film.
  const seriesHint = poolLooksLikeSeries(pool.map((c) => c.text))
  const occurrences = extractOccurrences(pool)
  const allGroups = consensusGroups(occurrences)
  if (!allGroups.length) return empty

  // (2) Retire les faux candidats AVANT toute selection ou verification.
  const groups = allGroups.filter((g) => !isJunkCandidate(g.title))

  // (3) Match Trakt STRICT sur les TOP groupes non-junk (cap a TOP_TO_VERIFY appels).
  const TOP_TO_VERIFY = 5
  const top = groups.slice(0, TOP_TO_VERIFY)
  const verified = await Promise.all(
    top.map(async (g) => {
      const cands = await searchTraktByTitle(g.title)
      const match = strictTraktMatch(g.title, cands)
      return { group: g, match }
    }),
  )

  // Moulinette d'inspection : TOUS les groupes (junk inclus), avec statut Trakt strict.
  // Pour les groupes non verifies (hors top), trakt_matched reste false (non teste).
  const matchByTitle = new Map(verified.map((v) => [normForCompare(v.group.title), !!v.match]))
  const debugRows: ConsensusDebugRow[] = allGroups.map((g) => ({
    title: g.title,
    proposers: g.proposers,
    likes: g.likes,
    score: g.score,
    trakt_matched: matchByTitle.get(normForCompare(g.title)) ?? false,
    junk: isJunkCandidate(g.title),
    source: 'comment',
  }))

  if (!verified.length) {
    // Tous les groupes etaient du junk : la recherche manuelle prendra le relais.
    return { ...empty, groups: debugRows }
  }

  // (5) candidates = top groupes non-junk par score, enrichis des ids si match strict,
  // sinon en titre-seul. Dedoublonne par ids (imdb/tmdb/trakt) ou titre+annee normalises.
  const candidates: MatchCandidate[] = []
  const seen = new Set<string>()
  for (const v of verified) {
    // Type / annee : repris du match strict si on en a un ; sinon inconnu (titre-seul).
    const c: MatchCandidate = v.match
      ? v.match
      : { type: seriesHint ? 'show' : 'movie', title: v.group.title, year: null, ids: {} }
    const key = c.ids.imdb
      ? `imdb:${c.ids.imdb}`
      : c.ids.tmdb != null
        ? `tmdb:${c.ids.tmdb}`
        : c.ids.trakt != null
          ? `trakt:${c.ids.trakt}`
          : `t:${normForCompare(c.title)}:${c.year ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    candidates.push(c)
  }

  // (4) Choix du resolved_title.
  const maxProposers = Math.max(...verified.map((v) => v.group.proposers))
  let winner: typeof verified[number]
  if (maxProposers >= 2) {
    // Consensus solide : le mieux score non-junk gagne, match Trakt ou non.
    winner = verified[0]
  } else {
    // Consensus faible (1 proposeur partout) : on departage par le match Trakt strict.
    winner = verified.find((v) => !!v.match) ?? verified[0]
  }

  // (6) Confiance.
  const p = winner.group.proposers
  const hasTrakt = !!winner.match
  let confidence: 'high' | 'medium' | 'low'
  if (p >= 3 || (p >= 2 && hasTrakt)) confidence = 'high'
  else if (p >= 2 || (p === 1 && hasTrakt)) confidence = 'medium'
  else confidence = 'low'

  // resolved_title = le titre du gagnant (regle 4) ; on remet ce candidat en tete de la
  // liste pour que candidates[0] corresponde toujours a resolved_title.
  const winnerKey = normForCompare(winner.group.title)
  candidates.sort((a, b) => {
    const aw = normForCompare(a.title) === winnerKey ? 0 : 1
    const bw = normForCompare(b.title) === winnerKey ? 0 : 1
    return aw - bw
  })

  return { resolvedTitle: winner.group.title, candidates, confidence, groups: debugRows }
}

// ── Resolution complete d'un partage (factorisee : utilisee par /ingest ET /rescan) ──

// Tout le resultat de la cascade de resolution pour une URL donnee : oembed,
// heuristique, et la sortie consensus (titre resolu + candidats classes + moulinette).
type ResolveResult = {
  url: string
  platform: string
  resolvedUrl: string
  oembed: any
  caption: string
  authorName: string | null
  authorUnique: string | null
  thumb: string | null
  videoId: any
  heuristic: ReturnType<typeof extractHeuristic>
  resolutionSource: 'comment' | 'caption' | 'none'
  resolvedTitle: string | null
  candidates: MatchCandidate[]
  confidence: 'high' | 'medium' | 'low'
  consensus: ConsensusDebugRow[]
  tmdbSearchRan: boolean
  typeGuess: string | null
  yearGuess: number | null
}

// Resout un partage de bout en bout : oembed → heuristique → consensus commentaires
// (verifie Trakt) → fallback caption. C'est la MEME logique pour l'ingestion initiale
// et le rescan, pour qu'un re-scan beneficie automatiquement des ameliorations d'algo.
async function resolveShare(url: string): Promise<ResolveResult> {
  const platform = detectPlatform(url)
  const resolvedUrl = platform === 'tiktok' ? await resolveShortUrl(url) : url

  let oembed: any = null
  if (platform === 'tiktok') oembed = await fetchTikTokOembed(resolvedUrl)

  const caption = clean(oembed?.title || '')
  const authorName = oembed?.author_name ?? null
  const authorUnique = oembed?.author_unique_id ?? null
  const thumb = oembed?.thumbnail_url ?? null
  const videoId = oembed?.embed_product_id ?? null

  const h = extractHeuristic(caption, authorName)

  // ── Cascade de résolution du titre ──────────────────────────────────────────
  // 1) titre CAPTION « Titre (Annee) » verifie Trakt (post d'annonce) : candidat FORT,
  //    prime sur les commentaires UNIQUEMENT s'il matche strictement Trakt.
  // 2) commentaires + reponses par CONSENSUS (verifie Trakt),
  // 3) titre CAPTION non verifie (paren/release) en candidat,
  // 4) caption + hashtags (prose existante, fallback non verifie).
  let resolutionSource: 'comment' | 'caption' | 'none' = 'none'
  let resolvedTitle: string | null = null
  let candidates: MatchCandidate[] = []
  let confidence: 'high' | 'medium' | 'low' = 'low'
  let consensusOut: ConsensusDebugRow[] = []

  // (a) Extraction caption : titres candidats (non junk), verifies Trakt avec annee.
  const captionTitles = extractCaptionTitles(caption).filter((c) => !isJunkCandidate(c.title))
  const captionVerified: Array<{ cand: CaptionTitle; match: MatchCandidate | null }> = []
  for (const c of captionTitles.slice(0, 3)) {
    const cands = await searchTraktByTitle(c.title)
    const match = strictTraktMatchWithYear(c.title, c.year, cands)
    captionVerified.push({ cand: c, match })
  }
  // Lignes debug caption (source 'caption'), inserees en tete de la moulinette.
  const captionRows: ConsensusDebugRow[] = captionVerified.map((v) => ({
    title: v.cand.year != null ? `${v.cand.title} (${v.cand.year})` : v.cand.title,
    proposers: 0,
    likes: 0,
    score: 0,
    trakt_matched: !!v.match,
    junk: false,
    source: 'caption',
  }))
  // Titre caption AUTORITAIRE : un « Titre (Annee) » explicite (via 'paren'), ecrit par
  // l'auteur. Il PRIME sur le consensus commentaires, qu'il soit verifie Trakt ou non
  // (cf. cas Hope : « Hope (2026) » dans la caption bat « burro » des commentaires).
  const captionAuthoritative = captionVerified.find((v) => v.cand.via === 'paren') ?? null

  // Construit le candidat de tete pour un titre caption autoritaire : le match Trakt si
  // l'annee est compatible (avec ids), sinon titre-seul AVEC l'annee de la caption (jamais
  // l'annee d'un homonyme Trakt). high si match Trakt, medium sinon.
  const captionLeadCandidate = (v: { cand: CaptionTitle; match: MatchCandidate | null }): MatchCandidate =>
    v.match ?? { type: 'movie', title: v.cand.title, year: v.cand.year, ids: {} }

  if (platform === 'tiktok') {
    const cons = await resolveByConsensus(resolvedUrl, videoId ? String(videoId) : null)
    consensusOut = [...captionRows, ...cons.groups]

    if (captionAuthoritative) {
      // (1) « Titre (Annee) » explicite : prime sur les commentaires (verifie Trakt ou non).
      const lead = captionLeadCandidate(captionAuthoritative)
      // Le candidat caption en tete, puis les pistes commentaires (« burro »...) en complement.
      candidates = [lead, ...cons.candidates.filter(
        (c) => normForCompare(c.title) !== normForCompare(lead.title),
      )]
      resolvedTitle = lead.title
      confidence = captionAuthoritative.match ? 'high' : 'medium'
      resolutionSource = 'caption'
    } else if (cons.resolvedTitle && cons.confidence) {
      // (2) Pas de « Titre (Annee) » caption : consensus commentaires (inchange).
      resolvedTitle = cons.resolvedTitle
      candidates = cons.candidates
      confidence = cons.confidence
      resolutionSource = 'comment'
    }
  } else {
    // Plateforme non TikTok (pas de commentaires) : seul le titre caption joue.
    consensusOut = captionRows
    if (captionAuthoritative) {
      const lead = captionLeadCandidate(captionAuthoritative)
      resolvedTitle = lead.title
      candidates = [lead]
      confidence = captionAuthoritative.match ? 'high' : 'medium'
      resolutionSource = 'caption'
    }
  }

  // (3) Aucun gagnant : un titre caption FAIBLE (via 'release', sans parentheses) sert
  // uniquement s'il n'y a PAS de consensus commentaires. Titre-seul, avec l'annee caption
  // si presente (jamais l'annee d'un homonyme Trakt). Confiance medium si match Trakt,
  // sinon low. Ce variant n'ECRASE jamais les commentaires (gere en (2) ci-dessus).
  if (!resolvedTitle && captionVerified.length) {
    const best = captionVerified[0]
    const cand: MatchCandidate = best.match
      ? best.match
      : { type: 'movie', title: best.cand.title, year: best.cand.year, ids: {} }
    resolvedTitle = cand.title
    candidates = [cand]
    confidence = best.match ? 'medium' : 'low'
    resolutionSource = 'caption'
  }

  // 4) Fallback caption : on prend la prose nettoyée (ou un hashtag) comme titre.
  // Non verifie Trakt → confiance basse ; la validation manuelle prend le relais.
  if (!resolvedTitle && h.titleGuess) {
    resolvedTitle = h.titleGuess
    candidates = await searchTraktByTitle(h.titleGuess)
    confidence = candidates.length && hasCloseMatch(h.titleGuess, candidates) ? 'medium' : 'low'
    resolutionSource = 'caption'
  }

  const tmdbSearchRan = !!(await traktPublicClientId())

  // type_guess / year_guess depuis le meilleur match si dispo, sinon l'heuristique.
  const topMatch = candidates[0] ?? null
  const typeGuess = topMatch ? (topMatch.type === 'show' ? 'series' : 'movie') : null
  const yearGuess = topMatch?.year ?? h.yearGuess ?? null

  return {
    url, platform, resolvedUrl, oembed, caption,
    authorName, authorUnique, thumb, videoId,
    heuristic: h, resolutionSource, resolvedTitle, candidates, confidence,
    consensus: consensusOut, tmdbSearchRan, typeGuess, yearGuess,
  }
}

// ── POST /ingest : reçoit un partage, résout, extrait, stocke en boîte de réception ──
const IngestSchema = z.object({
  url: z.string().optional(),
  sharedText: z.string().optional(),
})
router.post('/ingest', async (req, res) => {
  const { userId } = ctx(req)
  const parsed = IngestSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() })

  // L'URL peut arriver seule, ou noyée dans le texte de partage Android.
  const raw = clean(parsed.data.url || '')
  const url = raw && /^https?:\/\//i.test(raw) ? raw : firstUrl(clean(parsed.data.sharedText || raw))
  if (!url) return res.status(400).json({ error: 'no_url', detail: 'Aucune URL trouvée dans le partage.' })

  const r = await resolveShare(url)
  // Caption d'affichage : si oembed indisponible, on retombe sur le texte de partage.
  const caption = r.caption || clean(parsed.data.sharedText || '')

  const now = Date.now()
  const { rows } = await db.execute({
    sql: `INSERT INTO companion_inbox
            (user_id, source_platform, source_url, resolved_url, video_id,
             caption, author_name, author_unique_id, thumbnail,
             hashtags, title_guess, year_guess, type_guess,
             status, raw, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
          RETURNING id`,
    args: [
      userId, r.platform, url, r.resolvedUrl, r.videoId,
      caption || null, r.authorName, r.authorUnique, r.thumb,
      JSON.stringify(r.heuristic.hashtags), r.resolvedTitle ?? r.heuristic.titleGuess, r.yearGuess, r.typeGuess,
      r.oembed ? JSON.stringify(r.oembed) : null, now, now,
    ],
  })

  const id = Number((rows[0] as any).id)
  res.json({
    id,
    status: 'pending',
    platform: r.platform,
    resolved_url: r.resolvedUrl,
    caption,
    author: r.authorName,
    thumbnail: r.thumb,
    // Fiche candidate : résultat de la cascade.
    resolved_title: r.resolvedTitle,
    resolution_source: r.resolutionSource,
    confidence: r.confidence,
    candidates: r.candidates,
    tmdb_search_ran: r.tmdbSearchRan,
    consensus: r.consensus,
    extraction: r.heuristic,
    note: r.oembed ? 'oembed_ok' : 'oembed_indisponible',
  })
})

// ── POST /inbox/:id/rescan : re-resout un item existant avec l'algo courant ────
// But : re-scanner un partage deja recu (apres amelioration de l'algo) sans le re-partager.
// Reprend source_url (ou resolved_url), relance la MEME resolution que /ingest, met a jour
// la ligne companion_inbox, et renvoie le resultat au meme format que /ingest. Meme
// controle de propriete que /inbox/:id/decide.
router.post('/inbox/:id/rescan', async (req, res) => {
  const { userId, isAdmin } = ctx(req)
  const id = parseInt(req.params.id, 10)
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'id invalide' })

  const { rows } = await db.execute({
    sql: 'SELECT user_id, source_url, resolved_url FROM companion_inbox WHERE id = ?',
    args: [id],
  })
  if (!rows.length) return res.status(404).json({ error: 'item introuvable' })
  const row = rows[0] as any
  const owner = row.user_id as number | null
  if (!isAdmin && owner != null && owner !== userId) return res.status(403).json({ error: 'forbidden' })

  const url = clean(row.source_url || row.resolved_url || '')
  if (!url) return res.status(400).json({ error: 'no_url', detail: "Aucune URL stockee pour cet item." })

  const r = await resolveShare(url)

  // Met a jour la ligne avec ce qui a ete re-resolu. On ne touche caption / thumbnail
  // que si l'oembed a repondu (sinon on garde l'existant), pour ne pas ecraser une
  // valeur correcte par un null d'un oembed momentanement indisponible.
  const now = Date.now()
  await db.execute({
    sql: `UPDATE companion_inbox
          SET resolved_url = ?,
              video_id = COALESCE(?, video_id),
              caption = COALESCE(?, caption),
              author_name = COALESCE(?, author_name),
              author_unique_id = COALESCE(?, author_unique_id),
              thumbnail = COALESCE(?, thumbnail),
              hashtags = ?,
              title_guess = ?,
              year_guess = ?,
              type_guess = ?,
              raw = COALESCE(?, raw),
              updated_at = ?
          WHERE id = ?`,
    args: [
      r.resolvedUrl,
      r.videoId,
      r.oembed ? (r.caption || null) : null,
      r.authorName,
      r.authorUnique,
      r.thumb,
      JSON.stringify(r.heuristic.hashtags),
      r.resolvedTitle ?? r.heuristic.titleGuess,
      r.yearGuess,
      r.typeGuess,
      r.oembed ? JSON.stringify(r.oembed) : null,
      now,
      id,
    ],
  })

  res.json({
    id,
    status: 'pending',
    platform: r.platform,
    resolved_url: r.resolvedUrl,
    caption: r.caption,
    author: r.authorName,
    thumbnail: r.thumb,
    resolved_title: r.resolvedTitle,
    resolution_source: r.resolutionSource,
    confidence: r.confidence,
    candidates: r.candidates,
    tmdb_search_ran: r.tmdbSearchRan,
    consensus: r.consensus,
    extraction: r.heuristic,
    note: r.oembed ? 'oembed_ok' : 'oembed_indisponible',
  })
})

// ── POST /fiche : enrichit un candidat (film/série) en fiche complète ─────────
// Étape 2a du Sprint Companion : à partir d'un identifiant Trakt/IMDb/TMDb,
// on construit une fiche détaillée (affiche, casting, synopsis, note, bande
// annonce) pour validation par l'utilisateur avant enregistrement. Tout passe
// par l'API Trakt publique (client_id seul).

const FicheIdsSchema = z
  .object({
    trakt: z.number().optional(),
    imdb: z.string().optional(),
    tmdb: z.number().optional(),
  })
  .refine((ids) => ids.trakt != null || (ids.imdb && ids.imdb.length > 0) || ids.tmdb != null, {
    message: 'Au moins un identifiant (trakt, imdb ou tmdb) est requis.',
  })

const FicheSchema = z.object({
  type: z.enum(['movie', 'show']),
  ids: FicheIdsSchema,
})

// Préfixe https:// aux chemins d'images Trakt (renvoyés sans protocole).
function ficheImg(path?: string | null): string | null {
  if (!path) return null
  return path.startsWith('http') ? path : `https://${path}`
}

// Appel REST Trakt (lecture publique). Renvoie data + Response, lance en cas
// d'erreur HTTP (géré par le try/catch de la route).
async function traktGet<T = any>(path: string): Promise<{ data: T; res: Response }> {
  const TRAKT_CLIENT_ID = await traktPublicClientId()
  const r = await fetch(`${TRAKT_API}${path}`, {
    headers: {
      'Content-Type': 'application/json',
      'trakt-api-version': '2',
      'trakt-api-key': TRAKT_CLIENT_ID,
      'User-Agent': UA,
    },
    signal: AbortSignal.timeout(15000) as any,
  })
  if (!r.ok) {
    const err: any = new Error(`Trakt a répondu ${r.status}`)
    err.status = r.status
    throw err
  }
  const data = (await r.json()) as T
  return { data, res: r }
}

// Extrait la clé vidéo YouTube d'une URL de bande annonce Trakt. Gère les formes
// youtube.com/watch?v=KEY, youtu.be/KEY et youtube.com/embed/KEY. Renvoie null
// si l'URL est absente ou non reconnue.
function youtubeKey(url?: string | null): string | null {
  if (!url) return null
  const s = String(url)
  const m =
    s.match(/[?&]v=([A-Za-z0-9_-]{6,})/) ||
    s.match(/youtu\.be\/([A-Za-z0-9_-]{6,})/) ||
    s.match(/youtube\.com\/embed\/([A-Za-z0-9_-]{6,})/)
  return m ? m[1] : null
}

router.post('/fiche', async (req, res) => {
  if (!(await traktPublicClientId())) return res.status(503).json({ error: 'Trakt non configuré : saisis les clés Trakt depuis un profil (bouton Trakt).' })

  const parsed = FicheSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() })

  const { type, ids } = parsed.data
  // On privilégie l'id trakt, sinon l'id imdb (Trakt accepte un id imdb dans le
  // chemin, ex. /movies/tt1234567). On ne tente pas le tmdb seul ici car il ne
  // sert pas directement d'identifiant de chemin Trakt.
  const slug = ids.trakt != null ? String(ids.trakt) : ids.imdb
  if (!slug) {
    return res.status(400).json({ error: 'Identifiant trakt ou imdb requis pour interroger Trakt.' })
  }

  const base = type === 'movie' ? 'movies' : 'shows'

  try {
    // 1) Résumé (synopsis, note, genres, trailer, ids, images).
    const { data: summary } = await traktGet<any>(`/${base}/${encodeURIComponent(slug)}?extended=full,images`)

    // 2) Casting + équipe (best effort : si l'appel échoue, on garde une fiche
    // sans casting plutôt que d'échouer toute la requête).
    let people: any = null
    try {
      const r = await traktGet<any>(`/${base}/${encodeURIComponent(slug)}/people?extended=full`)
      people = r.data
    } catch {
      people = null
    }

    // Casting principal : 10 premiers (nom + personnage).
    const cast = Array.isArray(people?.cast)
      ? people.cast
          .slice(0, 10)
          .map((c: any) => ({ name: clean(c?.person?.name), character: clean(c?.character) || null }))
          .filter((c: any) => c.name)
      : []

    // Réalisateur / créateur. Pour une série, on prend les créateurs si présents
    // (crew.created), sinon le(s) réalisateur(s) (crew.directing, job Director).
    let director: string | null = null
    if (type === 'show' && Array.isArray(people?.crew?.created) && people.crew.created.length) {
      director =
        people.crew.created
          .map((c: any) => clean(c?.person?.name))
          .filter(Boolean)
          .join(', ') || null
    }
    if (!director && Array.isArray(people?.crew?.directing)) {
      director =
        people.crew.directing
          .filter((c: any) => clean(c?.job).toLowerCase() === 'director')
          .map((c: any) => clean(c?.person?.name))
          .filter(Boolean)
          .join(', ') || null
    }

    // 3) Bande annonce : URL brute + clé YouTube extraite.
    const trailerUrl = summary?.trailer ? clean(summary.trailer) : null
    const trailerKey = youtubeKey(trailerUrl)

    // Images : poster + fanart (backdrop). Trakt renvoie des tableaux de chemins
    // sans protocole, on prend le premier et on préfixe https.
    const poster = ficheImg(summary?.images?.poster?.[0]) ?? null
    const backdrop = ficheImg(summary?.images?.fanart?.[0]) ?? null

    const outIds: { trakt?: number; imdb?: string; tmdb?: number } = {}
    if (summary?.ids?.trakt != null) outIds.trakt = Number(summary.ids.trakt)
    if (summary?.ids?.imdb) outIds.imdb = summary.ids.imdb
    if (summary?.ids?.tmdb != null) outIds.tmdb = Number(summary.ids.tmdb)

    res.json({
      type,
      title: clean(summary?.title) || null,
      year: typeof summary?.year === 'number' ? summary.year : null,
      tagline: summary?.tagline ? clean(summary.tagline) : null,
      overview: summary?.overview ? clean(summary.overview) : null,
      runtime: typeof summary?.runtime === 'number' ? summary.runtime : null,
      rating: typeof summary?.rating === 'number' ? summary.rating : null,
      genres: Array.isArray(summary?.genres) ? summary.genres : [],
      // released pour un film, first_aired pour une série.
      released: summary?.released ?? summary?.first_aired ?? null,
      poster,
      backdrop,
      director,
      cast,
      trailer_url: trailerUrl,
      trailer_youtube_key: trailerKey,
      ids: outIds,
    })
  } catch (e: any) {
    const status = e?.status === 404 ? 404 : 502
    const msg = status === 404 ? 'Média introuvable sur Trakt.' : `Trakt indisponible : ${e?.message ?? 'erreur réseau'}`
    res.status(status).json({ error: msg })
  }
})

// ── GET /inbox : liste les partages à traiter (du profil, ou tous si admin) ───
router.get('/inbox', async (req, res) => {
  const { userId, isAdmin } = ctx(req)
  const status = clean(req.query.status)
  const wheres: string[] = []
  const args: any[] = []
  if (!isAdmin) { wheres.push('(user_id = ? OR user_id IS NULL)'); args.push(userId) }
  if (status) { wheres.push('status = ?'); args.push(status) }
  const whereSql = wheres.length ? `WHERE ${wheres.join(' AND ')}` : ''
  const { rows } = await db.execute({
    sql: `SELECT id, user_id, source_platform, source_url, resolved_url, video_id,
                 caption, author_name, author_unique_id, thumbnail,
                 hashtags, title_guess, year_guess, type_guess,
                 status, matched_app, matched_ref_id, matched_title,
                 created_at, updated_at
          FROM companion_inbox ${whereSql}
          ORDER BY created_at DESC LIMIT 200`,
    args,
  })
  res.json(rows.map((r: any) => ({ ...r, hashtags: safeParse(r.hashtags) })))
})

function safeParse(s: any): any {
  if (!s) return []
  try { return JSON.parse(s) } catch { return [] }
}

// ── POST /match : disponibilite catalogue d'un media resolu ───────────────────
// Reutilise la logique de cross-ref de Discover (Plex perso + IPTV par langue +
// services streaming via Plex Discover) et renvoie un MatchResult avec un statut
// synthetique : in_catalogue | streaming_only | not_found (-> wishlist).
const MatchSchema = z.object({
  title: z.string().min(1),
  year: z.number().nullable().optional(),
  type: z.enum(['movie', 'show']),
  ids: z
    .object({
      tmdb: z.number().optional(),
      imdb: z.string().optional(),
    })
    .optional(),
})
router.post('/match', async (req, res) => {
  const parsed = MatchSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() })
  try {
    const result = await matchCatalogue({
      title: clean(parsed.data.title),
      year: parsed.data.year ?? null,
      type: parsed.data.type,
      ids: parsed.data.ids,
    })
    res.json(result)
  } catch (e: any) {
    res.status(502).json({ error: e?.message ?? 'match_failed' })
  }
})

// ── POST /inbox/:id/decide : tranche le sort d'un item de la boite de reception ─
// decision : 'matched' (rattache a un media, ajoute a une playlist cote front) |
// 'wishlist' (existe mais hors catalogue) | 'ignored'. Met a jour le statut et,
// optionnellement, la trace du media retenu (matched_*).
const DecideSchema = z.object({
  decision: z.enum(['matched', 'wishlist', 'ignored']),
  matched_app: z.string().optional(),
  matched_ref_id: z.string().optional(),
  matched_title: z.string().optional(),
})
router.post('/inbox/:id/decide', async (req, res) => {
  const { userId, isAdmin } = ctx(req)
  const id = parseInt(req.params.id, 10)
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'id invalide' })
  const parsed = DecideSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() })

  // Verifie que l'item est visible par ce profil (proprietaire, sans profil, ou admin).
  const { rows } = await db.execute({ sql: 'SELECT user_id FROM companion_inbox WHERE id = ?', args: [id] })
  if (!rows.length) return res.status(404).json({ error: 'item introuvable' })
  const owner = (rows[0] as any).user_id as number | null
  if (!isAdmin && owner != null && owner !== userId) return res.status(403).json({ error: 'forbidden' })

  const d = parsed.data
  await db.execute({
    sql: `UPDATE companion_inbox
          SET status = ?, matched_app = ?, matched_ref_id = ?, matched_title = ?, updated_at = ?
          WHERE id = ?`,
    args: [d.decision, d.matched_app ?? null, d.matched_ref_id ?? null, d.matched_title ?? null, Date.now(), id],
  })
  res.json({ ok: true, id, status: d.decision })
})

// ── DELETE /inbox/:id : retire un item de la boite de reception (Decouvertes) ──
// Meme controle de propriete que /inbox/:id/decide : admin, proprietaire, ou item
// sans profil (user_id null).
router.delete('/inbox/:id', async (req, res) => {
  const { userId, isAdmin } = ctx(req)
  const id = parseInt(req.params.id, 10)
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'id invalide' })

  const { rows } = await db.execute({ sql: 'SELECT user_id FROM companion_inbox WHERE id = ?', args: [id] })
  if (!rows.length) return res.status(404).json({ error: 'item introuvable' })
  const owner = (rows[0] as any).user_id as number | null
  if (!isAdmin && owner != null && owner !== userId) return res.status(403).json({ error: 'forbidden' })

  await db.execute({ sql: 'DELETE FROM companion_inbox WHERE id = ?', args: [id] })
  res.json({ ok: true })
})

// ── GET /search?q=... : recherche manuelle de titre (Trakt) ───────────────────
// Sert a resoudre a la main un partage non identifie automatiquement (l'utilisateur
// tape le titre qu'il a vu). Renvoie des candidats au meme format que /ingest.
router.get('/search', async (req, res) => {
  const q = clean(req.query.q)
  if (q.length < 2) return res.json([])
  try {
    res.json(await searchTraktByTitle(q, 10))
  } catch (e: any) {
    res.status(502).json({ error: e?.message ?? 'search_failed' })
  }
})

// ── GET /apk : telecharge l'APK de l'app companion (depuis le volume /apk) ─────
// Sert au lien de telechargement affiche dans le Hub (modale d'appairage). Public
// (pas d'admin) pour pouvoir le recuperer depuis le telephone.
const COMPANION_APK = '/apk/hub-companion-debug.apk'
router.get('/apk', (_req, res) => {
  if (!fs.existsSync(COMPANION_APK)) return res.status(404).json({ error: 'apk indisponible' })
  res.download(COMPANION_APK, 'HMCompanion.apk')
})

export default router
