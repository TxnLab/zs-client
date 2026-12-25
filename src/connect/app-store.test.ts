import { base64 } from '@scure/base'
import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../auth/age-identity.ts'
import { MAX_CONNECT_ORIGIN_BYTES } from './origin.ts'
import { createAgeCodec } from '../persistence/age-codec.ts'
import type { EncryptionCodec } from '../persistence/codec.ts'
import { putRow, saveCardRow, sealCardRow } from '../test/card-rows.ts'
import {
  CONNECT_APP_RECORD_VERSION,
  CONNECT_GRANT_RECORD_VERSION,
  ConnectStoreError,
  OPEN_TIMEOUT_MS,
  SEALED_PLAINTEXT_LENGTH,
  connectAppAad,
  connectAppId,
  connectGrantId,
  listConnected,
  saveConnectGrant,
  sealConnectGrant,
  unsealConnectApp,
  unsealConnectGrant,
  type ConnectGrant,
  type ConnectGrantEntry,
} from './app-store.ts'

let credSeq = 0
const freshCredentialId = () => `cred-connect-apps-${++credSeq}`

// The real AGE codec: the test double ignores AAD, and slot binding is what
// these tests exist to prove.
async function codecFor(seed: number): Promise<EncryptionCodec> {
  return createAgeCodec(deriveAgeIdentityFromRootKey(new Uint8Array(32).fill(seed), 'dek.connect'))
}

const CARD = 'CARDADDRESSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const ID = 'testnet:g:1001:7'
const OTHER_ID = 'testnet:g:1001:8'

function entry(over: Partial<ConnectGrantEntry> = {}): ConnectGrantEntry {
  return {
    network: 'testnet',
    origin: 'https://app.example',
    escrowAppId: 1001n,
    grantId: '7',
    ...over,
  }
}

function grantRow(over: Partial<ConnectGrant> = {}): ConnectGrant {
  return {
    network: 'testnet',
    origin: 'https://app.example',
    escrowAppId: '1001',
    grantId: '7',
    id: ID,
    addedAt: 1,
    seenAt: 1,
    ...over,
  }
}

const listGrants = async (credentialId: string, codec: EncryptionCodec) =>
  (await listConnected(credentialId, codec)).grants

function openRaw(credentialId: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(`zs-connect-${credentialId}`)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function rawRow(credentialId: string, id: string): Promise<Record<string, unknown>> {
  const db = await openRaw(credentialId)
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction('apps').objectStore('apps').get(id)
      req.onsuccess = () => resolve(req.result as Record<string, unknown>)
      req.onerror = () => reject(req.error)
    })
  } finally {
    db.close()
  }
}

