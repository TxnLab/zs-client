import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../auth/age-identity'
import { createAgeCodec } from '../persistence/age-codec'
import {
  cleanGrantName,
  forgetGrantName,
  grantNameId,
  isGrantName,
  listGrantNames,
  MAX_GRANT_NAME,
  mergeGrantNames,
  mergeIntoGrantNames,
  saveGrantName,
  type GrantName,
  type GrantRef,
} from './agent-names'
import {
  ConnectStoreError,
  listConnected,
  run,
  saveConnectGrant,
  SEALED_PLAINTEXT_LENGTH,
  withDb,
} from './app-store'

let credSeq = 0
const freshCredentialId = () => `cred-agent-names-${++credSeq}`

// The real AGE codec: the test double ignores AAD, which is what binds a row
// to its grant.
const codecFor = (seed: number) =>
  createAgeCodec(deriveAgeIdentityFromRootKey(new Uint8Array(32).fill(seed), 'dek.connect'))

const REF: GrantRef = { network: 'testnet', escrowAppId: '1001', grantId: '7' }
const ID = 'testnet:n:1001:7'
const row = (over: Partial<GrantName> = {}): GrantName => ({
  ...REF,
  name: 'Nightly CI',
  nextKey: 1,
  updatedAt: 1_000,
  ...over,
})

interface Raw {
  id: string
  v: number
  sealed: Uint8Array
}
const rawRow = (cred: string, id = ID) =>
  withDb(cred, (db) => run<Raw>(db, 'readonly', (s) => s.get(id)))
const putRaw = (cred: string, raw: Raw) =>
  withDb(cred, (db) => run(db, 'readwrite', (s) => s.put(raw)))

afterEach(() => {
  vi.restoreAllMocks()
})

describe('cleanGrantName', () => {
  it.each([
    ['  Nightly CI ', 'Nightly CI'],
    ['two\nlines\tof  it', 'two lines of it'],
    ['nul\u0000 and\u0007bell', 'nul and bell'],
    ['   ', ''],
  ])('%j becomes %j', (typed, name) => {
    expect(cleanGrantName(typed)).toBe(name)
  })

  it('cuts at the length limit, and never through a character', () => {
    expect(cleanGrantName('é'.repeat(MAX_GRANT_NAME + 5))).toBe('é'.repeat(MAX_GRANT_NAME))
    expect(cleanGrantName('🚀'.repeat(MAX_GRANT_NAME + 5))).toBe('🚀'.repeat(MAX_GRANT_NAME))
  })
})

