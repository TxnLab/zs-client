import 'fake-indexeddb/auto'
import { base64 } from '@scure/base'
import { beforeEach, describe, expect, it } from 'vitest'

import { createHybridStore } from './hybrid-store'
import {
  STORE_JOURNAL,
  STORE_REQUEST_HISTORY,
  clearDiagnosticStore,
  diagnosticsAAD,
  getAllDiagnosticRecords,
  putDiagnosticRecords,
  setActiveCredentialId,
} from './idb-storage'

setActiveCredentialId('test-credential')
import { identityCodec, type EncryptionCodec } from '../persistence/codec'
import { encodeLegacyBase64 } from '../persistence/legacy-base64'
import { createAgeCodec } from '../persistence/age-codec'
import { deriveAgeIdentityFromRootKey } from '../auth/age-identity'
import { createDiagnosticId } from './report-store'
import type { JournalEvent } from './journal-store'

// The identity codec's byte form is UTF-8 plaintext; the real codec's is raw
// AGE. Both shapes reach `decryptFromIDB`, so both are worth pinning.
const DIAG_ROOT_KEY = new Uint8Array(Array.from({ length: 32 }, (_, i) => (i * 11 + 3) & 0xff))
async function realDiagnosticsCodec(): Promise<EncryptionCodec> {
  return createAgeCodec(deriveAgeIdentityFromRootKey(DIAG_ROOT_KEY, 'dek.content'))
}

// Proves it started from bytes (`ArrayBuffer.isView` rather than
// `toBeInstanceOf(Uint8Array)`: under jsdom a TextEncoder-produced array
// comes from another realm) and produced the legacy string. Without the
// assertions the helper can be neutered to return the bytes unchanged and the
// whole legacy-shape suite stays green — re-testing the native path under a
// name that claims otherwise. identityCodec's legacy string is keyless base64
// of the plaintext; the real codec's is base64 of the AGE bytes. Both shapes
// reach `decryptFromIDB`, hence two helpers.
function asLegacyUtf8String(encrypted: string | Uint8Array): string {
  expect(ArrayBuffer.isView(encrypted)).toBe(true)
  const text = encodeLegacyBase64(new TextDecoder().decode(encrypted as Uint8Array))
  expect(typeof text).toBe('string')
  return text
}

function asLegacyAgeString(encrypted: string | Uint8Array): string {
  expect(ArrayBuffer.isView(encrypted)).toBe(true)
  const text = base64.encode(encrypted as Uint8Array)
  expect(typeof text).toBe('string')
  return text
}

type Rec = { id: string; capturedAt: number; payload?: string }

function rec(overrides: Partial<Rec> = {}): Rec {
  return {
    id: overrides.id ?? createDiagnosticId(),
    capturedAt: overrides.capturedAt ?? Date.now(),
    payload: overrides.payload,
  }
}

function ev(overrides: Partial<JournalEvent> = {}): JournalEvent {
  return {
    id: overrides.id ?? createDiagnosticId(),
    capturedAt: overrides.capturedAt ?? 0,
    category: overrides.category ?? 'route',
    type: overrides.type ?? 'route:change',
    conversationId: overrides.conversationId ?? null,
    payload: overrides.payload,
    stack: overrides.stack,
  }
}

beforeEach(async () => {
  await clearDiagnosticStore(STORE_REQUEST_HISTORY)
  await clearDiagnosticStore(STORE_JOURNAL)
})

describe('createHybridStore — pre-auth posture (memory only)', () => {
  it('enqueue produces zero IDB writes while in pre-auth mode', async () => {
    const store = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    store.enqueue(rec({ id: 'a' }))
    store.enqueue(rec({ id: 'b' }))
    expect(store.snapshot().map((r) => r.id)).toEqual(['a', 'b'])
    const onDisk = await getAllDiagnosticRecords(STORE_REQUEST_HISTORY)
    expect(onDisk).toEqual([])
  })

  it('mirror still respects capacity in pre-auth mode', () => {
    const store = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 3,
      idbCapacity: 50,
    })
    for (const id of ['a', 'b', 'c', 'd']) store.enqueue(rec({ id }))
    expect(store.snapshot().map((r) => r.id)).toEqual(['b', 'c', 'd'])
  })
})