/** The row at `id` as this codec opens it, or null. */
async function loadGrant(credentialId: string, id: string, codec: EncryptionCodec) {
  const row = await rawRow(credentialId, id)
  return unsealConnectGrant(row as unknown as Parameters<typeof unsealConnectGrant>[0], codec)
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('app store', () => {
  it('round trips through save, load and list', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    const saved = await saveConnectGrant(cred, entry(), codec, 1000)
    const id = ID
    expect(saved).toEqual(grantRow({ addedAt: 1000, seenAt: 1000 }))
    expect(await loadGrant(cred, id, codec)).toEqual(saved)
    expect(await listGrants(cred, codec)).toEqual([saved])
  })

  it('keeps the origin out of the clear', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveConnectGrant(cred, entry(), codec)
    const row = await rawRow(cred, ID)
    expect(row.v).toBe(CONNECT_GRANT_RECORD_VERSION)
    expect(ArrayBuffer.isView(row.sealed)).toBe(true)
    const bytes = new TextDecoder('latin1').decode(row.sealed as Uint8Array)
    expect(bytes).not.toContain('app.example')
    expect(Object.keys(row).sort()).toEqual(['id', 'sealed', 'v'])
  })

  it('refuses a row copied to another id, by load and by list', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveConnectGrant(cred, entry(), codec)
    const row = await rawRow(cred, ID)
    const movedId = OTHER_ID
    await putRow(cred, { id: movedId, v: row.v, sealed: row.sealed })

    expect(await loadGrant(cred, movedId, codec)).toBeNull()
    const listed = await listGrants(cred, codec)
    expect(listed.map((a) => a.id)).toEqual([ID])
  })

  it('skips a row sealed under another codec without deleting it', async () => {
    const cred = freshCredentialId()
    const mine = await codecFor(1)
    const theirs = await codecFor(2)
    await saveConnectGrant(cred, entry(), theirs)
    const id = ID

    expect(await listGrants(cred, mine)).toEqual([])
    expect(await loadGrant(cred, id, mine)).toBeNull()
    expect(await rawRow(cred, id)).toBeDefined()
    expect(await loadGrant(cred, id, theirs)).not.toBeNull()
  })

  it('returns null for an unknown record version', async () => {
    const codec = await codecFor(1)
    const stored = await sealConnectGrant(grantRow(), codec)
    expect(await unsealConnectGrant(stored, codec)).toEqual(grantRow())
    for (const v of [CONNECT_GRANT_RECORD_VERSION + 1, CONNECT_APP_RECORD_VERSION]) {
      expect(await unsealConnectGrant({ ...stored, v }, codec)).toBeNull()
    }
  })

  it('returns null when the sealed id differs from the row id', async () => {
    const codec = await codecFor(1)
    const rowId = ID
    const inner = grantRow({ grantId: '8', id: OTHER_ID })
    // Sealed under the row's own AAD, so only the inner-id check can refuse it.
    const sealed = await codec.encrypt(JSON.stringify(inner), connectAppAad(rowId))
    expect(await unsealConnectGrant({ id: rowId, v: 2, sealed }, codec)).toBeNull()
  })

  it('returns null when the id is not derived from the plaintext own fields', async () => {
    const codec = await codecFor(1)
    const id = 'testnet:SOMETHING-ELSE'
    const sealed = await codec.encrypt(JSON.stringify(grantRow({ id })), connectAppAad(id))
    expect(await unsealConnectGrant({ id, v: 2, sealed }, codec)).toBeNull()
  })

  it('keeps addedAt across a second save and moves seenAt', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveConnectGrant(cred, entry(), codec, 1000)
    const second = await saveConnectGrant(cred, entry(), codec, 5000)
    expect(second.addedAt).toBe(1000)
    expect(second.seenAt).toBe(5000)
    expect(await listGrants(cred, codec)).toEqual([second])
  })

  it('restarts addedAt when the earlier row of this version does not open', async () => {
    const cred = freshCredentialId()
    await saveConnectGrant(cred, entry(), await codecFor(2), 1000)
    const saved = await saveConnectGrant(cred, entry(), await codecFor(1), 5000)
    expect(saved.addedAt).toBe(5000)
    expect(await loadGrant(cred, saved.id, await codecFor(1))).toEqual(saved)
  })

  it('throws and writes nothing over a row a newer version wrote', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveConnectGrant(cred, entry(), codec, 1000)
    const id = ID
    const before = await rawRow(cred, id)
    await putRow(cred, { ...before, v: CONNECT_GRANT_RECORD_VERSION + 1 })

    await expect(saveConnectGrant(cred, entry(), codec, 5000)).rejects.toBeInstanceOf(
      ConnectStoreError,
    )
    expect(await rawRow(cred, id)).toEqual({ ...before, v: CONNECT_GRANT_RECORD_VERSION + 1 })
  })

  it('gives another credential an empty database', async () => {
    const codec = await codecFor(1)
    await saveConnectGrant(freshCredentialId(), entry(), codec)
    expect(await listGrants(freshCredentialId(), codec)).toEqual([])
  })

  // A grant's number is one escrow app's, on one network.
  it('keeps one grant number on two networks, or two escrows, as separate rows', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveConnectGrant(cred, entry(), codec)
    await saveConnectGrant(cred, entry({ network: 'mainnet' }), codec)
    await saveConnectGrant(cred, entry({ escrowAppId: 1002n }), codec)
    const listed = await listGrants(cred, codec)
    expect(listed.map((a) => a.id).sort()).toEqual([
      'mainnet:g:1001:7',
      'testnet:g:1001:7',
      'testnet:g:1002:7',
    ])
  })
})

