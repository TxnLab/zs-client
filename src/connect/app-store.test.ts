import { base64 } from '@scure/base'
import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../auth/age-identity.ts'
import { MAX_CONNECT_ORIGIN_BYTES } from './origin.ts'
import { createAgeCodec } from '../persistence/age-codec.ts'
import type { EncryptionCodec } from '../persistence/codec.ts'
import {
  CONNECT_APP_RECORD_VERSION,
  ConnectStoreError,
  OPEN_TIMEOUT_MS,
  SEALED_PLAINTEXT_LENGTH,
  connectAppAad,
  connectAppId,
  listConnectApps,
  loadConnectApp,
  saveConnectApp,
  sealConnectApp,
  unsealConnectApp,
  type ConnectApp,
  type ConnectAppEntry,
} from './app-store.ts'

let credSeq = 0
const freshCredentialId = () => `cred-connect-apps-${++credSeq}`

// The real AGE codec: the test double ignores AAD, and slot binding is what
// these tests exist to prove.
async function codecFor(seed: number): Promise<EncryptionCodec> {
  return createAgeCodec(deriveAgeIdentityFromRootKey(new Uint8Array(32).fill(seed), 'dek.connect'))
}

const CARD = 'CARDADDRESSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const OTHER_CARD = 'CARDADDRESSBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'

function entry(over: Partial<ConnectAppEntry> = {}): ConnectAppEntry {
  return {
    network: 'testnet',
    origin: 'https://app.example',
    generation: 0,
    cardAddress: CARD,
    ...over,
  }
}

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

async function putRaw(credentialId: string, row: Record<string, unknown>): Promise<void> {
  const db = await openRaw(credentialId)
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('apps', 'readwrite')
      tx.objectStore('apps').put(row)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('app store', () => {
  it('round trips through save, load and list', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    const saved = await saveConnectApp(cred, entry(), codec, 1000)
    const id = connectAppId('testnet', CARD)
    expect(saved).toEqual({
      ...entry(),
      id,
      rail: 'algorand',
      addedAt: 1000,
      seenAt: 1000,
    })
    expect(await loadConnectApp(cred, id, codec)).toEqual(saved)
    expect(await listConnectApps(cred, codec)).toEqual([saved])
  })

  it('keeps the origin out of the clear', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveConnectApp(cred, entry(), codec)
    const row = await rawRow(cred, connectAppId('testnet', CARD))
    expect(row.v).toBe(CONNECT_APP_RECORD_VERSION)
    expect(ArrayBuffer.isView(row.sealed)).toBe(true)
    const bytes = new TextDecoder('latin1').decode(row.sealed as Uint8Array)
    expect(bytes).not.toContain('app.example')
    expect(Object.keys(row).sort()).toEqual(['id', 'sealed', 'v'])
  })

  it('refuses a row copied to another id, by load and by list', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveConnectApp(cred, entry(), codec)
    const row = await rawRow(cred, connectAppId('testnet', CARD))
    const movedId = connectAppId('testnet', OTHER_CARD)
    await putRaw(cred, { id: movedId, v: row.v, sealed: row.sealed })

    expect(await loadConnectApp(cred, movedId, codec)).toBeNull()
    const listed = await listConnectApps(cred, codec)
    expect(listed.map((a) => a.id)).toEqual([connectAppId('testnet', CARD)])
  })

  it('skips a row sealed under another codec without deleting it', async () => {
    const cred = freshCredentialId()
    const mine = await codecFor(1)
    const theirs = await codecFor(2)
    await saveConnectApp(cred, entry(), theirs)
    const id = connectAppId('testnet', CARD)

    expect(await listConnectApps(cred, mine)).toEqual([])
    expect(await loadConnectApp(cred, id, mine)).toBeNull()
    expect(await rawRow(cred, id)).toBeDefined()
    expect(await loadConnectApp(cred, id, theirs)).not.toBeNull()
  })

  it('returns null for an unknown record version', async () => {
    const codec = await codecFor(1)
    const app: ConnectApp = {
      ...entry(),
      id: connectAppId('testnet', CARD),
      rail: 'algorand',
      addedAt: 1,
      seenAt: 1,
    }
    const stored = await sealConnectApp(app, codec)
    expect(await unsealConnectApp(stored, codec)).toEqual(app)
    expect(
      await unsealConnectApp({ ...stored, v: CONNECT_APP_RECORD_VERSION + 1 }, codec),
    ).toBeNull()
  })

  it('returns null when the sealed id differs from the row id', async () => {
    const codec = await codecFor(1)
    const rowId = connectAppId('testnet', CARD)
    const inner: ConnectApp = {
      ...entry({ cardAddress: OTHER_CARD }),
      id: connectAppId('testnet', OTHER_CARD),
      rail: 'algorand',
      addedAt: 1,
      seenAt: 1,
    }
    // Sealed under the row's own AAD, so only the inner-id check can refuse it.
    const sealed = await codec.encrypt(JSON.stringify(inner), connectAppAad(rowId))
    expect(await unsealConnectApp({ id: rowId, v: 1, sealed }, codec)).toBeNull()
  })

  it('returns null when the id is not derived from the plaintext own fields', async () => {
    const codec = await codecFor(1)
    const id = 'testnet:SOMETHING-ELSE'
    const inner: ConnectApp = {
      ...entry(),
      id,
      rail: 'algorand',
      addedAt: 1,
      seenAt: 1,
    }
    const sealed = await codec.encrypt(JSON.stringify(inner), connectAppAad(id))
    expect(await unsealConnectApp({ id, v: 1, sealed }, codec)).toBeNull()
  })

  it('keeps addedAt across a second save and moves seenAt', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveConnectApp(cred, entry(), codec, 1000)
    const second = await saveConnectApp(cred, entry({ generation: 1 }), codec, 5000)
    expect(second.addedAt).toBe(1000)
    expect(second.seenAt).toBe(5000)
    expect(second.generation).toBe(1)
    expect(await listConnectApps(cred, codec)).toEqual([second])
  })

  it('restarts addedAt when the earlier row of this version does not open', async () => {
    const cred = freshCredentialId()
    await saveConnectApp(cred, entry(), await codecFor(2), 1000)
    const saved = await saveConnectApp(cred, entry(), await codecFor(1), 5000)
    expect(saved.addedAt).toBe(5000)
    expect(await loadConnectApp(cred, saved.id, await codecFor(1))).toEqual(saved)
  })

  it('throws and writes nothing over a row a newer version wrote', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveConnectApp(cred, entry(), codec, 1000)
    const id = connectAppId('testnet', CARD)
    const before = await rawRow(cred, id)
    await putRaw(cred, { ...before, v: CONNECT_APP_RECORD_VERSION + 1 })

    await expect(saveConnectApp(cred, entry(), codec, 5000)).rejects.toBeInstanceOf(
      ConnectStoreError,
    )
    expect(await rawRow(cred, id)).toEqual({ ...before, v: CONNECT_APP_RECORD_VERSION + 1 })
  })

  it('gives another credential an empty database', async () => {
    const codec = await codecFor(1)
    await saveConnectApp(freshCredentialId(), entry(), codec)
    expect(await listConnectApps(freshCredentialId(), codec)).toEqual([])
  })

  it('keeps one card address on two networks as two rows', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveConnectApp(cred, entry({ network: 'testnet' }), codec)
    await saveConnectApp(cred, entry({ network: 'mainnet' }), codec)
    const listed = await listConnectApps(cred, codec)
    expect(listed.map((a) => a.id).sort()).toEqual([
      connectAppId('mainnet', CARD),
      connectAppId('testnet', CARD),
    ])
  })
})

