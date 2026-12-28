// @vitest-environment node
import { ed25519 } from '@noble/curves/ed25519.js'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'

import { analyseNote, conclusion, type NoteTx } from '../../scripts/connect-note-inspect'
import { deriveAgeIdentityFromRootKey } from '../auth/age-identity'
import { createAgeCodec } from '../persistence/age-codec'
import { FUND_NOTE_PLAINTEXT_BYTES, sealGrantNote } from './fund-note'
import { deriveGrantKeySeed } from './grant-key'
import { deriveConnectSeed } from './seed'

const ROOT = new Uint8Array(32).map((_, i) => (i * 7 + 0x11) & 0xff)
const OWNER = algosdk.encodeAddress(new Uint8Array(32).fill(1))
const OTHER = algosdk.encodeAddress(new Uint8Array(32).fill(2))
const ORIGIN = 'https://app.example.com'
const DEPLOYMENT = { network: 'mainnet', escrowAppId: 3628061142n } as const
const addressOf = (seed: Uint8Array) => algosdk.encodeAddress(ed25519.getPublicKey(seed))

const codec = (root = ROOT) =>
  createAgeCodec(deriveAgeIdentityFromRootKey(root, 'dek.connect.note'), { aadTag: 'aad:zs' })

/** A version 1 note, which only an earlier build wrote. */
const cardNote = async (card: string, origin = ORIGIN) =>
  (await codec()).encrypt(
    `{"v":1,"g":0,"o":"${origin}"}`.padEnd(FUND_NOTE_PLAINTEXT_BYTES, ' '),
    new TextEncoder().encode(`connect:note:v1:${card}`),
  )
const grantNote = async (owner = OWNER) =>
  sealGrantNote(
    { origin: ORIGIN, grantId: '12' },
    { escrowAppId: DEPLOYMENT.escrowAppId, owner },
    await codec(),
  )
const analyse = (tx: Partial<NoteTx> & Pick<NoteTx, 'noteBytes'>, root = ROOT) =>
  analyseNote(root, OWNER, { sender: OWNER, receiver: null, ...tx }, DEPLOYMENT)

describe('connect-note-inspect', () => {
  const agent = addressOf(deriveGrantKeySeed(ROOT, { ...DEPLOYMENT, origin: ORIGIN }, '12'))

  // The escrow, for the payment that opens a new grant's group; none for an
  // app call that only changes operators.
  it.each([
    ['a payment to the escrow', algosdk.getApplicationAddress(DEPLOYMENT.escrowAppId).toString()],
    ['an app call', null],
  ])('names the site and grant of a note on %s, and the site’s key on it', async (_n, receiver) => {
    const found = await analyse({ receiver, noteBytes: await grantNote() })
    expect(found).toEqual({
      senderIsOwnAccount: true,
      opened: { origin: ORIGIN, grantId: '12' },
      derived: agent,
      matchesReceiver: null,
    })
    expect(conclusion(found)).toBe(
      `restore check: the note names ${ORIGIN} for grant 12, whose key for it is ${agent}`,
    )
  })

  const card = addressOf(deriveConnectSeed(ROOT, ORIGIN, 0))

  it('checks that an earlier version’s note derives the card it was sent to', async () => {
    const right = await analyse({ receiver: card, noteBytes: await cardNote(card) })
    expect(right).toMatchObject({
      opened: { origin: ORIGIN, generation: 0 },
      matchesReceiver: true,
    })
    expect(conclusion(right)).toContain('that derives the card it was sent to')
    const wrong = await analyse({ receiver: OTHER, noteBytes: await cardNote(OTHER) })
    expect(wrong).toMatchObject({ derived: card, matchesReceiver: false })
    expect(conclusion(wrong)).toContain(`but that derives ${card}, not the receiver`)
  })

  // The reader takes any origin in its grammar; no key is derived for one the
  // policy no longer allows.
  it('names an origin no key can be derived for', async () => {
    const found = await analyse({
      receiver: card,
      noteBytes: await cardNote(card, 'http://plain.example.com'),
    })
    expect(found).toMatchObject({ derived: null, matchesReceiver: false })
    expect(conclusion(found)).toContain('that origin is not one a card can be derived for')
  })

  it.each([
    ['another account’s phrase', {}, new Uint8Array(32).fill(9)],
    ['a note copied onto another account’s transaction', { sender: OTHER }, ROOT],
  ])('opens nothing for %s', async (_name, over, root) => {
    const found = await analyse({ noteBytes: await grantNote(), ...over }, root)
    expect(found.opened).toBeNull()
    expect(conclusion(found)).toBe('restore check: this note does not open for this account')
  })
})