// An earlier build kept a card's row, for an account it gave an app. Settings
// must go on finding them, since they are how it gets that money back.
describe('app store, an earlier build’s rows beside a grant’s', () => {
  const card = { network: 'testnet', origin: 'https://app.example', generation: 3 } as const

  it('lists each kind as itself', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    const app = await saveCardRow(cred, { ...card, cardAddress: CARD }, codec, 1000)
    const grant = await saveConnectGrant(cred, entry(), codec, 2000)
    expect(await listConnected(cred, codec)).toEqual({ cards: [app], grants: [grant] })
    expect(app.id).toBe(connectAppId('testnet', CARD))
  })

  it('opens neither kind as the other', async () => {
    const codec = await codecFor(1)
    const grant = await sealConnectGrant(grantRow(), codec)
    expect(await unsealConnectApp({ ...grant, v: 1 }, codec)).toBeNull()
    const id = connectAppId('testnet', CARD)
    const app = { ...card, cardAddress: CARD, id, rail: 'algorand', addedAt: 1, seenAt: 1 } as const
    const row = await sealCardRow(app, codec)
    expect(await unsealConnectApp(row, codec)).toEqual(app)
    expect(await unsealConnectGrant({ ...row, v: 2 }, codec)).toBeNull()
  })
})

describe('app store sealed length', () => {
  const sealedLength = async (grant: ConnectGrant) =>
    (await sealConnectGrant(grant, await codecFor(1))).sealed.length

  function worstCase(): ConnectGrant {
    const ids = {
      network: 'localnet',
      escrowAppId: '18446744073709551615',
      grantId: '18446744073709551615',
    } as const
    return {
      ...ids,
      id: connectGrantId(ids),
      origin: 'https://' + 'a'.repeat(MAX_CONNECT_ORIGIN_BYTES - 'https://'.length),
      addedAt: 1_000_000_000_000,
      seenAt: 1_000_000_000_000,
    }
  }

  const shortest = () => grantRow({ origin: 'https://a.co' })

  it('fits the worst case with headroom (it measures 478 characters)', () => {
    const worst = worstCase()
    // Characters equal bytes only for an ASCII record.
    const json = JSON.stringify(worst)
    expect(new TextEncoder().encode(json).length).toBe(json.length)
    expect(new TextEncoder().encode(worst.origin).length).toBe(MAX_CONNECT_ORIGIN_BYTES)
    expect(json.length).toBe(478)
    expect(json.length).toBeLessThan(SEALED_PLAINTEXT_LENGTH)
  })

  it('seals the shortest and the longest origin to the same length', async () => {
    expect(await sealedLength(shortest())).toBe(await sealedLength(worstCase()))
  })

  it('throws rather than seal an unpadded row that is too long', async () => {
    const app = { ...shortest(), origin: 'https://' + 'a'.repeat(SEALED_PLAINTEXT_LENGTH) }
    await expect(sealConnectGrant(app, await codecFor(1))).rejects.toBeInstanceOf(ConnectStoreError)
  })

  it('opens a padded row back to the app', async () => {
    const codec = await codecFor(1)
    const app = shortest()
    expect(await unsealConnectGrant(await sealConnectGrant(app, codec), codec)).toEqual(app)
  })
})

describe('app store writes', () => {
  it('opens the write transaction with strict durability', async () => {
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction')
    const codec = await codecFor(1)
    await saveConnectGrant(freshCredentialId(), entry(), codec)
    const writes = spy.mock.calls.filter((c) => c[1] === 'readwrite')
    expect(writes).toHaveLength(1)
    expect(writes[0][2]).toEqual({ durability: 'strict' })
  })

  it('rejects with ConnectStoreError when the write transaction aborts', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    const put = IDBObjectStore.prototype.put
    // The put request would succeed; only the abort that follows it fails the
    // write, so a resolve-on-request implementation would call this saved.
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore['put']>
    ) {
      const req = put.apply(this, args)
      this.transaction.abort()
      return req
    })
    await expect(saveConnectGrant(cred, entry(), codec)).rejects.toBeInstanceOf(ConnectStoreError)
    vi.restoreAllMocks()
    expect(await listGrants(cred, codec)).toEqual([])
  })
})

