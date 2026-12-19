import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { writeKeyedSetting } from '../../auth/keyed-localstorage'
import { writePubSideSelection } from '../../auth/pub-side-persist'
import { markOnboardingPending } from '../onboarding-storage'
import { setReasoningEffort } from '../../stream/reasoning-effort'
import { setTemperature, setTopP } from '../../stream/text-generation-params'
import { WEB_SEARCH_STORAGE_KEY } from '../../stream/web-search-toggle'

const CID = 'aabbccdd'
const OTHER_CID = '11223344'

/** Names algod-independent: whatever the wipe asked indexedDB to delete. */
let deleteRequests: string[] = []
/** DB names whose delete should report `blocked` instead of `success`. */
let blockedDbs = new Set<string>()
/** DB names whose delete should error. */
let erroringDbs = new Set<string>()

const realDeleteDatabase = indexedDB.deleteDatabase.bind(indexedDB)

/**
 * A stand-in `IDBOpenDBRequest` that fires exactly one of success / blocked /
 * error on a macro task, so each branch of the wipe's promise wrapper is
 * exercised. fake-indexeddb always succeeds immediately, and the real object's
 * handler properties can't be re-pointed after the fact.
 */
function fakeDeleteRequest(outcome: 'success' | 'blocked' | 'error'): IDBOpenDBRequest {
  const req = {
    onsuccess: null as ((ev: Event) => void) | null,
    onerror: null as ((ev: Event) => void) | null,
    onblocked: null as ((ev: Event) => void) | null,
    error: outcome === 'error' ? new Error('delete failed') : null,
  }
  setTimeout(() => {
    if (outcome === 'success') req.onsuccess?.(new Event('success'))
    else if (outcome === 'blocked') req.onblocked?.(new Event('blocked'))
    else req.onerror?.(new Event('error'))
  }, 0)
  return req as unknown as IDBOpenDBRequest
}

/**
 * Seed every account-scoped localStorage key through its REAL setter. Hardcoded
 * key strings in the wipe would otherwise drift silently from the modules that
 * own them; going through the setters means a renamed key breaks this test.
 */
function seedProfileKeys(cid: string): void {
  markOnboardingPending(cid)
  setReasoningEffort('high', cid)
  setTemperature(0.7, cid)
  setTopP(0.9, cid)
  writeKeyedSetting(WEB_SEARCH_STORAGE_KEY, '1', cid)
  writePubSideSelection(cid, {
    operatorId: 7n,
    modelId: 'some/model',
    autoMode: false,
    requireTee: false,
  })
  // No exported setter — the ciphertext is written by the display-name module
  // against the ACTIVE credential, which isn't installed under test.
  localStorage.setItem(`hayai:displayNameEnc:${cid}`, 'ciphertext')
}

