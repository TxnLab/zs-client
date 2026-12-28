/**
 * The note on every group that pays into a site's spending grant: the site's
 * origin and the grant's id, sealed to the user, so a later build can rebuild
 * the user's list of connected apps from an indexer alone.
 *
 * It is per-user ciphertext on a public chain, kept forever, so its shape is
 * permanent: every field, the padding, the AAD and the stanza tag of the codec
 * that seals it. A reader must open every note ever written; nothing here can
 * change without a new `v` beside the old. Version 1 named a card (an account
 * the app held the key of) by its origin and generation, and none is written
 * any more.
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
 * one as garbage, and a restore would silently lose those apps; and URL
 * parsers disagree at the edges, so a note one engine wrote could be
 * unreadable in another. Nor does it need to: a restore that consumes a note
 * must anyway check that what it names derives the key on that grant, or the
 * card the note was sent to, and that check, not this one, is what makes a
 * note trusted.
 */
import type { EncryptionCodec } from '../persistence/codec'
import { MAX_CONNECT_ORIGIN_BYTES, canonicalConnectOrigin } from './origin'

export const FUND_NOTE_PLAINTEXT_BYTES = 320

/** The consensus limit on a transaction's note. */
export const MAX_ALGORAND_NOTE_BYTES = 1024

/** Version 1: a card, by its origin and generation. */
export interface CardNote {
  origin: string
  generation: number
}

/** Version 2: a site's grant. */
export interface GrantNote {
  origin: string
  /** Decimal. */
  grantId: string
}

/** Whose grant a note is about, which binds it: a grant's number is one app's. */
export interface GrantNoteOwner {
  escrowAppId: bigint
  owner: string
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
const NOTE_GRANT_ID_RE = /^[1-9][0-9]{0,19}$/
const NOTE_MAX_GRANT_ID = 0xffff_ffff_ffff_ffffn

function originInGrammar(origin: string): boolean {
  return origin.length <= NOTE_MAX_ORIGIN_BYTES && NOTE_ORIGIN_RE.test(origin)
}

function grantIdInGrammar(grantId: string): boolean {
  return NOTE_GRANT_ID_RE.test(grantId) && BigInt(grantId) <= NOTE_MAX_GRANT_ID
}

// No validation in the formatters: the writer and the readers each check
// first, and a reader's check must not depend on anything outside this file.
function formatCardNote(origin: string, generation: number): string {
  return `{"v":1,"g":${generation},"o":"${origin}"}`.padEnd(FUND_NOTE_PLAINTEXT_BYTES, ' ')
}

function formatGrantNote(origin: string, grantId: string): string {
  return `{"v":2,"g":"${grantId}","o":"${origin}"}`.padEnd(FUND_NOTE_PLAINTEXT_BYTES, ' ')
}

/**
 * The fixed-length plaintext for `note`. Throws for an origin an app may not
 * connect from today, and for anything outside the reader's grammar. With the
 * longest origin and the largest id the JSON is 308 bytes, under the 320.
 */
export function encodeGrantNote(note: GrantNote): string {
  const { origin, grantId } = note
  if (canonicalConnectOrigin(origin) !== origin) {
    throw new Error(`connect: fund note origin is not canonical: ${origin}`)
  }
  if (origin.length > MAX_CONNECT_ORIGIN_BYTES) {
    throw new Error(`connect: fund note origin is ${origin.length} bytes`)
  }
  if (!grantIdInGrammar(grantId)) {
    throw new Error(`connect: fund note grant id out of range: ${grantId}`)
  }
  if (!originInGrammar(origin)) {
    throw new Error(`connect: fund note origin is outside the note grammar: ${origin}`)
  }
  return formatGrantNote(origin, grantId)
}

/**
 * Whether a note can carry `origin`. Asked when a request is parsed, so an app
 * whose origin no note could hold is refused before Approve, not when the
 * group is sent. The encoder itself answers, so the two cannot disagree.
 */
export function fundNoteCarries(origin: string): boolean {
  try {
    encodeGrantNote({ origin, grantId: '1' })
    return true
  } catch {
    return false
  }
}

function parsePlaintext(plaintext: string): Record<string, unknown> | null {
  if (plaintext.length !== FUND_NOTE_PLAINTEXT_BYTES) return null
  try {
    const parsed: unknown = JSON.parse(plaintext.replace(/ +$/, ''))
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * The card `plaintext` names, or null. Strict about form, as decodeGrantNote
 * is: only the exact bytes the formatter writes for a value in the frozen
 * grammar are a note, so one note has one spelling and a reader never has to
 * choose between two readings of it. Not about policy: an origin no app may
 * connect from today still reads back (see the header for why).
 */
export function decodeCardNote(plaintext: string): CardNote | null {
  const parsed = parsePlaintext(plaintext)
  if (parsed === null) return null
  const { v, g, o } = parsed
  if (v !== 1 || typeof g !== 'number' || typeof o !== 'string') return null
  if (!Number.isInteger(g) || g < 0 || g > NOTE_MAX_GENERATION || !originInGrammar(o)) return null
  return formatCardNote(o, g) === plaintext ? { origin: o, generation: g } : null
}

/** The grant `plaintext` names, or null. */
export function decodeGrantNote(plaintext: string): GrantNote | null {
  const parsed = parsePlaintext(plaintext)
  if (parsed === null) return null
  const { v, g, o } = parsed
  if (v !== 2 || typeof g !== 'string' || typeof o !== 'string') return null
  if (!grantIdInGrammar(g) || !originInGrammar(o)) return null
  return formatGrantNote(o, g) === plaintext ? { origin: o, grantId: g } : null
}

// Binds a note to what it was sent for, so one copied onto another card's
// group, or another account's, does not open there. Built per call: a
// module-scope encode survives dead-code elimination (./seed).
function cardNoteAAD(cardAddress: string): Uint8Array {
  return new TextEncoder().encode(`connect:note:v1:${cardAddress}`)
}

function grantNoteAAD(whose: GrantNoteOwner): Uint8Array {
  return new TextEncoder().encode(`connect:note:v2:${whose.escrowAppId}:${whose.owner}`)
}

export async function sealGrantNote(
  note: GrantNote,
  whose: GrantNoteOwner,
  codec: EncryptionCodec,
): Promise<Uint8Array> {
  const sealed = await codec.encrypt(encodeGrantNote(note), grantNoteAAD(whose))
  if (sealed.length === 0 || sealed.length > MAX_ALGORAND_NOTE_BYTES) {
    throw new Error(`connect: sealed fund note is ${sealed.length} bytes`)
  }
  return sealed
}

/**
 * The version 1 note sealed in `note` for `cardAddress`, or null. Any note on
 * chain can be anyone's, so a failure to open is an answer, not an error.
 */
export async function openCardNote(
  note: Uint8Array,
  cardAddress: string,
  codec: EncryptionCodec,
): Promise<CardNote | null> {
  try {
    return decodeCardNote(await codec.decrypt(note, cardNoteAAD(cardAddress)))
  } catch {
    return null
  }
}

/** The version 2 note sealed in `note`, or null. */
export async function openGrantNote(
  note: Uint8Array,
  whose: GrantNoteOwner,
  codec: EncryptionCodec,
): Promise<GrantNote | null> {
  try {
    return decodeGrantNote(await codec.decrypt(note, grantNoteAAD(whose)))
  } catch {
    return null
  }
}