describe('app store open', () => {
  it('rejects with ConnectStoreError when the open never answers', async () => {
    vi.useFakeTimers()
    vi.spyOn(indexedDB, 'open').mockImplementation(() => ({}) as IDBOpenDBRequest)
    const codec = await codecFor(1)
    const result = listGrants(freshCredentialId(), codec)
    const assertion = expect(result).rejects.toBeInstanceOf(ConnectStoreError)
    await vi.advanceTimersByTimeAsync(OPEN_TIMEOUT_MS)
    await assertion
  })

  it('rejects with ConnectStoreError when the open is blocked', async () => {
    const req = {} as IDBOpenDBRequest
    vi.spyOn(indexedDB, 'open').mockImplementation(() => {
      queueMicrotask(() => req.onblocked?.({} as IDBVersionChangeEvent))
      return req
    })
    const codec = await codecFor(1)
    await expect(listGrants(freshCredentialId(), codec)).rejects.toBeInstanceOf(ConnectStoreError)
  })

  it('rejects with ConnectStoreError when the open fails', async () => {
    const req = { error: new Error('quota') } as IDBOpenDBRequest
    vi.spyOn(indexedDB, 'open').mockImplementation(() => {
      queueMicrotask(() => req.onerror?.({} as Event))
      return req
    })
    const codec = await codecFor(1)
    await expect(listGrants(freshCredentialId(), codec)).rejects.toBeInstanceOf(ConnectStoreError)
  })
})

