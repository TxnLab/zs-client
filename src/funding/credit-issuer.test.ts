// @vitest-environment node
import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto'

import { blindCredit, verifyCredit, verifyDayKey } from '@txnlab/zs-proto/freecredit'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import {
  blindSign,
  DayKeys,
  newDaySigner,
  openDaySigner,
  parseIssuerMaster,
  sealDaySigner,
  signable,
  type DaySigner,
  type IssuerMaster,
} from './credit-issuer'
import { InMemoryCreditStore } from './credit-store'

function testMasterPem(): string {
  return generateKeyPairSync('ed25519')
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString()
}

const EPOCH = 20_000
const NODE = { op: 7, node: 3 }

let master: IssuerMaster
let deployment: Uint8Array
let signer: DaySigner

beforeAll(async () => {
  master = parseIssuerMaster(testMasterPem())
  deployment = new Uint8Array(randomBytes(32))
  signer = await newDaySigner(master, deployment, EPOCH)
})

function bigToBytes(x: bigint, size: number): Uint8Array {
  return new Uint8Array(Buffer.from(x.toString(16).padStart(size * 2, '0'), 'hex'))
}

describe('parseIssuerMaster', () => {
  it('reads an Ed25519 PKCS#8 key and its public half', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const m = parseIssuerMaster(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
    const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url')
    expect(Buffer.from(m.publicKey).equals(raw)).toBe(true)
  })

  it('refuses a key that is not Ed25519', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    expect(() =>
      parseIssuerMaster(rsa.export({ type: 'pkcs8', format: 'pem' }).toString()),
    ).toThrow(/not an Ed25519/)
    expect(() => parseIssuerMaster('not a pem')).toThrow(/free credit issuer key/)
  })

  it('derives a different seal key for each master', () => {
    expect(parseIssuerMaster(testMasterPem()).sealKey.equals(master.sealKey)).toBe(false)
  })
})

describe('the day signer', () => {
  it('issues credits a node accepts, through the payer half of the protocol', async () => {
    const key = await verifyDayKey([master.publicKey], deployment, signer.cert)
    const { blinded, pending } = await blindCredit(key, deployment, NODE)
    const credit = await pending.finalize(blindSign(signer, blinded))
    await expect(
      verifyCredit([master.publicKey], deployment, NODE, [EPOCH], credit),
    ).resolves.toBeUndefined()
    await expect(
      verifyCredit([master.publicKey], deployment, { op: 7, node: 4 }, [EPOCH], credit),
    ).rejects.toThrow(/bad_signature/)
  })

  it('certifies its key for its deployment and epoch only', async () => {
    await expect(verifyDayKey([master.publicKey], new Uint8Array(32), signer.cert)).rejects.toThrow(
      /bad_day_key/,
    )
    await expect(
      verifyDayKey([master.publicKey], deployment, { ...signer.cert, epoch: EPOCH + 1 }),
    ).rejects.toThrow(/bad_day_key/)
  })

  it('signs only a message of the modulus length that is below the modulus', () => {
    const below = bigToBytes(signer.modulus - 1n, signer.size)
    expect(signable(signer, below)).toBe(true)
    expect(signable(signer, bigToBytes(signer.modulus, signer.size))).toBe(false)
    expect(signable(signer, below.subarray(1))).toBe(false)
    expect(signable(signer, new Uint8Array(signer.size + 1))).toBe(false)
    expect(() => blindSign(signer, bigToBytes(signer.modulus, signer.size))).toThrow(
      /not one this day key can sign/,
    )
  })

  it('refuses to send a signature that does not open back to the message', () => {
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey
    const faulty: DaySigner = { ...signer, pk: other }
    expect(() => blindSign(faulty, bigToBytes(12345n, signer.size))).toThrow(
      /signature check failed/,
    )
  })
})

