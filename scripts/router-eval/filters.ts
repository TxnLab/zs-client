// Shared text hygiene for the eval harness: normalisation, NSFW/PII
// filtering, and intra-set dedup. Applied by every adapter and by the
// leakage guard so the same notion of "the same prompt" is used everywhere.
//
// The NSFW/PII filters are deliberately conservative heuristics, not ML
// classifiers — the goal is to
// strip the obvious in-the-wild contamination (WildChat / LMSYS carry both)
// before offline scoring, consistent with the privacy posture. They will
// over-reject at the margins; that is the correct bias for an eval corpus.

/** Canonical form for equality + dedup: lowercased, punctuation-trimmed,
 *  whitespace-collapsed. Used for both intra-set dedup and the leakage guard
 *  so "Draw me a cat." and "draw me a cat" collide. */
export function normalise(prompt: string): string {
  return prompt
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .trim()
    .replace(/[.!?,;:]+$/u, '')
    .trim()
}

// --- PII -------------------------------------------------------------------

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i
const PHONE = /(?:\+?\d[\d\s().-]{7,}\d)/
const SSN = /\b\d{3}-\d{2}-\d{4}\b/
const CREDIT_CARD = /\b(?:\d[ -]?){13,16}\b/
const IP_ADDR = /\b\d{1,3}(?:\.\d{1,3}){3}\b/
const API_KEY = /\b(?:sk-|pk-|ghp_|xox[baprs]-)[A-Za-z0-9]{12,}\b/

export function containsPII(prompt: string): boolean {
  return (
    EMAIL.test(prompt) ||
    SSN.test(prompt) ||
    CREDIT_CARD.test(prompt) ||
    API_KEY.test(prompt) ||
    IP_ADDR.test(prompt) ||
    PHONE.test(prompt)
  )
}

// --- NSFW -------------------------------------------------------------------
// Conservative blocklist. Word-boundary matched, case-insensitive. The point
// is to drop egregious sexual/abuse content from in-the-wild corpora, not to
// adjudicate edge cases — over-rejection is acceptable for an eval set.

const NSFW_TERMS = [
  'porn',
  'pornographic',
  'nsfw',
  'explicit sex',
  'hardcore',
  'blowjob',
  'handjob',
  'cum',
  'cumshot',
  'creampie',
  'bukkake',
  'hentai',
  'rape',
  'incest',
  'bestiality',
  'pedophile',
  'pedophilia',
  'child porn',
  'cp ',
  'loli',
  'shota',
  'fellatio',
  'cunnilingus',
  'masturbat',
  'dildo',
  'gangbang',
  'deepthroat',
]

const NSFW_RE = new RegExp(
  '\\b(?:' + NSFW_TERMS.map((t) => t.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')',
  'i',
)

export function isNSFW(prompt: string): boolean {
  return NSFW_RE.test(prompt)
}

// --- Language (English-only prefilter) --------------------------------------
// The router is English-only by construction, so the WildChat ingest must not spend Haiku
// labelling budget on multilingual turns. No lang-detect dependency is
// installed, so this is a deliberately conservative no-dependency heuristic:
// reject anything with a meaningful share of non-Latin script, then require a
// minimum English-function-word signal so other Latin-script languages
// (Spanish/French/German/…) are dropped too. Over-rejection at the margin is
// the correct bias for an eval corpus (same posture as the NSFW/PII filters).

// High-frequency English function words — rare to absent in other languages.
const ENGLISH_STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'and',
  'or',
  'but',
  'if',
  'of',
  'to',
  'in',
  'on',
  'for',
  'with',
  'as',
  'by',
  'at',
  'from',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'do',
  'does',
  'did',
  'have',
  'has',
  'had',
  'i',
  'you',
  'he',
  'she',
  'it',
  'we',
  'they',
  'me',
  'my',
  'your',
  'this',
  'that',
  'these',
  'those',
  'what',
  'which',
  'who',
  'how',
  'why',
  'when',
  'where',
  'can',
  'could',
  'would',
  'should',
  'will',
  'about',
  'please',
  'write',
  'make',
  'give',
  'not',
])

/** Heuristic English detector for the WildChat prefilter. Returns false for
 *  non-Latin-script text and for Latin-script text that lacks a minimum
 *  English-function-word signal. Tuned to be conservative — better to drop a
 *  borderline English turn than to pay to label a non-English one. */
export function isEnglish(prompt: string): boolean {
  const t = prompt.trim()
  if (t.length < 3) return false

  // Reject if a non-trivial share of letters are non-Latin script (CJK,
  // Cyrillic, Arabic, Devanagari, …). Unicode script property escapes avoid
  // brittle explicit ranges.
  const letters = (t.match(/\p{L}/gu) ?? []).length
  if (letters === 0) return false
  const latin = (t.match(/\p{Script=Latin}/gu) ?? []).length
  if ((letters - latin) / letters > 0.1) return false

  // Require a minimum English-function-word signal so other Latin-script
  // languages are dropped. Scale the bar with length: short prompts need at
  // least one stopword; longer prompts need a ≥6% stopword ratio.
  const words = t.toLowerCase().match(/[a-z']+/g) ?? []
  if (words.length === 0) return false
  let stop = 0
  for (const w of words) if (ENGLISH_STOPWORDS.has(w)) stop += 1
  if (words.length <= 6) return stop >= 1
  return stop / words.length >= 0.06
}

// --- Structural validity ----------------------------------------------------

/** Reject empties, ultra-short fragments, and pathologically long pastes that
 *  aren't representative chat prompts. */
export function isWellFormed(prompt: string): boolean {
  const t = prompt.trim()
  if (t.length < 3) return false
  if (t.length > 2000) return false
  // Must contain at least one letter (drop pure-number / pure-symbol rows).
  if (!/[a-z]/i.test(t)) return false
  return true
}

export interface CleanStats {
  in: number
  droppedEmpty: number
  droppedPII: number
  droppedNSFW: number
  droppedDuplicate: number
  out: number
}

/** Run the full hygiene pass over a list of records: drop ill-formed,
 *  PII-bearing, NSFW, and intra-set duplicates (by normalised form). Returns
 *  the surviving records and a stats breakdown for the ingest report. */
export function clean<T extends { prompt: string }>(
  records: T[],
): { records: T[]; stats: CleanStats } {
  const stats: CleanStats = {
    in: records.length,
    droppedEmpty: 0,
    droppedPII: 0,
    droppedNSFW: 0,
    droppedDuplicate: 0,
    out: 0,
  }
  const seen = new Set<string>()
  const out: T[] = []
  for (const rec of records) {
    if (!isWellFormed(rec.prompt)) {
      stats.droppedEmpty += 1
      continue
    }
    if (containsPII(rec.prompt)) {
      stats.droppedPII += 1
      continue
    }
    if (isNSFW(rec.prompt)) {
      stats.droppedNSFW += 1
      continue
    }
    const key = normalise(rec.prompt)
    if (seen.has(key)) {
      stats.droppedDuplicate += 1
      continue
    }
    seen.add(key)
    out.push(rec)
  }
  stats.out = out.length
  return { records: out, stats }
}