// A row written by today's build must open in every later one, so this literal
// is never regenerated to make a change pass: a failure means the change is
// wrong (the AAD, the padding, the codec), not the literal.
describe('app store frozen row', () => {
  const FROZEN_ROOT = Uint8Array.from({ length: 32 }, (_, i) => (i * 11 + 0x23) & 0xff)
  const FROZEN_CARD = 'FIVCUKRKFIVCUKRKFIVCUKRKFIVCUKRKFIVCUKRKFIVCUKRKFIVM7352EQ'
  const FROZEN_ID = `mainnet:${FROZEN_CARD}`
  const FROZEN_SEALED =
    'YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+IFgyNTUxOSBydmxiVytCb1czVzM2OEo3N3dmckNpY09SVGNHcFZNNjM3dTg3OXgyeUNVCnJyUUR6dkpabFM1VTRCNU1QZzRrTzZJTHg1eFpoaWlDcldzdVA0M0lnM28KLT4gYWFkOnpzCklIcUpqeTB2NXZwSFVvcHRnVUEzS3JjdjlVRWQvMVRzREMxNWpMZEx5NkkKLS0tIHpiaVhSL2FqQUx0NHIyZXpBZ2l5MGtrdGZkZ3FtTTJFTURHWmF2WWUrTWsKWWeoauPqeEtujYgSVh4IaEmJjmHvJYvjV6fKxQ9WLncFCGgdBRJDzsYdRutXMSpGzthIpBgwYLy3ZDZoWUnUuZQ7EVLI2KKHGSyv/2nh6NcM7uP0y8TkAho1WweuKP+SgRDjmDBNZuLV6nMTPhObVlhECccyfgLFijULXoNc9qcKkLlg08P1dd/VP/KljTGv9ztGPKDPg7hFgBf99DnoG0YWtfhl6Z2oHMT290GPAFb2fg+0tpSh3s6vBa9ZAS3vJBXGo2MtgD3G8CIgJEI0ZsJAWLBUC92EFtM57pSCq1sHo5ug6qrIpVrmhdMNxRNSUAVXUtMi/KNRBcmzG5ASkbetDt2BeqbS1NfTnsHgArEMmjQRFRDVJs0syiN7JCZmwmpCo9NnJMKGomWelxLSyeaERSt/XNbYL+BkdTRcGCGhVEx7Aoznpnh4j0lgBXjwEK8hPYFznUVEQJ5MRqi7/YEb9f2KYwBq7UCx8GUCYKLZd8psfyAe1SUzdk2DT190K73H60NEgIJerJVwy0VN9kyeVNnrUs97JFCSt3Be72pr2yw6HVpCzrNLnEZaucNVCGK6bO01pAHEF16R5eVKpqfmzBLHOSI8DyywgNzFCmUf40gEjRBR2Dbip6W3l7GMpjer+9GQNDw6L+9PbX2BaW7ljHBv0DrE3T9DA8GQyqEtRqa3VgyDkyCwMp4MzGM7rUWy98xjwGkePoB6AIBxvx3bouazva2pKYuQhTVaYwk/xcnn7/C5Saw1R9iALbAJrOfBaDGr5M/hGWe5JZOlmKEU0zIFMR1YtvnjlQ9iauU+ewSLU9Nz93bS1XSWB3lHNilnQRcHYcUtc08cSPKioi4pFOw7pXfB22GFPP6HTELt2Z92nurjYNfDReeaGyENyZiSAZYEiYesgSYIKes6mKF7YeOqUWMxn6jmJhqD0XanvREEEVhRvxvwoTVtuJUy8nUL4gDYYqDvAPyYu5FAHBYqRPq4iDoIib11Ut0aBCBBMIQzeGazfBaHcOhMW+rh6D3Wi8NQSAMAPmklOLDme0M2GvDT6YLW8t9UwKa7iAEfJPkyA0CUr8TLwN/BG8ki2dYS2SZL7F+JOaPoDqa5ysReb7elqunKt34wqR5B12NhYaEQtcePKBDkN8qOdVEY9G9tHgOqp9iNhURCHODy277u7+AZP5Q/in/5NsBcURcfB6HVm03eixI0kFHRoAxZtyrg00NQxQ2fehdCy1j59QXFsingKbZkp9rWA/NK+OeC8iURtfy3pxWPyTDMO6wt5lDnvWQCHzheXgRlrGm+mEQCZO79JPcn5KQzziMLaJDEtjjegabj/oLWTyv1GvSOIyEQZccxDAh1AukmS5/DgqzwU6GbEnrZswC69qCHmjpEXWJaVQ8a+lcJurxYSYl7'

  it('opens a row sealed by an earlier build', async () => {
    const codec = await createAgeCodec(deriveAgeIdentityFromRootKey(FROZEN_ROOT, 'dek.connect'), {
      aadTag: 'aad:zs',
    })
    const sealed = base64.decode(FROZEN_SEALED)
    expect(sealed).toHaveLength(1278)
    expect(await unsealConnectApp({ id: FROZEN_ID, v: 1, sealed }, codec)).toEqual({
      id: FROZEN_ID,
      network: 'mainnet',
      origin: 'https://app.example.com',
      rail: 'algorand',
      generation: 12345,
      cardAddress: FROZEN_CARD,
      addedAt: 1700000000000,
      seenAt: 1700000500000,
    })
  })

  const FROZEN_GRANT_ID = 'mainnet:g:3628061142:12345'
  const FROZEN_GRANT_SEALED =
    'YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+IFgyNTUxOSBmTXVDZUEvWHZmNFVkclM4WEU0ZC9HY04zRitjaTU3QmE2enoxU3B1UTM4ClhvazQ1N24zdE9MZHdQTWQ2amlVTTBlSTRGeW8xSVZ3aXdja0FESzI4YWcKLT4gYWFkOnpzCjh5aGZKbEtrdUN5MlJsK2hPSHF6eGcwWTNWREhxMER3Zm1nc0xKaTdOYk0KLS0tIC9Yd25YLzJCU2htR2JEd1FzQ2pjSlZQcWszWVN3ei9lS1lCMlVNOG96NVEKhc9IdEgiUNhvcpGB+tdgd6Qrd5CuDm2aqbK4PJBblmcomBgxa3FLdv6/NODL2RPuI6bPEpA16BpdIk/mWpq44h1UnuVf7UHoqdw7kTlv8c4ZBtUwSBm4+RgdzFiiDbQ3AZkAlrkbIGM9csaCp+oI5FYrjONQrT22xe8G0hUh2oWAyHdat0URvLWEJQmbaU4a1YpgJUexwKytSJfdNuIQ/x2VNuZOMeb/RTKXswaCQ0sqDS616GlrP49xDqXhGD54lXhPhzZ1jop2Iv5SzZz36emU34kf5k6Nlodi1dMkENknd5GxGNoiyF6zPlXqvqLcYD0nHl0B3A/DKMSiCrFSECQ8Jwiwv4Cy9BrP7HHix1GAEVxW4oKCut+VCBSAlujkL52Aw2YWPPdogprvHo0wAyCIOd32OwlArM6nmKKHdQn2lAGvjspoLtBOOWNgyqs5PLPmoo10OgMeDp0RV9lixy33NC3gPNQ7gnBP719scXtY/2mYmOYO7mPe4RHXEETOJaMEzioH9HDZ/u7+0xSpOQKfMKBL3izqmgT/bx+ea4dAv0tcztRJF8eD1wHcd6yFf6VaKXyawr7Au0EwfoQE1UipNSSmFlthffZ8NOok2vjeNhhg0PP6LUH4/fSsWZ4wihQFnznvZAcz3l6hP6hEk5HoeI37Sg3gEFzZpNoNbdH5L10zm90sgFFnSbpgmUZsaKSHI2g8AqJM8L0MORi8tAj1PvgP3YniHtROZRbPBVD/BJwrgXWyRIvZb5073PJQj70swEMKQi7nn+CpiI0ScefLml67O1T2xhYdev9PRUnHEdpr9uefEYi9UQ8GLJeQrVm98kYMElggkN5l7Z0wkEvlZ6pLIf3nLYDganfLSU+tlxCKU4QvBlrCIumUOW04vYvZq5WeTyKBJEs19X6GMtIeINrBqr8594B+xYLbPcNqYrTNRP03KCc5vfXLiWwVeCFKtdnYuRDsyxjwuecojaCPGPmw0WG+2TddZfOd4NlK+7JcVukPHOTHp4SuEt8DqIfe4y6//cMhfw9JxVIXxYIs5Yc3cMFYmZbjm8JRFzd+mgQpblvV8Wzi+bSu4ytGy3+txbFoZCGLaDqhfCUfmikHszdLXW6K1TONg99VYkscbEbph+vmRQu4BujkUKsZCISH1u0dfC+LwQ3Q3SLN6V/IwBSYOAF2gnTVhu8gzzxHELirggLcE5L1/2vhrRp3y7aY86e8HwbXe13fMTddJvF8fQQKxNWOjJQ+dEbFYpYC/qk8dYCsYcj5YXORPFOuxBWW8lmGzeVpBRNRQNFFX3o2LMGn4LrOUwFhm+yZVasNmE8YGWP/5dqYjA/1yApLk215KiCkAzfTVNjjwdmpavfE6UjCSBWAmDXQ3R/RygqmbixDU0qpByHqawvm7M4S'

  it('opens a grant’s row sealed by an earlier build', async () => {
    const codec = await createAgeCodec(deriveAgeIdentityFromRootKey(FROZEN_ROOT, 'dek.connect'), {
      aadTag: 'aad:zs',
    })
    const sealed = base64.decode(FROZEN_GRANT_SEALED)
    expect(sealed).toHaveLength(1278)
    expect(await unsealConnectGrant({ id: FROZEN_GRANT_ID, v: 2, sealed }, codec)).toEqual({
      id: FROZEN_GRANT_ID,
      network: 'mainnet',
      origin: 'https://app.example.com',
      escrowAppId: '3628061142',
      grantId: '12345',
      addedAt: 1700000000000,
      seenAt: 1700000500000,
    })
  })
})