beforeEach(() => {
  deleteRequests = []
  blockedDbs = new Set()
  erroringDbs = new Set()
  localStorage.clear()

  vi.spyOn(indexedDB, 'deleteDatabase').mockImplementation((name: string) => {
    deleteRequests.push(name)
    // `blocked` models a live tab still holding the connection open — the LIKELY
    // path for the diagnostics / RAG / user-prompt DBs, which cache an open
    // handle at module scope.
    if (blockedDbs.has(name)) return fakeDeleteRequest('blocked')
    if (erroringDbs.has(name)) return fakeDeleteRequest('error')
    return realDeleteDatabase(name)
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('wipeAccountLocalData — IndexedDB', () => {
  it('deletes exactly the five per-credential databases, each exactly once', async () => {
    const { wipeAccountLocalData } = await import('./close-test-account-wipe')
    await wipeAccountLocalData(CID)
    // `zs-mirror` arrives via `discardSourceLocalData`, not via this
    // module's own prefix list — asserting the exact multiset (rather than a
    // set) is what catches it being deleted twice if both paths claim it.
    expect(deleteRequests.sort()).toEqual(
      [
        `hayai-client-${CID}`,
        `hayai-diagnostics-${CID}`,
        `zs-mirror-${CID}`,
        `hayai-rag-${CID}`,
        `hayai-userprompt-${CID}`,
      ].sort(),
    )
  })

  // Connector state arrives via `discardSourceLocalData` (the account move's
  // discard), behind the build flag: sealed vendor tokens and the encrypted
  // local-folder index, by exact name, once each.
  it('with connectors built in, also deletes both connector databases, each exactly once', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    try {
      const { wipeAccountLocalData } = await import('./close-test-account-wipe')
      await wipeAccountLocalData(CID)
      expect(deleteRequests.sort()).toEqual(
        [
          `hayai-client-${CID}`,
          `hayai-diagnostics-${CID}`,
          `zs-mirror-${CID}`,
          `hayai-rag-${CID}`,
          `hayai-userprompt-${CID}`,
          `zs-connectors-${CID}`,
          `zs-folder-index-${CID}`,
        ].sort(),
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('never deletes the shared prf-session-key database (other profiles live there)', async () => {
    const { wipeAccountLocalData } = await import('./close-test-account-wipe')
    await wipeAccountLocalData(CID)
    expect(deleteRequests).not.toContain('prf-session-key')
  })

  it('never touches the legacy unprefixed databases or another profile', async () => {
    const { wipeAccountLocalData } = await import('./close-test-account-wipe')
    await wipeAccountLocalData(CID)
    expect(deleteRequests).not.toContain('hayai-client')
    expect(deleteRequests).not.toContain('hayai-diagnostics')
    expect(deleteRequests.some((n) => n.includes(OTHER_CID))).toBe(false)
  })

  it('reports a blocked delete and still deletes the rest', async () => {
    blockedDbs.add(`hayai-rag-${CID}`)
    const { wipeAccountLocalData } = await import('./close-test-account-wipe')
    const summary = await wipeAccountLocalData(CID)
    expect(summary.dbsBlockedOrFailed).toContain(`hayai-rag-${CID}`)
    expect(summary.dbsDeleted).toContain(`hayai-diagnostics-${CID}`)
    expect(summary.dbsDeleted).toContain(`hayai-userprompt-${CID}`)
  })

  it('reports a failed delete without throwing', async () => {
    erroringDbs.add(`hayai-userprompt-${CID}`)
    const { wipeAccountLocalData } = await import('./close-test-account-wipe')
    const summary = await wipeAccountLocalData(CID)
    expect(summary.dbsBlockedOrFailed).toContain(`hayai-userprompt-${CID}`)
  })
})

describe('wipeAccountLocalData — localStorage', () => {
  it('leaves nothing keyed to this credentialId behind', async () => {
    seedProfileKeys(CID)
    const seeded = Object.keys(localStorage).filter((k) => k.includes(CID))
    // Guard the guard: if the setters stopped keying by credentialId this test
    // would pass vacuously.
    expect(seeded.length).toBeGreaterThanOrEqual(7)

    const { wipeAccountLocalData } = await import('./close-test-account-wipe')
    await wipeAccountLocalData(CID)

    expect(Object.keys(localStorage).filter((k) => k.includes(CID))).toEqual([])
  })

  it('leaves another profile’s settings alone', async () => {
    seedProfileKeys(CID)
    seedProfileKeys(OTHER_CID)
    const { wipeAccountLocalData } = await import('./close-test-account-wipe')
    await wipeAccountLocalData(CID)
    const survivors = Object.keys(localStorage).filter((k) => k.includes(OTHER_CID))
    expect(survivors.length).toBeGreaterThanOrEqual(7)
  })

  it('leaves device-wide settings alone', async () => {
    // Explicitly out of scope per settings-rekey: these describe the device, not
    // the account.
    localStorage.setItem('hayai:theme', 'dark')
    localStorage.setItem('hayai:diagnostics-discoverability', '1')
    localStorage.setItem('hayai:model-picker:favorites:v1', '["a"]')
    const { wipeAccountLocalData } = await import('./close-test-account-wipe')
    await wipeAccountLocalData(CID)
    expect(localStorage.getItem('hayai:theme')).toBe('dark')
    expect(localStorage.getItem('hayai:diagnostics-discoverability')).toBe('1')
    expect(localStorage.getItem('hayai:model-picker:favorites:v1')).toBe('["a"]')
  })
})

describe('wipeAccountLocalData — resilience', () => {
  it('never throws when every storage operation fails', async () => {
    vi.spyOn(indexedDB, 'deleteDatabase').mockImplementation(() => {
      throw new Error('idb unavailable')
    })
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('localStorage disabled')
    })
    const { wipeAccountLocalData } = await import('./close-test-account-wipe')
    await expect(wipeAccountLocalData(CID)).resolves.toBeDefined()
  })
})