describe('app store sealed length', () => {
  const sealedLength = async (app: ConnectApp) =>
    (await sealConnectApp(app, await codecFor(1))).sealed.length

  function worstCase(): ConnectApp {
    const cardAddress = 'C'.repeat(58)
    return {
      id: connectAppId('localnet', cardAddress),
      network: 'localnet',
      origin: 'https://' + 'a'.repeat(MAX_CONNECT_ORIGIN_BYTES - 'https://'.length),
      rail: 'algorand',
      generation: 4294967295,
      cardAddress,
      addedAt: 1_000_000_000_000,
      seenAt: 1_000_000_000_000,
    }
  }

  function shortest(): ConnectApp {
    const cardAddress = 'C'.repeat(58)
    return {
      id: connectAppId('mainnet', cardAddress),
      network: 'mainnet',
      origin: 'https://a.co',
      rail: 'algorand',
      generation: 0,
      cardAddress,
      addedAt: 1,
      seenAt: 1,
    }
  }

  it('fits the worst case with headroom (it measures 540 characters)', () => {
    const worst = worstCase()
    // Characters equal bytes only for an ASCII record.
    const json = JSON.stringify(worst)
    expect(new TextEncoder().encode(json).length).toBe(json.length)
    expect(new TextEncoder().encode(worst.origin).length).toBe(MAX_CONNECT_ORIGIN_BYTES)
    expect(json.length).toBe(540)
    expect(json.length).toBeLessThan(SEALED_PLAINTEXT_LENGTH)
  })

  it('seals the shortest and the longest origin to the same length', async () => {
    expect(await sealedLength(shortest())).toBe(await sealedLength(worstCase()))
  })

  it('throws rather than seal an unpadded row that is too long', async () => {
    const app = { ...shortest(), origin: 'https://' + 'a'.repeat(SEALED_PLAINTEXT_LENGTH) }
    await expect(sealConnectApp(app, await codecFor(1))).rejects.toBeInstanceOf(ConnectStoreError)
  })

  it('opens a padded row back to the app', async () => {
    const codec = await codecFor(1)
    const app = shortest()
    expect(await unsealConnectApp(await sealConnectApp(app, codec), codec)).toEqual(app)
  })
})