describe('createHybridStore — vault-unlock flush', () => {
  it('flushes pre-auth events to IDB in capture order and transitions mode', async () => {
    const store = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    store.enqueue(rec({ id: 'a', capturedAt: 1 }))
    store.enqueue(rec({ id: 'b', capturedAt: 2 }))
    store.enqueue(rec({ id: 'c', capturedAt: 3 }))

    await store.installCodec(identityCodec())

    const onDisk = await getAllDiagnosticRecords(STORE_REQUEST_HISTORY)
    expect(onDisk.map((r) => r.id)).toEqual(['a', 'b', 'c'])
    // Mirror still readable post-unlock.
    expect(store.snapshot().map((r) => r.id)).toEqual(['a', 'b', 'c'])
  })
})

describe('createHybridStore — post-auth per-event writes (DiagnosticRecord ring)', () => {
  it('enqueue writes through to IDB on every event', async () => {
    const store = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    await store.installCodec(identityCodec())
    store.enqueue(rec({ id: 'x', capturedAt: 10 }))
    // Per-event writeOne is fire-and-forget; flushPending forces drain.
    await store.flushPending()
    // The microtask used by writeOneToIDB resolves on the next tick.
    await new Promise((r) => setTimeout(r, 0))
    const onDisk = await getAllDiagnosticRecords(STORE_REQUEST_HISTORY)
    expect(onDisk.map((r) => r.id)).toEqual(['x'])
  })

  it('update writes the latest in-memory record back to IDB', async () => {
    const codec = identityCodec()
    const store = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    await store.installCodec(codec)
    store.enqueue(rec({ id: 'x', capturedAt: 10, payload: 'v1' }))
    await store.flushPending()
    store.update('x', (r) => {
      r.payload = 'v2'
    })
    await store.flushPending()

    const onDisk = await getAllDiagnosticRecords(STORE_REQUEST_HISTORY)
    expect(onDisk).toHaveLength(1)
    const decrypted = JSON.parse(
      await codec.decrypt(
        onDisk[0].encrypted,
        new TextEncoder().encode(`diagnostics:${STORE_REQUEST_HISTORY}:x`),
      ),
    )
    expect(decrypted.payload).toBe('v2')
  })
})

describe('createHybridStore — per-event write coalescing (O(n^2) guard)', () => {
  // A codec whose `encrypt` blocks on a manually-released gate, so we can
  // hold a write "in flight" and observe how many concurrent writes the
  // store spawns while updates keep arriving.
  function gatedCodec(): {
    codec: EncryptionCodec
    release: () => void
    encryptCalls: () => number
  } {
    const base = identityCodec()
    const gates: Array<() => void> = []
    let calls = 0
    return {
      codec: {
        encrypt: async (plaintext, aad) => {
          calls += 1
          await new Promise<void>((resolve) => gates.push(resolve))
          return base.encrypt(plaintext, aad)
        },
        decrypt: base.decrypt,
      },
      release: () => gates.shift()?.(),
      encryptCalls: () => calls,
    }
  }

  const flushTicks = async (n = 6) => {
    for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0))
  }

  it('coalesces a burst of updates during an in-flight write into one trailing write', async () => {
    const { codec, release, encryptCalls } = gatedCodec()
    const store = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    await store.installCodec(codec)

    // First event kicks off write #1; its encrypt is now blocked on the gate.
    store.enqueue(rec({ id: 'x', capturedAt: 1, payload: 'v0' }))
    await Promise.resolve()
    expect(encryptCalls()).toBe(1)

    // 50 updates land while write #1 is still in flight. The pre-fix code
    // spawned one fire-and-forget write per update (51 concurrent encrypts,
    // each retaining a copy of the growing record); coalescing must collapse
    // them into a single dirty flag — no new encrypts.
    for (let i = 1; i <= 50; i++) {
      store.update('x', (r) => {
        r.payload = `v${i}`
      })
    }
    await Promise.resolve()
    expect(encryptCalls()).toBe(1)

    // Releasing write #1 triggers exactly ONE trailing write with the latest
    // state — not 50.
    release()
    await flushTicks()
    expect(encryptCalls()).toBe(2)

    release()
    await store.flushPending()
    await flushTicks()
    expect(encryptCalls()).toBe(2)

    // The persisted record reflects the final update, not a stale one.
    const onDisk = await getAllDiagnosticRecords(STORE_REQUEST_HISTORY)
    expect(onDisk).toHaveLength(1)
    const decrypted = JSON.parse(
      await codec.decrypt(
        onDisk[0].encrypted,
        new TextEncoder().encode(`diagnostics:${STORE_REQUEST_HISTORY}:x`),
      ),
    )
    expect(decrypted.payload).toBe('v50')
  })
})