describe('sealing a day signer', () => {
  it('opens to the same key in the same slot', async () => {
    const sealed = sealDaySigner(master, deployment, signer)
    const opened = await openDaySigner(master, deployment, EPOCH, sealed)
    expect(opened.cert).toEqual(signer.cert)
    const spki = createPublicKey(opened.sk).export({ type: 'spki', format: 'der' })
    expect(spki.toString('base64')).toBe(signer.cert.day_key)
    expect(sealed).not.toContain(
      signer.sk.export({ type: 'pkcs8', format: 'der' }).toString('base64').slice(40, 80),
    )
  })

  it('refuses another slot, another master, or a tampered blob', async () => {
    const sealed = sealDaySigner(master, deployment, signer)
    await expect(openDaySigner(master, deployment, EPOCH + 1, sealed)).rejects.toThrow()
    await expect(
      openDaySigner(master, new Uint8Array(randomBytes(32)), EPOCH, sealed),
    ).rejects.toThrow()
    await expect(
      openDaySigner(parseIssuerMaster(testMasterPem()), deployment, EPOCH, sealed),
    ).rejects.toThrow()
    const v = JSON.parse(sealed) as { ct: string }
    const ct = Buffer.from(v.ct, 'base64')
    ct[10]! ^= 1
    await expect(
      openDaySigner(master, deployment, EPOCH, JSON.stringify({ ...v, ct: ct.toString('base64') })),
    ).rejects.toThrow()
  })

  it('refuses a private key that is not the certified one', async () => {
    const other = await newDaySigner(master, deployment, EPOCH)
    const swapped = JSON.stringify({
      ...JSON.parse(sealDaySigner(master, deployment, signer)),
      cert: other.cert,
    })
    await expect(openDaySigner(master, deployment, EPOCH, swapped)).rejects.toThrow(
      /not the certified one/,
    )
  })

  it('refuses a key its master did not certify', async () => {
    const forged: DaySigner = {
      ...signer,
      cert: { ...signer.cert, day_key_sig: Buffer.alloc(64).toString('base64') },
    }
    await expect(
      openDaySigner(master, deployment, EPOCH, sealDaySigner(master, deployment, forged)),
    ).rejects.toThrow(/bad_day_key/)
  })
})

describe('DayKeys', () => {
  it('gives every instance the one key whichever made it first', async () => {
    const store = new InMemoryCreditStore()
    const second = await newDaySigner(master, deployment, EPOCH)
    // Hold both makes until both instances have found the slot empty.
    let release!: () => void
    const both = new Promise<void>((r) => (release = r))
    let asked = 0
    const make = (s: DaySigner) => async () => {
      if (++asked === 2) release()
      await both
      return s
    }
    const a = new DayKeys(store, master, make(signer))
    const b = new DayKeys(store, master, make(second))
    const [ka, kb] = await Promise.all([a.get(deployment, EPOCH), b.get(deployment, EPOCH)])
    expect(asked).toBe(2)
    expect(ka.cert).toEqual(kb.cert)
    expect(store.dayKeys.size).toBe(1)
  })

  it('reads a stored key after a cold start and caches it', async () => {
    const store = new InMemoryCreditStore()
    await new DayKeys(store, master, async () => signer).get(deployment, EPOCH)
    const make = vi.fn(async () => signer)
    const cold = new DayKeys(store, master, make)
    const get = vi.spyOn(store, 'getDayKey')
    expect((await cold.get(deployment, EPOCH)).cert).toEqual(signer.cert)
    expect((await cold.get(deployment, EPOCH)).cert).toEqual(signer.cert)
    expect(make).not.toHaveBeenCalled()
    expect(get).toHaveBeenCalledTimes(1)
  })

  it('makes a key per deployment and epoch', async () => {
    const store = new InMemoryCreditStore()
    const keys = new DayKeys(store, master)
    const other = new Uint8Array(randomBytes(32))
    const [x, y, z] = await Promise.all([
      keys.get(deployment, EPOCH),
      keys.get(deployment, EPOCH + 1),
      keys.get(other, EPOCH),
    ])
    expect(new Set([x.cert.day_key, y.cert.day_key, z.cert.day_key]).size).toBe(3)
    expect(y.cert.epoch).toBe(EPOCH + 1)
    expect(store.dayKeys.size).toBe(3)
  })

  it('makes a new master its own day key rather than failing on the old one', async () => {
    const store = new InMemoryCreditStore()
    await new DayKeys(store, master, async () => signer).get(deployment, EPOCH)
    const rotated = parseIssuerMaster(testMasterPem())
    const next = await new DayKeys(store, rotated).get(deployment, EPOCH)
    expect(next.cert.issuer).toBe(Buffer.from(rotated.publicKey).toString('base64'))
    await expect(verifyDayKey([rotated.publicKey], deployment, next.cert)).resolves.toBeDefined()
    expect(store.dayKeys.size).toBe(2)
  })

  it('keeps the day before in its cache and forgets the days before that', async () => {
    const store = new InMemoryCreditStore()
    const keys = new DayKeys(store, master)
    const reads = vi.spyOn(store, 'getDayKey')
    const readsOf = (e: number) =>
      reads.mock.calls.filter(([slot]) => slot.endsWith(`:${e}`)).length
    await keys.get(deployment, EPOCH)
    await keys.get(deployment, EPOCH + 1)
    await keys.get(deployment, EPOCH)
    expect(readsOf(EPOCH)).toBe(1)
    await keys.get(deployment, EPOCH + 2)
    await keys.get(deployment, EPOCH)
    expect(readsOf(EPOCH)).toBe(2)
  })

  it('tries again after a failed load', async () => {
    const store = new InMemoryCreditStore()
    const make = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(signer)
    const keys = new DayKeys(store, master, make)
    await expect(keys.get(deployment, EPOCH)).rejects.toThrow('boom')
    expect((await keys.get(deployment, EPOCH)).cert).toEqual(signer.cert)
  })
})