describe('app store writes', () => {
  it('opens the write transaction with strict durability', async () => {
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction')
    const codec = await codecFor(1)
    await saveConnectApp(freshCredentialId(), entry(), codec)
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
    await expect(saveConnectApp(cred, entry(), codec)).rejects.toBeInstanceOf(ConnectStoreError)
    vi.restoreAllMocks()
    expect(await listConnectApps(cred, codec)).toEqual([])
  })
})

describe('app store open', () => {
  it('rejects with ConnectStoreError when the open never answers', async () => {
    vi.useFakeTimers()
    vi.spyOn(indexedDB, 'open').mockImplementation(() => ({}) as IDBOpenDBRequest)
    const codec = await codecFor(1)
    const result = listConnectApps(freshCredentialId(), codec)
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
    await expect(listConnectApps(freshCredentialId(), codec)).rejects.toBeInstanceOf(
      ConnectStoreError,
    )
  })

  it('rejects with ConnectStoreError when the open fails', async () => {
    const req = { error: new Error('quota') } as IDBOpenDBRequest
    vi.spyOn(indexedDB, 'open').mockImplementation(() => {
      queueMicrotask(() => req.onerror?.({} as Event))
      return req
    })
    const codec = await codecFor(1)
    await expect(listConnectApps(freshCredentialId(), codec)).rejects.toBeInstanceOf(
      ConnectStoreError,
    )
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
  function appWithJsonLength(length: number): ConnectApp {
    const base: ConnectApp = {
      id: connectAppId('mainnet', CARD),
      network: 'mainnet',
      origin: 'https://a.co',
      rail: 'algorand',
      generation: 0,
      cardAddress: CARD,
      addedAt: 1,
      seenAt: 1,
    }
    const extra = length - JSON.stringify(base).length
    expect(extra).toBeGreaterThanOrEqual(0)
    return { ...base, origin: base.origin + 'a'.repeat(extra) }
  }

  it('hands the codec exactly SEALED_PLAINTEXT_LENGTH characters, padded with spaces', async () => {
    const { codec, plaintexts } = recordingCodec()
    const app = appWithJsonLength(300)
    await sealConnectApp(app, codec)
    expect(plaintexts).toHaveLength(1)
    expect(plaintexts[0]).toHaveLength(SEALED_PLAINTEXT_LENGTH)
    expect(plaintexts[0]).toBe(JSON.stringify(app).padEnd(SEALED_PLAINTEXT_LENGTH, ' '))
  })

  it('accepts a record whose JSON is exactly SEALED_PLAINTEXT_LENGTH and refuses one more', async () => {
    const { codec, plaintexts } = recordingCodec()
    const exact = appWithJsonLength(SEALED_PLAINTEXT_LENGTH)
    expect(JSON.stringify(exact)).toHaveLength(SEALED_PLAINTEXT_LENGTH)
    await sealConnectApp(exact, codec)
    expect(plaintexts[0]).toBe(JSON.stringify(exact))

    const over = appWithJsonLength(SEALED_PLAINTEXT_LENGTH + 1)
    await expect(sealConnectApp(over, codec)).rejects.toBeInstanceOf(ConnectStoreError)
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
    await expect(saveConnectApp(cred, entry(), codec)).rejects.toBeInstanceOf(ConnectStoreError)
    vi.restoreAllMocks()
    expect(await listConnectApps(cred, codec)).toEqual([])
  })

  it('rejects an aborted transaction rather than hanging', async () => {
    const codec = await codecFor(1)
    abortAfterPutSucceeds()
    const HUNG = Symbol('hung')
    const outcome = await Promise.race([
      saveConnectApp(freshCredentialId(), entry(), codec).then(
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
    const result = listConnectApps(freshCredentialId(), codec)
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

  it('closes the connection after a save, a list and a load', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    const { opened, closed } = trackConnections()
    const saved = await saveConnectApp(cred, entry(), codec)
    await listConnectApps(cred, codec)
    await loadConnectApp(cred, saved.id, codec)
    expect(opened).toHaveLength(3)
    expect(closed).toHaveLength(3)
    for (const db of opened) expect(closed).toContain(db)
  })

  it('closes the connection when the operation throws', async () => {
    const cred = freshCredentialId()
    const codec = await codecFor(1)
    await saveConnectApp(cred, entry(), codec, 1000)
    const id = connectAppId('testnet', CARD)
    await putRaw(cred, { ...(await rawRow(cred, id)), v: CONNECT_APP_RECORD_VERSION + 1 })

    const { opened, closed } = trackConnections()
    await expect(saveConnectApp(cred, entry(), codec, 5000)).rejects.toBeInstanceOf(
      ConnectStoreError,
    )
    expect(opened).toHaveLength(1)
    expect(closed).toEqual(opened)
  })
})