describe('createHybridStore — post-auth debounced writes (Journal ring)', () => {
  it('does not write to IDB before the debounce timer fires', async () => {
    const store = createHybridStore<JournalEvent>({
      storeName: STORE_JOURNAL,
      mirrorCapacity: 5,
      idbCapacity: 50,
      debounceMs: 1_000_000, // effectively "never" within the test
    })
    await store.installCodec(identityCodec())
    store.enqueue(ev({ id: 'a', capturedAt: 1 }))
    // Yield several macrotasks; the debounce timer is still armed.
    await new Promise((r) => setTimeout(r, 10))
    const before = await getAllDiagnosticRecords(STORE_JOURNAL)
    expect(before).toEqual([])
    // Explicit drain replaces the timer fire.
    await store.flushPending()
    const after = await getAllDiagnosticRecords(STORE_JOURNAL)
    expect(after.map((r) => r.id)).toEqual(['a'])
  })

  it('batches multiple enqueues into a single flush', async () => {
    const store = createHybridStore<JournalEvent>({
      storeName: STORE_JOURNAL,
      mirrorCapacity: 5,
      idbCapacity: 50,
      debounceMs: 5000,
    })
    await store.installCodec(identityCodec())
    store.enqueue(ev({ id: 'a', capturedAt: 1 }))
    store.enqueue(ev({ id: 'b', capturedAt: 2 }))
    store.enqueue(ev({ id: 'c', capturedAt: 3 }))
    await store.flushPending()
    const onDisk = await getAllDiagnosticRecords(STORE_JOURNAL)
    expect(onDisk.map((r) => r.id)).toEqual(['a', 'b', 'c'])
  })
})

describe('createHybridStore — reload survival', () => {
  it('a fresh store hydrates from IDB on installCodec', async () => {
    const seed = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    seed.enqueue(rec({ id: 'a', capturedAt: 1 }))
    seed.enqueue(rec({ id: 'b', capturedAt: 2 }))
    await seed.installCodec(identityCodec())
    await seed.flushPending()
    await new Promise((r) => setTimeout(r, 0))

    // New store instance, same backing store name — simulates a reload.
    const reloaded = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    expect(reloaded.snapshot()).toEqual([])
    await reloaded.installCodec(identityCodec())
    expect(reloaded.snapshot().map((r) => r.id)).toEqual(['a', 'b'])
  })

  it('IDB cap evicts oldest-first when the store grows past idbCapacity', async () => {
    const store = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 3,
      idbCapacity: 3,
    })
    await store.installCodec(identityCodec())
    for (let i = 0; i < 5; i++) {
      store.enqueue(rec({ id: `r${i}`, capturedAt: i }))
      await store.flushPending()
    }
    const onDisk = await getAllDiagnosticRecords(STORE_REQUEST_HISTORY)
    expect(onDisk.map((r) => r.id)).toEqual(['r2', 'r3', 'r4'])
  })
})