describe('the store of grant names', () => {
  it('keeps a name, and reads it back', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    const saved = await saveGrantName(cred, REF, { name: ' Nightly CI ', nextKey: 1 }, codec, 1_000)
    expect(saved).toEqual(row())
    expect(await listGrantNames(cred, codec)).toEqual([row()])
  })

  it('keeps the name out of the clear, and its length', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { name: 'Nightly CI' }, codec)
    const short = await rawRow(cred)
    expect(Object.keys(short).sort()).toEqual(['id', 'sealed', 'v'])
    expect(new TextDecoder('latin1').decode(short.sealed)).not.toContain('Nightly')
    const encrypt = vi.spyOn(codec, 'encrypt')
    await saveGrantName(cred, REF, { name: 'x' }, codec)
    expect(String(encrypt.mock.calls[0][0])).toHaveLength(SEALED_PLAINTEXT_LENGTH)
    // In bytes: a rocket is two of a string's units and four of UTF-8's.
    await saveGrantName(cred, REF, { name: '🚀'.repeat(MAX_GRANT_NAME) }, codec)
    expect((await rawRow(cred)).sealed).toHaveLength(short.sealed.length)
  })

  // JSON writes each half of a lone surrogate as six characters, the longest
  // any character gets.
  it('has room for the longest name there is', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    const longest: GrantRef = {
      network: 'localnet',
      escrowAppId: '18446744073709551615',
      grantId: '18446744073709551615',
    }
    const name = '\ud800'.repeat(MAX_GRANT_NAME)
    const saved = await saveGrantName(cred, longest, { name, nextKey: 256 }, codec)
    expect(saved.name).toHaveLength(MAX_GRANT_NAME)
  })

  it('is another row than the same grant’s as a site’s, and neither reads the other', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    const site = {
      network: 'testnet',
      escrowAppId: 1001n,
      grantId: '7',
      origin: 'https://a.example',
    } as const
    await saveConnectGrant(cred, site, codec, 1)
    await saveGrantName(cred, REF, { name: 'Nightly CI', nextKey: 1 }, codec, 1_000)
    expect(await listGrantNames(cred, codec)).toEqual([row()])
    expect((await listConnected(cred, codec)).grants).toMatchObject([
      { origin: 'https://a.example' },
    ])
  })

  it('changes what it is given and keeps the rest', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { name: 'Nightly CI', nextKey: 3 }, codec, 1_000)
    expect(await saveGrantName(cred, REF, { name: 'Deploys' }, codec, 2_000)).toEqual(
      row({ name: 'Deploys', nextKey: 3, updatedAt: 2_000 }),
    )
    expect(await saveGrantName(cred, REF, { nextKey: 4 }, codec, 3_000)).toEqual(
      row({ name: 'Deploys', nextKey: 4, updatedAt: 2_000 }),
    )
  })

  // This device may not have the name yet, or have an old one. Dated now, what
  // it has would replace the name on every other device.
  it('dates the name, and not a key number it is given', async () => {
    const [cred, other] = [freshCredentialId(), freshCredentialId()]
    const codec = await codecFor(1)
    await saveGrantName(other, REF, { name: 'Nightly CI', nextKey: 1 }, codec, 1_000)
    const numbered = await saveGrantName(cred, REF, { nextKey: 2 }, codec, 5_000)
    expect(numbered).toEqual(row({ name: '', nextKey: 2, updatedAt: 0 }))
    await mergeIntoGrantNames(other, [numbered], codec)
    expect(await listGrantNames(other, codec)).toEqual([row({ nextKey: 2 })])
  })

  // A number used twice would make a revoked secret work again.
  it('never lowers the next key number', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { nextKey: 5 }, codec)
    expect((await saveGrantName(cred, REF, { nextKey: 2 }, codec)).nextKey).toBe(5)
  })

  // Another device's later copy may be merged in, and this device's clock may
  // be behind it: a rename must still win everywhere.
  it('dates a change after what it replaces, whatever the clock says', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { name: 'Ahead' }, codec, 9_000)
    expect((await saveGrantName(cred, REF, { name: 'Later' }, codec, 1_000)).updatedAt).toBe(9_001)
  })

  it('keeps both of two changes at once', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { name: 'Old' }, codec, 1)
    await Promise.all([
      saveGrantName(cred, REF, { name: 'New' }, codec, 2),
      saveGrantName(cred, REF, { nextKey: 6 }, codec, 2),
    ])
    expect(await listGrantNames(cred, codec)).toMatchObject([{ name: 'New', nextKey: 6 }])
  })

  it('forgets the pending row it is asked to, and no other', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { name: 'One', pending: true }, codec)
    await saveGrantName(cred, { ...REF, grantId: '8' }, { name: 'Two', pending: true }, codec)
    await forgetGrantName(cred, REF, codec)
    expect((await listGrantNames(cred, codec)).map((n) => n.name)).toEqual(['Two'])
  })

  it('has a row pending until any later save, which keeps what it holds', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { name: 'One', nextKey: 1, pending: true }, codec, 5)
    const pending = row({ name: 'One', updatedAt: 5, pending: true })
    expect(await listGrantNames(cred, codec)).toEqual([pending])
    await saveGrantName(cred, REF, {}, codec, 9)
    expect(await listGrantNames(cred, codec)).toEqual([row({ name: 'One', updatedAt: 5 })])
  })

  // Tried again under the same number, with another name typed.
  it('replaces one pending row with another', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { name: 'One', pending: true }, codec)
    await saveGrantName(cred, REF, { name: 'Two', pending: true }, codec)
    expect(await listGrantNames(cred, codec)).toMatchObject([{ name: 'Two', pending: true }])
  })

  // Another tab's list finds the grant while this one is giving up on it.
  it('forgets no row that stops being pending meanwhile', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { name: 'One', pending: true }, codec)
    const slow = {
      ...codec,
      decrypt: async (...args: Parameters<typeof codec.decrypt>) => {
        const text = await codec.decrypt(...args)
        await saveGrantName(cred, REF, {}, codec)
        return text
      },
    }
    await forgetGrantName(cred, REF, slow)
    const left = await listGrantNames(cred, codec)
    expect(left.map((n) => [n.name, n.pending])).toEqual([['One', undefined]])
  })

  it('forgets no row it can’t open', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { name: 'One', pending: true }, codec)
    await putRaw(cred, { ...(await rawRow(cred)), v: 9 })
    await forgetGrantName(cred, REF, codec)
    expect((await rawRow(cred)).v).toBe(9)
  })

  // A number read from a node that is behind can be that of a grant there is.
  it('neither replaces nor forgets a made grant’s row for one that is pending', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { name: 'Made', nextKey: 3 }, codec, 5)
    await saveGrantName(cred, REF, { name: 'Next', nextKey: 1, pending: true }, codec, 9)
    await forgetGrantName(cred, REF, codec)
    expect(await listGrantNames(cred, codec)).toEqual([
      row({ name: 'Made', nextKey: 3, updatedAt: 5 }),
    ])
  })

  it('doesn’t replace a row of a later version', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { name: 'One' }, codec)
    const later = { ...(await rawRow(cred)), v: 9 }
    await putRaw(cred, later)
    expect(await listGrantNames(cred, codec)).toEqual([])
    await expect(saveGrantName(cred, REF, { name: 'Two' }, codec)).rejects.toThrow(
      ConnectStoreError,
    )
    expect((await rawRow(cred)).v).toBe(9)
  })

  it('skips a row it can’t open, and writes over it', async () => {
    const cred = freshCredentialId()
    await saveGrantName(cred, REF, { name: 'Another key’s' }, await codecFor(2))
    const codec = await codecFor(1)
    expect(await listGrantNames(cred, codec)).toEqual([])
    await saveGrantName(cred, REF, { name: 'Mine' }, codec)
    expect(await listGrantNames(cred, codec)).toMatchObject([{ name: 'Mine' }])
  })

  it('reads no row moved to another grant’s', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { name: 'One' }, codec)
    await putRaw(cred, { ...(await rawRow(cred)), id: 'testnet:n:1001:8' })
    expect((await listGrantNames(cred, codec)).map((n) => n.grantId)).toEqual(['7'])
  })
})

