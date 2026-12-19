/**
 * The note an approval's fund group carries: the app's origin and generation,
 * sealed to the user, so a later build can rebuild the user's list of
 * connected apps from an indexer alone.
 *
 * It is per-user ciphertext on a public chain, kept forever, so its shape is
 * permanent: every field, the padding, the AAD and the stanza tag of the codec
 * that seals it. A reader must open every note ever written; nothing here can
 * change without a new `v` beside the old.
 *
 * The plaintext is padded to one fixed length so the sealed note is one fixed
 * length too: a note's size would otherwise tell anyone reading the chain how
 * long the app's origin is.
 *
 * Writing and reading answer different questions, so they check different
 * things. The writer asks "may an app connect from this origin today?", and
 * today's origin policy (./origin, the runtime URL parser) answers it. The
 * reader asks only "is this a note?", and a grammar frozen in this file
 * answers it. The reader must not ask the policy: a later build that tightens
 * it (drops http://localhost, say) would read every note written under the old
 * one as garbage, and a restore would silently lose those cards; and URL
 * parsers disagree at the edges, so a note one engine wrote could be
 * unreadable in another. Nor does it need to: a restore that consumes a note
 * must anyway check that the origin and generation derive the card the note
 * was sent to, and that check, not this one, is what makes a note trusted.
 */
import type { EncryptionCodec } from '../persistence/codec'
import { MAX_CONNECT_ORIGIN_BYTES, canonicalConnectOrigin } from './origin'
import { MAX_CONNECT_GENERATION } from './seed'

export const FUND_NOTE_PLAINTEXT_BYTES = 320

/** The consensus limit on a transaction's note. */
export const MAX_ALGORAND_NOTE_BYTES = 1024

export interface FundNote {
  origin: string
  generation: number
}

// The frozen grammar. Literals, not imports from ./origin or ./seed, so that
// moving a writer's limit can never make an old note unreadable; the tests pin
// that the writer's limits stay within these.
//
// The scheme, then printable ASCII except `"` and `\`: the characters JSON
// writes as themselves, so the origin's bytes in the plaintext are its own,
// and one byte each.
const NOTE_ORIGIN_RE = /^https?:\/\/[\x21\x23-\x5b\x5d-\x7e]+$/
const NOTE_MAX_ORIGIN_BYTES = 267
const NOTE_MAX_GENERATION = 4294967295

function inNoteGrammar(origin: string, generation: number): boolean {
  return (
    Number.isInteger(generation) &&
    generation >= 0 &&
    generation <= NOTE_MAX_GENERATION &&
    origin.length <= NOTE_MAX_ORIGIN_BYTES &&
    NOTE_ORIGIN_RE.test(origin)
  )
}

// No validation here: the writer and the reader each check first, and the
// reader's check must not depend on anything outside this file.
function formatFundNote(origin: string, generation: number): string {
  return `{"v":1,"g":${generation},"o":"${origin}"}`.padEnd(FUND_NOTE_PLAINTEXT_BYTES, ' ')
}

/**
 * The fixed-length plaintext for `note`. Throws for an origin an app may not
 * connect from today, and for anything outside the reader's grammar or that
 * would not fit: with the longest origin and the largest generation the JSON
 * is 296 bytes, under the 320.
 */
export function encodeFundNote(note: FundNote): string {
  const { origin, generation } = note
  if (canonicalConnectOrigin(origin) !== origin) {
    throw new Error(`connect: fund note origin is not canonical: ${origin}`)
  }
  if (origin.length > MAX_CONNECT_ORIGIN_BYTES) {
    throw new Error(`connect: fund note origin is ${origin.length} bytes`)
  }
  if (!Number.isInteger(generation) || generation < 0 || generation > MAX_CONNECT_GENERATION) {
    throw new Error(`connect: fund note generation out of range: ${generation}`)
  }
  if (!inNoteGrammar(origin, generation)) {
    throw new Error(`connect: fund note origin is outside the note grammar: ${origin}`)
  }
  return formatFundNote(origin, generation)
}

/**
 * Whether a note can carry `origin`. Asked when a request is parsed, so an app
 * whose origin no note could hold is refused before Approve, not when the
 * group is sent. The encoder itself answers, so the two cannot disagree.
 */
export function fundNoteCarries(origin: string): boolean {
  try {
    encodeFundNote({ origin, generation: 0 })
    return true
  } catch {
    return false
  }
}

/**
 * The note `plaintext` encodes, or null. Strict about form: only the exact
 * bytes the formatter would write for an (origin, generation) in the frozen
 * grammar are a note, so one note has one spelling and a reader never has to
 * choose between two readings of it. Not about policy: an origin no app may
 * connect from today still reads back (see the header for why).
 */
export function decodeFundNote(plaintext: string): FundNote | null {
  if (plaintext.length !== FUND_NOTE_PLAINTEXT_BYTES) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(plaintext.replace(/ +$/, ''))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const { v, g, o } = parsed as Record<string, unknown>
  if (v !== 1 || typeof g !== 'number' || typeof o !== 'string') return null
  if (!inNoteGrammar(o, g)) return null
  return formatFundNote(o, g) === plaintext ? { origin: o, generation: g } : null
}

// Binds a note to the card it funded, so a note copied onto another card's
// group does not open there. Built per call: a module-scope encode survives
// dead-code elimination (./seed).
function fundNoteAAD(cardAddress: string): Uint8Array {
  return new TextEncoder().encode(`connect:note:v1:${cardAddress}`)
}

export async function sealFundNote(
  args: FundNote & { cardAddress: string },
  codec: EncryptionCodec,
): Promise<Uint8Array> {
  const plaintext = encodeFundNote({ origin: args.origin, generation: args.generation })
  const sealed = await codec.encrypt(plaintext, fundNoteAAD(args.cardAddress))
  if (sealed.length === 0 || sealed.length > MAX_ALGORAND_NOTE_BYTES) {
    throw new Error(`connect: sealed fund note is ${sealed.length} bytes`)
  }
  return sealed
}

/**
 * The note sealed in `note` for `cardAddress`, or null. Any note on chain can
 * be anyone's, so a failure to open is an answer, not an error.
 */
export async function openFundNote(
  note: Uint8Array,
  cardAddress: string,
  codec: EncryptionCodec,
): Promise<FundNote | null> {
  try {
    return decodeFundNote(await codec.decrypt(note, fundNoteAAD(cardAddress)))
  } catch {
    return null
  }
}
