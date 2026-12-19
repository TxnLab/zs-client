import algosdk from 'algosdk'
import { describe, expect, it, vi } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../auth/age-identity'
import { createAgeCodec } from '../persistence/age-codec'
import { auxiliaryStoreCodec, connectCodecs, type ConnectCodecClient } from './connect-codecs'
import { AccountChangedError } from './fund'

const ROOT = new Uint8Array(Array.from({ length: 32 }, (_, i) => (i * 7 + 0x11) & 0xff))
const MAIN_KEY = new Uint8Array(32).fill(1)
const OTHER_KEY = new Uint8Array(32).fill(2)
const MAIN = algosdk.encodeAddress(MAIN_KEY)
const AAD = new TextEncoder().encode('connect-codecs-test')

function client(statuses: (Uint8Array | null)[]) {
  const status = vi.fn(async () => ({ publicKey: statuses.shift() ?? null }))
  const derive = vi.fn(async (info: string) => deriveAgeIdentityFromRootKey(ROOT, info))
  return { status, derive } satisfies ConnectCodecClient
}

describe('connectCodecs', () => {
  it('derives the store and note keys, and checks the account around them', async () => {
    const c = client([MAIN_KEY, MAIN_KEY])
    const { store, note } = await connectCodecs(c, MAIN)
    expect(c.derive.mock.calls).toEqual([['dek.connect'], ['dek.connect.note']])
    expect(c.status).toHaveBeenCalledTimes(2)
    expect(c.status.mock.invocationCallOrder[0]).toBeLessThan(c.derive.mock.invocationCallOrder[0])
    expect(c.status.mock.invocationCallOrder[1]).toBeGreaterThan(
      c.derive.mock.invocationCallOrder[1],
    )
    expect(await store.decrypt(await store.encrypt('s', AAD), AAD)).toBe('s')
    expect(await note.decrypt(await note.encrypt('n', AAD), AAD)).toBe('n')
  })

  it('seals both under the aad:zs stanza', async () => {
    const { store, note } = await connectCodecs(client([MAIN_KEY, MAIN_KEY]), MAIN)
    for (const codec of [store, note]) {
      const header = new TextDecoder().decode((await codec.encrypt('x', AAD)).subarray(0, 300))
      expect(header).toContain('\n-> aad:zs\n')
    }
  })

  it('gives codecs that cannot open each other’s output', async () => {
    const { store, note } = await connectCodecs(client([MAIN_KEY, MAIN_KEY]), MAIN)
    await expect(note.decrypt(await store.encrypt('s', AAD), AAD)).rejects.toThrow()
    await expect(store.decrypt(await note.encrypt('n', AAD), AAD)).rejects.toThrow()
  })

  // Each codec is the one for its own info string: the derive for `dek.connect`
  // opens what `.store` seals, the derive for `dek.connect.note` what `.note`
  // seals, and neither opens the other's. Built straight from the real derive.
  it('seals store under dek.connect and note under dek.connect.note, and not the other way', async () => {
    const { store, note } = await connectCodecs(client([MAIN_KEY, MAIN_KEY]), MAIN)
    const direct = async (info: string) =>
      createAgeCodec(deriveAgeIdentityFromRootKey(ROOT, info), { aadTag: 'aad:zs' })
    const storeDirect = await direct('dek.connect')
    const noteDirect = await direct('dek.connect.note')

    const sealedStore = await store.encrypt('s', AAD)
    expect(await storeDirect.decrypt(sealedStore, AAD)).toBe('s')
    await expect(noteDirect.decrypt(sealedStore, AAD)).rejects.toThrow()

    const sealedNote = await note.encrypt('n', AAD)
    expect(await noteDirect.decrypt(sealedNote, AAD)).toBe('n')
    await expect(storeDirect.decrypt(sealedNote, AAD)).rejects.toThrow()
  })

  it('derives nothing when another account is loaded', async () => {
    const c = client([OTHER_KEY, MAIN_KEY])
    await expect(connectCodecs(c, MAIN)).rejects.toBeInstanceOf(AccountChangedError)
    expect(c.derive).not.toHaveBeenCalled()
  })

  it('derives nothing when no account is loaded', async () => {
    const c = client([null, MAIN_KEY])
    await expect(connectCodecs(c, MAIN)).rejects.toBeInstanceOf(AccountChangedError)
    expect(c.derive).not.toHaveBeenCalled()
  })

  // The keys already derived may be the other account's.
  it('throws when the account changed during the derives', async () => {
    const c = client([MAIN_KEY, OTHER_KEY])
    await expect(connectCodecs(c, MAIN)).rejects.toBeInstanceOf(AccountChangedError)
    expect(c.derive).toHaveBeenCalledTimes(2)
  })

  it('throws when the account was unloaded during the derives', async () => {
    const c = client([MAIN_KEY, null])
    await expect(connectCodecs(c, MAIN)).rejects.toBeInstanceOf(AccountChangedError)
  })
})

// An account move reads the list of the account it is leaving, whose key the
// worker holds in its auxiliary slot (./move-gate).
describe('auxiliaryStoreCodec', () => {
  function auxClient(statuses: (Uint8Array | null)[]) {
    const status = vi.fn(async () => ({ auxiliaryPublicKey: statuses.shift() ?? null }))
    const derive = vi.fn(async (info: string, _slot: 'auxiliary') =>
      deriveAgeIdentityFromRootKey(ROOT, info),
    )
    return { status, derive }
  }

  it('derives dek.connect from the aux slot, checked around the derive', async () => {
    const c = auxClient([MAIN_KEY, MAIN_KEY])
    await auxiliaryStoreCodec(c, MAIN)
    expect(c.derive.mock.calls).toEqual([['dek.connect', 'auxiliary']])
    expect(c.status.mock.invocationCallOrder[0]).toBeLessThan(c.derive.mock.invocationCallOrder[0])
    expect(c.status.mock.invocationCallOrder[1]).toBeGreaterThan(
      c.derive.mock.invocationCallOrder[0],
    )
  })

  // The same account's list, whichever slot holds its key.
  it('opens what the primary store codec seals for the same account, under aad:zs', async () => {
    const { store } = await connectCodecs(client([MAIN_KEY, MAIN_KEY]), MAIN)
    const aux = await auxiliaryStoreCodec(auxClient([MAIN_KEY, MAIN_KEY]), MAIN)
    expect(await aux.decrypt(await store.encrypt('row', AAD), AAD)).toBe('row')
    const header = new TextDecoder().decode((await aux.encrypt('x', AAD)).subarray(0, 300))
    expect(header).toContain('\n-> aad:zs\n')
  })

  it('derives nothing when the aux slot holds another account, or none', async () => {
    for (const first of [OTHER_KEY, null]) {
      const c = auxClient([first, MAIN_KEY])
      await expect(auxiliaryStoreCodec(c, MAIN)).rejects.toBeInstanceOf(AccountChangedError)
      expect(c.derive).not.toHaveBeenCalled()
    }
  })

  it('throws when the aux slot changed during the derive', async () => {
    for (const second of [OTHER_KEY, null]) {
      const c = auxClient([MAIN_KEY, second])
      await expect(auxiliaryStoreCodec(c, MAIN)).rejects.toBeInstanceOf(AccountChangedError)
    }
  })
})