describe('createHybridStore — clear', () => {
  it('clear empties both memory and IDB; reload sees nothing', async () => {
    const store = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    await store.installCodec(identityCodec())
    store.enqueue(rec({ id: 'a', capturedAt: 1 }))
    store.enqueue(rec({ id: 'b', capturedAt: 2 }))
    await new Promise((r) => setTimeout(r, 0))

    store.clear()
    expect(store.snapshot()).toEqual([])
    // Allow the async IDB clear to drain.
    await new Promise((r) => setTimeout(r, 0))

    const onDisk = await getAllDiagnosticRecords(STORE_REQUEST_HISTORY)
    expect(onDisk).toEqual([])

    const reloaded = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    await reloaded.installCodec(identityCodec())
    expect(reloaded.snapshot()).toEqual([])
  })
})

describe('createHybridStore — removeWhere', () => {
  it('purges matches from the mirror and from IDB, including records the mirror evicted', async () => {
    const store = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 2,
      idbCapacity: 50,
    })
    await store.installCodec(identityCodec())
    store.enqueue(rec({ id: 'a', capturedAt: 1, payload: 'gone' }))
    store.enqueue(rec({ id: 'b', capturedAt: 2, payload: 'kept' }))
    store.enqueue(rec({ id: 'c', capturedAt: 3, payload: 'gone' }))
    store.enqueue(rec({ id: 'd', capturedAt: 4, payload: 'kept' }))
    await store.flushPending()
    // 'a' and 'b' are now IDB-only.
    expect(store.snapshot().map((r) => r.id)).toEqual(['c', 'd'])

    await store.removeWhere((r) => r.payload === 'gone')

    expect(store.snapshot().map((r) => r.id)).toEqual(['d'])
    const onDisk = await getAllDiagnosticRecords(STORE_REQUEST_HISTORY)
    expect(onDisk.map((r) => r.id)).toEqual(['b', 'd'])
  })

  it('a write still in flight does not resurrect a purged record', async () => {
    const store = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    await store.installCodec(identityCodec())
    // No flushPending: the per-event write is still running when the purge starts.
    store.enqueue(rec({ id: 'a', capturedAt: 1, payload: 'gone' }))
    await store.removeWhere((r) => r.payload === 'gone')
    await store.flushPending()

    expect(store.snapshot()).toEqual([])
    expect(await getAllDiagnosticRecords(STORE_REQUEST_HISTORY)).toEqual([])
  })

  it('without a codec only the mirror is purged', async () => {
    const store = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    store.enqueue(rec({ id: 'a', payload: 'gone' }))
    store.enqueue(rec({ id: 'b', payload: 'kept' }))
    await store.removeWhere((r) => r.payload === 'gone')
    expect(store.snapshot().map((r) => r.id)).toEqual(['b'])
  })
})

describe('createHybridStore — vault-lock mid-session', () => {
  it('dropCodec wipes the in-memory mirror but the IDB record survives', async () => {
    const store = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    await store.installCodec(identityCodec())
    store.enqueue(rec({ id: 'a', capturedAt: 1 }))
    await new Promise((r) => setTimeout(r, 0))

    store.dropCodec()
    expect(store.snapshot()).toEqual([])

    // Re-unlock — the IDB record is rehydrated into the mirror.
    await store.installCodec(identityCodec())
    expect(store.snapshot().map((r) => r.id)).toEqual(['a'])
  })
})