// A codec that keeps what it was asked to seal.
function recordingCodec() {
  const plaintexts: string[] = []
  const codec: EncryptionCodec = {
    encrypt: async (plaintext) => {
      plaintexts.push(plaintext)
      return new Uint8Array([1])
    },
    decrypt: async () => '',
  }
  return { codec, plaintexts }
}

describe('app store sealed plaintext', () => {
  function appWithJsonLength(length: number): ConnectGrant {
    const base = grantRow({ origin: 'https://a.co' })
    const extra = length - JSON.stringify(base).length
    expect(extra).toBeGreaterThanOrEqual(0)
    return { ...base, origin: base.origin + 'a'.repeat(extra) }
  }

  it('hands the codec exactly SEALED_PLAINTEXT_LENGTH characters, padded with spaces', async () => {
    const { codec, plaintexts } = recordingCodec()
    const app = appWithJsonLength(300)
    await sealConnectGrant(app, codec)
    expect(plaintexts).toHaveLength(1)
    expect(plaintexts[0]).toHaveLength(SEALED_PLAINTEXT_LENGTH)
    expect(plaintexts[0]).toBe(JSON.stringify(app).padEnd(SEALED_PLAINTEXT_LENGTH, ' '))
  })

  it('accepts a record whose JSON is exactly SEALED_PLAINTEXT_LENGTH and refuses one more', async () => {
    const { codec, plaintexts } = recordingCodec()
    const exact = appWithJsonLength(SEALED_PLAINTEXT_LENGTH)
    expect(JSON.stringify(exact)).toHaveLength(SEALED_PLAINTEXT_LENGTH)
    await sealConnectGrant(exact, codec)
    expect(plaintexts[0]).toBe(JSON.stringify(exact))

    const over = appWithJsonLength(SEALED_PLAINTEXT_LENGTH + 1)
    await expect(sealConnectGrant(over, codec)).rejects.toBeInstanceOf(ConnectStoreError)
    expect(plaintexts).toHaveLength(1)
  })
})