describe('merging another device’s names', () => {
  it('keeps the later name and the higher key number, from whichever has them', () => {
    const mine = row({ name: 'Mine', updatedAt: 2, nextKey: 1 })
    const theirs = row({ name: 'Theirs', updatedAt: 1, nextKey: 4 })
    const merged = row({ name: 'Mine', updatedAt: 2, nextKey: 4 })
    expect(mergeGrantNames(mine, theirs)).toEqual(merged)
    expect(mergeGrantNames(theirs, mine)).toEqual(merged)
  })

  // Two devices that each merge the other's must end on the same name.
  it('picks the same name on both sides of a tie', () => {
    const a = row({ name: 'A' })
    const b = row({ name: 'B' })
    expect(mergeGrantNames(a, b)).toEqual(mergeGrantNames(b, a))
  })

  it('stores what is new here, and says how many rows changed', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { name: 'Mine', nextKey: 1 }, codec, 5)
    const incoming = [
      row({ name: 'Older', updatedAt: 4, nextKey: 1 }),
      row({ grantId: '8', name: 'Theirs', updatedAt: 3 }),
    ]
    expect(await mergeIntoGrantNames(cred, incoming, codec)).toBe(1)
    expect(await listGrantNames(cred, codec)).toEqual([
      row({ name: 'Mine', updatedAt: 5 }),
      row({ grantId: '8', name: 'Theirs', updatedAt: 3 }),
    ])
    expect(await mergeIntoGrantNames(cred, incoming, codec)).toBe(0)
  })

  it('takes a higher key number even from an older row', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { name: 'Mine', nextKey: 1 }, codec, 5)
    expect(await mergeIntoGrantNames(cred, [row({ updatedAt: 1, nextKey: 3 })], codec)).toBe(1)
    expect(await listGrantNames(cred, codec)).toEqual([
      row({ name: 'Mine', nextKey: 3, updatedAt: 5 }),
    ])
  })

  it('stores the name both sides of a tie pick', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { name: 'A', nextKey: 1 }, codec, 1)
    expect(await mergeIntoGrantNames(cred, [row({ name: 'B', updatedAt: 1 })], codec)).toBe(1)
    expect(await listGrantNames(cred, codec)).toEqual([row({ name: 'B', updatedAt: 1 })])
  })

  // Renamed and back again on another device: only the date says it is later.
  it('takes the later date of a name it has', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { name: 'A', nextKey: 1 }, codec, 1)
    expect(await mergeIntoGrantNames(cred, [row({ name: 'A', updatedAt: 3 })], codec)).toBe(1)
    expect(await mergeIntoGrantNames(cred, [row({ name: 'B', updatedAt: 2 })], codec)).toBe(0)
    expect(await listGrantNames(cred, codec)).toEqual([row({ name: 'A', updatedAt: 3 })])
  })

  // The other device's grant got the number. This one's was never made.
  it('gives a pending row up for one that isn’t, whatever their dates', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    const theirs = row({ name: 'Theirs', updatedAt: 3 })
    const mine = row({ name: 'Mine', updatedAt: 9, nextKey: 4, pending: true })
    // All but the number, which another device's copy may have raised here.
    const merged = { ...theirs, nextKey: 4 }
    expect(mergeGrantNames(mine, theirs)).toEqual(merged)
    expect(mergeGrantNames(theirs, mine)).toEqual(merged)
    await saveGrantName(cred, REF, { name: 'Theirs', nextKey: 1, pending: true }, codec, 3)
    expect(await mergeIntoGrantNames(cred, [theirs], codec)).toBe(1)
    expect(await listGrantNames(cred, codec)).toEqual([theirs])
  })

  it('keeps a pending row’s name, and its mark, beside one that has none', () => {
    const mine = row({ name: 'Mine', updatedAt: 9, nextKey: 1, pending: true })
    const nameless = row({ name: '', updatedAt: 0, nextKey: 3 })
    const merged = { ...mine, nextKey: 3 }
    expect(mergeGrantNames(mine, nameless)).toEqual(merged)
    expect(mergeGrantNames(nameless, mine)).toEqual(merged)
  })

  it('passes over a row a later version has here, and merges the rest', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveGrantName(cred, REF, { name: 'One' }, codec)
    await putRaw(cred, { ...(await rawRow(cred)), v: 9 })
    const rest = row({ grantId: '8', name: 'Two' })
    expect(await mergeIntoGrantNames(cred, [row(), rest], codec)).toBe(1)
    expect((await rawRow(cred)).v).toBe(9)
    expect(await listGrantNames(cred, codec)).toEqual([rest])
  })

  it('still fails when the rows can’t be written', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    const broken = { ...codec, encrypt: async () => Promise.reject(new Error('no key')) }
    await expect(mergeIntoGrantNames(cred, [row()], broken)).rejects.toThrow('no key')
  })
})