describe('createHybridStore — snapshot identity', () => {
  it('snapshot() === snapshot() between calls with no mutation', async () => {
    const store = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    store.enqueue(rec({ id: 'a', capturedAt: 1 }))
    const first = store.snapshot()
    const second = store.snapshot()
    expect(first).toBe(second)

    // Identity remains stable after install-without-flush-changes too.
    await store.installCodec(identityCodec())
    const third = store.snapshot()
    const fourth = store.snapshot()
    expect(third).toBe(fourth)
    expect(third).not.toBe(first) // hydration replaced the buffer reference
  })

  it('subscriber sees the cached snapshot reference', () => {
    const store = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    let captured: Rec[] | null = null
    store.subscribe((snap) => {
      captured = snap
    })
    store.enqueue(rec({ id: 'a', capturedAt: 1 }))
    expect(captured).not.toBeNull()
    expect(captured).toBe(store.snapshot())
  })
})

describe('createHybridStore — codec-failure tolerance', () => {
  it('records that fail to decrypt are skipped on hydrate without throwing', async () => {
    const codec = identityCodec()
    // Seed an unreadable record directly.
    const seed = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    seed.enqueue(rec({ id: 'good', capturedAt: 1 }))
    await seed.installCodec(codec)
    await new Promise((r) => setTimeout(r, 0))

    const brokenCodec: EncryptionCodec = {
      encrypt: codec.encrypt,
      decrypt: async () => {
        throw new Error('boom')
      },
    }
    const reloaded = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
      logger: { warn: () => {} },
    })
    await expect(reloaded.installCodec(brokenCodec)).resolves.toBeUndefined()
    expect(reloaded.snapshot()).toEqual([])
  })
})