describe('app store transactions', () => {
  // The put request succeeds, and only then does the transaction abort: a
  // listener added before the store sees the request's own success handler
  // runs first, so a resolve-on-request implementation has already answered.
  function abortAfterPutSucceeds() {
    const put = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore['put']>
    ) {
      const tx = this.transaction
      const req = put.apply(this, args)
      req.addEventListener('success', () => tx.abort())
      return req
    })
  }

  it('rejects, and saves nothing, when the transaction aborts after the put succeeded', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    abortAfterPutSucceeds()
    await expect(saveConnectGrant(cred, entry(), codec)).rejects.toBeInstanceOf(ConnectStoreError)
    vi.restoreAllMocks()
    expect(await listGrants(cred, codec)).toEqual([])
  })

  it('rejects an aborted transaction rather than hanging', async () => {
    const codec = await codecFor(1)
    abortAfterPutSucceeds()
    const HUNG = Symbol('hung')
    const outcome = await Promise.race([
      saveConnectGrant(freshCredentialId(), entry(), codec).then(
        () => 'resolved',
        (e: unknown) => e,
      ),
      new Promise((resolve) => setTimeout(() => resolve(HUNG), 1500)),
    ])
    expect(outcome).not.toBe(HUNG)
    expect(outcome).toBeInstanceOf(ConnectStoreError)
  })

  it('closes a connection that opens after the open already timed out', async () => {
    vi.useFakeTimers()
    const req = {} as IDBOpenDBRequest
    vi.spyOn(indexedDB, 'open').mockImplementation(() => req)
    const codec = await codecFor(1)
    const result = listGrants(freshCredentialId(), codec)
    const assertion = expect(result).rejects.toBeInstanceOf(ConnectStoreError)
    await vi.advanceTimersByTimeAsync(OPEN_TIMEOUT_MS)
    await assertion

    const close = vi.fn()
    Object.defineProperty(req, 'result', { value: { close } })
    req.onsuccess?.({} as Event)
    expect(close).toHaveBeenCalledTimes(1)
  })
})

describe('app store connections', () => {
  // Every connection the store opens, so one left open is counted.
  function trackConnections() {
    const opened: IDBDatabase[] = []
    const open = indexedDB.open.bind(indexedDB)
    vi.spyOn(indexedDB, 'open').mockImplementation((...args: Parameters<typeof open>) => {
      const req = open(...args)
      req.addEventListener('success', () => opened.push(req.result))
      return req
    })
    const closed: IDBDatabase[] = []
    const close = IDBDatabase.prototype.close
    vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) {
      closed.push(this)
      return close.call(this)
    })
    return { opened, closed }
  }

  it('closes the connection after a save and a list', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    const { opened, closed } = trackConnections()
    await saveConnectGrant(cred, entry(), codec)
    await listGrants(cred, codec)
    expect(opened).toHaveLength(2)
    expect(closed).toHaveLength(2)
    for (const db of opened) expect(closed).toContain(db)
  })

  it('closes the connection when the operation throws', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveConnectGrant(cred, entry(), codec, 1000)
    const id = ID
    await putRow(cred, { ...(await rawRow(cred, id)), v: CONNECT_GRANT_RECORD_VERSION + 1 })

    const { opened, closed } = trackConnections()
    await expect(saveConnectGrant(cred, entry(), codec, 5000)).rejects.toBeInstanceOf(
      ConnectStoreError,
    )
    expect(opened).toHaveLength(1)
    expect(closed).toEqual(opened)
  })
})