describe('isGrantName', () => {
  it.each<[string, unknown]>([
    ['nothing', null],
    ['another network', row({ network: 'devnet' as never })],
    ['a grant that is no number', row({ grantId: '7:8' })],
    ['an escrow that is no number', row({ escrowAppId: '' })],
    ['a name this app would not store', row({ name: 'two\nlines' })],
    ['a name that is too long', row({ name: 'x'.repeat(MAX_GRANT_NAME + 1) })],
    ['a key number below zero', row({ nextKey: -1 })],
    ['a key number that is no number', row({ nextKey: '1' as never })],
    ['a part of a key number', row({ nextKey: 1.5 })],
    ['a key number past any', row({ nextKey: Number.POSITIVE_INFINITY })],
    ['a date that is no number', row({ updatedAt: Number.NaN })],
    ['a mark that is none', row({ pending: 'yes' as never })],
    // A merge reads it as another state than a row without the mark.
    ['a mark that says no', row({ pending: false as never })],
  ])('refuses %s', (_what, value) => {
    expect(isGrantName(value)).toBe(false)
  })

  it('takes one the store writes', () => {
    expect(isGrantName(row())).toBe(true)
    expect(isGrantName(row({ name: '' }))).toBe(true)
    expect(grantNameId(row())).toBe(ID)
  })
})