// `decryptFromIDB` is skip-on-fail
// and only logs, so byte-intolerance here reads as an empty diagnostics ring
// rather than as an error.
describe('createHybridStore — legacy string-shaped ciphertext', () => {
  it('hydrates string-shaped records from IDB on installCodec', async () => {
    const seed = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    seed.enqueue(rec({ id: 'a', capturedAt: 1 }))
    seed.enqueue(rec({ id: 'b', capturedAt: 2 }))
    await seed.installCodec(identityCodec())
    await seed.flushPending()
    await new Promise((r) => setTimeout(r, 0))

    // Rewrite what is on disk into the shape every build before the flip
    // stored. identityCodec's legacy string is keyless base64 of the plaintext.
    const onDisk = await getAllDiagnosticRecords(STORE_REQUEST_HISTORY)
    expect(onDisk).toHaveLength(2)
    await putDiagnosticRecords(
      STORE_REQUEST_HISTORY,
      onDisk.map((r) => ({
        ...r,
        encrypted: asLegacyUtf8String(r.encrypted),
      })),
    )

    const reloaded = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    await reloaded.installCodec(identityCodec())
    expect(reloaded.snapshot().map((r) => r.id)).toEqual(['a', 'b'])
  })

  it('reads a string-shaped record sealed by the real AGE codec', async () => {
    const codec = await realDiagnosticsCodec()
    const store = createHybridStore<Rec>({
      storeName: STORE_JOURNAL,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    store.enqueue(rec({ id: 'age-1', capturedAt: 1 }))
    await store.installCodec(codec)
    await store.flushPending()
    await new Promise((r) => setTimeout(r, 0))

    const onDisk = await getAllDiagnosticRecords(STORE_JOURNAL)
    await putDiagnosticRecords(
      STORE_JOURNAL,
      onDisk.map((r) => ({ ...r, encrypted: asLegacyAgeString(r.encrypted) })),
    )

    const reloaded = createHybridStore<Rec>({
      storeName: STORE_JOURNAL,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    await reloaded.installCodec(codec)
    expect(reloaded.snapshot().map((r) => r.id)).toEqual(['age-1'])
  })
})

// PRE-EXISTING gap, not created by the byte-shape change — found while
// mutation-testing this file and pinned here because both consumers below live
// in this module and neither notices when the order goes.
//
// `getAllDiagnosticRecords` reads the `by-captured-at` index, and its
// capturedAt-ascending order is load-bearing prose in `idb-storage.ts` rather
// than an assertion: `pruneIDB` evicts `slice(0, len - idbCapacity)` as
// "oldest" and unlock-hydration takes `slice(len - mirrorCapacity)` as
// "newest". Swapping the index read for a plain `store.getAll()` — primary-key
// (id) order — passed 60 test files, after which the ring evicts and hydrates
// arbitrary records.
describe('diagnostics IDB ordering (consumed by prune + hydrate)', () => {
  // Ids deliberately sort the OPPOSITE way to capturedAt, so id-order and
  // capturedAt-order cannot be satisfied by the same result.
  const OUT_OF_ORDER = [
    { id: 'zzz', capturedAt: 1 },
    { id: 'mmm', capturedAt: 2 },
    { id: 'aaa', capturedAt: 3 },
  ]

  it('returns records capturedAt-ascending, not id-ascending', async () => {
    const store = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    await store.installCodec(identityCodec())
    for (const r of OUT_OF_ORDER) {
      store.enqueue(rec(r))
      await store.flushPending()
    }
    const onDisk = await getAllDiagnosticRecords(STORE_REQUEST_HISTORY)
    expect(onDisk.map((r) => r.id)).toEqual(['zzz', 'mmm', 'aaa'])
  })

  it('evicts the oldest capturedAt, not the lowest id', async () => {
    const store = createHybridStore<Rec>({
      storeName: STORE_JOURNAL,
      mirrorCapacity: 2,
      idbCapacity: 2,
    })
    await store.installCodec(identityCodec())
    for (const r of OUT_OF_ORDER) {
      store.enqueue(rec(r))
      await store.flushPending()
    }
    const onDisk = await getAllDiagnosticRecords(STORE_JOURNAL)
    // 'zzz' is the oldest and the highest id — under id-order it would survive
    // and 'aaa' would be evicted instead.
    expect(onDisk.map((r) => r.id)).toEqual(['mmm', 'aaa'])
  })
})

// The AAD is a persisted-format constant: it is used symmetrically by
// `encryptForIDB` and `decryptFromIDB`, so any round-trip test passes against
// a changed one while orphaning every diagnostics record already on disk. Both
// halves are asserted against a literal from outside — the store-name
// component is what `idb-storage.ts` says stops a record being lifted between
// stores, and the component ORDER is what stops it being rewritten harmlessly.
describe('diagnostics AAD (persisted-format constant)', () => {
  it('is diagnostics:{storeName}:{id}, in that order', () => {
    expect(new TextDecoder().decode(diagnosticsAAD(STORE_JOURNAL, 'abc'))).toBe(
      'diagnostics:journal:abc',
    )
    expect(new TextDecoder().decode(diagnosticsAAD(STORE_REQUEST_HISTORY, 'abc'))).toBe(
      'diagnostics:request-history:abc',
    )
  })

  // identityCodec ignores the AAD entirely, so this one has to run under the
  // real codec or it would pass against a call site that bound no AAD at all.
  it('binds the store name, so a record cannot be lifted between stores', async () => {
    const codec = await realDiagnosticsCodec()
    const source = createHybridStore<Rec>({
      storeName: STORE_REQUEST_HISTORY,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    await source.installCodec(codec)
    source.enqueue(rec({ id: 'lifted', capturedAt: 1 }))
    await source.flushPending()
    await new Promise((r) => setTimeout(r, 0))

    // The sealed record, moved verbatim into the OTHER store under the same id.
    const [sealed] = await getAllDiagnosticRecords(STORE_REQUEST_HISTORY)
    await putDiagnosticRecords(STORE_JOURNAL, [sealed])

    const journal = createHybridStore<Rec>({
      storeName: STORE_JOURNAL,
      mirrorCapacity: 5,
      idbCapacity: 50,
    })
    await journal.installCodec(codec)
    expect(journal.snapshot()).toEqual([])
  })
})
