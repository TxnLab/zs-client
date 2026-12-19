// Keeping secrets out of the local folder's index and out of what the model
// reads. Two layers, both run in the folder worker:
//
// - By name: key, keystore and credential files are never opened. The walk
//   counts them as skipped, whatever their extension, so a phase-2 code index
//   inherits the rule.
// - By content: notes are where pasted keys end up. Well-known token formats
//   are replaced with REDACTED before a note is chunked and again when it is
//   read, so neither the sealed index nor a read result ever holds one.
//
// The patterns are few and precise on purpose: a false positive blanks part of
// someone's prose, and the model then reads a note that isn't what they wrote.
// A missed exotic format is the lesser failure; the formats below are the
// ones that turn up pasted into notes.

import { bip39Words } from './bip39-english.ts'

export const REDACTED = '[redacted secret]'

/**
 * Bumped with every change to PATTERNS. The index records it, and one built
 * under another version is rebuilt in full (folder-index.ts isCompatible):
 * incremental reuse keys on size and mtime, so without this a note indexed
 * before a pattern was added would keep its unredacted chunks.
 */
export const SECRETS_VERSION = 2

// ─── By name ────────────────────────────────────────────────────────

// Private keys and keystores (`.key` is also Keynote's extension, which is
// never a note either), password databases, Terraform variables.
const SECRET_EXTENSIONS = [
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.ppk',
  '.kdbx',
  '.tfvars',
]

const SECRET_NAMES: readonly RegExp[] = [
  // SSH keys, and their .pub halves (harmless, but never a note).
  /^id_(rsa|dsa|ecdsa|ed25519)/,
  // AWS's shared credentials file, and downloaded credential JSON.
  /^credentials$/,
  /^credentials.*\.json$/,
  /^secrets.*\.(json|ya?ml|toml)$/,
  /^service-account.*\.json$/,
  // Terraform state holds every secret a plan touched, in plain text.
  /\.tfstate/,
  /^kubeconfig$/,
  /^htpasswd$/,
]

/** A file the walk must never open. `.env*` and other dot-files are already skipped. */
export function isSecretFileName(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    SECRET_EXTENSIONS.some((ext) => lower.endsWith(ext) && lower.length > ext.length) ||
    SECRET_NAMES.some((re) => re.test(lower))
  )
}

// ─── By content ─────────────────────────────────────────────────────

interface SecretPattern {
  re: RegExp
  /** Which part of a match is the secret; the whole match when absent. */
  group?: number
  /** A last check on a whole match the regex alone can't settle (not with `group`). */
  accept?: (secret: string) => boolean
}

// `sk-` alone also starts slugs and prose ("sk-learn"). A key is long, and
// random enough to mix upper case, lower case and digits.
function looksRandom(secret: string): boolean {
  const body = secret.replace(/^sk-(proj-|ant-(api\d+-)?|svcacct-|admin-)?/, '')
  return /[a-z]/.test(body) && /[A-Z]/.test(body) && /\d/.test(body)
}

const PATTERNS: readonly SecretPattern[] = [
  // PEM and PGP private keys: through the matching END line, or when the END
  // line is missing (a truncated paste), through the base64 and armor-header
  // lines that follow (whole lines only: prose after it stays), however they
  // are indented or quoted (a Markdown code block, a `>` quote). The END
  // search never crosses another BEGIN, so a file of bare BEGIN lines is
  // scanned once, not once per line. Public keys and certificates are not
  // secrets.
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:(?:(?!-----BEGIN )[\s\S])*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|[ \t]*(?:\r?\n[ \t>]*(?:[A-Za-z0-9+/=]*|[A-Za-z][A-Za-z0-9-]*: [^\r\n]*)[ \t]*(?=\r?\n|$))*)/g,
  },
  // AWS access key ids.
  { re: /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g },
  // AWS secret access keys and session tokens have no prefix of their own,
  // so only beside their name: a credentials file, an env export, or the JSON
  // the AWS CLI prints ("SecretAccessKey", "SessionToken").
  {
    re: /((?:aws_)?secret_?access_?key|aws_secret_key)(["']?\s*[:=]\s*["']?)([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/gi,
    group: 3,
  },
  {
    re: /((?:aws_)?session_?token)(["']?\s*[:=]\s*["']?)([A-Za-z0-9/+=]{100,})/gi,
    group: 3,
  },
  // GitHub: classic tokens and fine-grained personal access tokens.
  { re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g },
  { re: /\bgithub_pat_[A-Za-z0-9_]{36,}/g },
  // GitLab personal access tokens.
  { re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  // Slack: tokens carry a numeric segment after the type, so "xoxo" and the
  // like never match; app tokens; incoming webhook URLs.
  { re: /\bxox[abprsecd]-(?:\d+-)+[A-Za-z0-9-]+/g },
  { re: /\bxapp-\d-[A-Za-z0-9]+-\d+-[A-Za-z0-9]+/g },
  { re: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]+/g },
  // OpenAI and Anthropic style API keys.
  { re: /\bsk-[A-Za-z0-9_-]{20,}/g, accept: looksRandom },
  // Stripe secret and restricted keys (publishable `pk_` keys are public).
  { re: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g },
  // Google API keys.
  { re: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g },
  // npm access tokens.
  { re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  // JWTs: a JSON header and payload, each base64url starting `{"`.
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g },
]

/**
 * The marker plus the line breaks the secret spanned: a note keeps its line
 * count, so line numbers in a read range (and later a grep) still mean the
 * same lines as the file on disk.
 */
function marker(secret: string): string {
  let breaks = 0
  for (const c of secret) if (c === '\n') breaks++
  return REDACTED + '\n'.repeat(breaks)
}

export interface Redaction {
  text: string
  /** Secrets replaced. Counted for the stats; what they were is never kept. */
  count: number
}

// ─── Seed phrases ───────────────────────────────────────────────────
//
// A wallet recovery phrase: Algorand's 25 words, or a BIP-39 wallet's 12 or
// 24, all from the BIP-39 English list (Algorand uses the same list). Between
// words: whitespace, newlines and commas, optionally numbered ("1." / "1)").
//
// Any run of 12 or more listed words is redacted whole, not only runs of
// exactly 12, 24 or 25: a phrase pasted beside another listed word ("wallet"
// on the next line, "seed" before it) makes a longer run, and an exact-length
// rule would let that phrase through. Prose doesn't make such runs, since its
// commonest words ("the", "and", "of", "is", "for") aren't on the list. At
// least a third of a run's words must also be distinct: filler that repeats a
// listed word ("word word word …") is not a phrase, while even a phrase from
// constant entropy (a test wallet) repeats each word at most three times.

/** The shortest phrase (12 words, BIP-39); shorter runs are left as written. */
export const SEED_PHRASE_MIN_WORDS = 12

const WORD = /[A-Za-z]+/g
// What may sit between two words of a phrase. Sticky, and run in place at the
// gap: this pass visits every word of every note, so it allocates nothing it
// doesn't have to.
const PHRASE_GAP = /[\s,]*(?:\d{1,2}[.)][\s,]*)?/y
// Every BIP-39 English word is 3 to 8 letters: anything else is looked up never.
const LISTED_MIN = 3
const LISTED_MAX = 8

function isPhraseGap(text: string, from: number, to: number): boolean {
  PHRASE_GAP.lastIndex = from
  return PHRASE_GAP.test(text) && PHRASE_GAP.lastIndex === to
}

function redactSeedPhrases(text: string): Redaction {
  const words = bip39Words()
  const spans: Array<[number, number]> = []
  let start = -1
  let end = -1
  let length = 0
  const distinct = new Set<string>()
  const close = () => {
    if (length >= SEED_PHRASE_MIN_WORDS && distinct.size * 3 >= length) spans.push([start, end])
    length = 0
    distinct.clear()
  }
  for (const m of text.matchAll(WORD)) {
    const at = m.index
    const n = m[0].length
    const word = n >= LISTED_MIN && n <= LISTED_MAX ? m[0].toLowerCase() : ''
    const listed = word !== '' && words.has(word)
    if (listed && length > 0 && isPhraseGap(text, end, at)) {
      end = at + m[0].length
      length++
      distinct.add(word)
      continue
    }
    close()
    if (listed) {
      start = at
      end = at + m[0].length
      length = 1
      distinct.add(word)
    }
  }
  close()
  if (spans.length === 0) return { text, count: 0 }
  let out = ''
  let from = 0
  for (const [s, e] of spans) {
    out += text.slice(from, s) + marker(text.slice(s, e))
    from = e
  }
  return { text: out + text.slice(from), count: spans.length }
}

export function redactSecrets(text: string): Redaction {
  // First: the other markers' own words ("redacted", "secret") are on the
  // list, and must not join a phrase beside them.
  const phrases = redactSeedPhrases(text)
  let count = phrases.count
  let out = phrases.text
  for (const { re, group, accept } of PATTERNS) {
    out = out.replace(re, (match: string, ...groups: unknown[]) => {
      if (group === undefined) {
        if (accept && !accept(match)) return match
        count++
        return marker(match)
      }
      const secret = groups[group - 1] as string
      count++
      const at = match.lastIndexOf(secret)
      return match.slice(0, at) + marker(secret) + match.slice(at + secret.length)
    })
  }
  return { text: out, count }
}
