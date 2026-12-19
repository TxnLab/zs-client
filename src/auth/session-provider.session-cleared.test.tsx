/* @vitest-environment jsdom */
import 'fake-indexeddb/auto'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { act, render } from '@testing-library/react'

import { SessionProvider, useSession } from './session-provider'
import { store } from '../state/store'
import { conversationCreated } from '../state/conversation/slice'

// Capture the activity tracker's onRevoke callback the provider registers.
let capturedOnRevoke: (() => Promise<void>) | null = null

const FAKE_PK = new Uint8Array(32).fill(0xab)
const FAKE_CRED = 'aa'

let clearCalls = 0
// Opt-in gate for the mock client.clear() so a test can freeze teardown
// mid-flight (after onCleared, before deleteSession/refreshAnyWarm) and
// inspect the committed intermediate state. See the flash regression test.
let gateClear = false
let releaseClear: (() => void) | null = null

vi.mock('./session-client', () => {
  class SessionClient {
    private onCleared?: () => void
    constructor(events?: { onTransport?: (m: string) => void; onCleared?: () => void }) {
      events?.onTransport?.('fallback')
      this.onCleared = events?.onCleared
    }
    async connect() {
      return 'fallback' as const
    }
    async status() {
      // Worker-warm reload simulation: returning a publicKey here drives
      // the mount-time pkSession matcher to adopt the FAKE_CRED record,
      // setting up the per-credential `clear()` path with a credentialId
      // to delete. Without this, clear() short-circuits (no active cred
      // to address) and the regression guard for the logout race would
      // pass vacuously.
      return { hasKey: true, loadedAt: 1, publicKey: FAKE_PK }
    }
    async load() {}
    async clear() {
      clearCalls += 1
      // Faithfully reproduce the real worker firing onCleared mid-clear,
      // which sets publicKey=null in the provider. This is the exact seam
      // the logout lock-panel flash regression lives in.
      this.onCleared?.()
      // Opt-in gate: the flash test freezes clear() HERE — after onCleared
      // flipped publicKey=null but BEFORE the caller runs deleteSession() +
      // refreshAnyWarm() — so React can commit and the test can inspect the
      // true mid-teardown state (the flash window). The real client.clear()
      // is an async worker round-trip, so this suspension is faithful, not
      // artificial. Non-gated callers (the other tests) resolve immediately.
      if (gateClear) {
        await new Promise<void>((resolve) => {
          releaseClear = resolve
        })
      }
    }
    async sign() {
      return new Uint8Array(64)
    }
    getMode() {
      return 'fallback' as const
    }
  }
  return {
    SessionClient,
    VaultRequestError: class extends Error {},
  }
})

vi.mock('./activity', () => ({
  createActivityTracker: (_ms: number, handlers: { onRevoke: () => Promise<void> }) => {
    capturedOnRevoke = handlers.onRevoke
    return {
      claimOwnership: () => {},
      releaseOwnership: () => {},
      setThresholdMs: () => {},
      stop: () => {},
    }
  },
}))

let deleteSessionCalls = 0
let getSessionCalls = 0
let isSessionLiveValue = true
let updateSelectedModelCalls = 0
// Mutable on-disk record set so deleteSession() genuinely removes the record
// and the trailing refreshAnyWarm() reflects single-profile teardown
// (hasAnyWarmRecord → false). A no-op deleteSession would leave the record on
// "disk", making refreshAnyWarm() restore hasAnyWarmRecord=true at the end —
// which is the *multi-profile* case, not the single-profile logout the flash
// guard exercises. Reset in beforeEach.
const SEED_RECORD = {
  key: FAKE_CRED,
  ciphertext: new Uint8Array(0),
  nonce: new Uint8Array(0),
  aad: new Uint8Array(0),
  pkSession: FAKE_PK,
  createdAt: 0,
  lastActivityAt: 0,
}
let sessionRecords: Array<typeof SEED_RECORD> = [SEED_RECORD]
// Opt-in gate for getSession() so a test can hold a refreshWarmRecord() read in
// flight across a disarm and resolve it with a distinct "stale" record.
let gateGetSession = false
let releaseGetSession: (() => void) | null = null
const STALE_RECORD = { ...SEED_RECORD, selectedModelId: 'STALE' }
vi.mock('./idb', () => ({
  getSession: async (_credentialId: string) => {
    getSessionCalls += 1
    if (gateGetSession) {
      return new Promise((resolve) => {
        releaseGetSession = () => resolve(STALE_RECORD)
      })
    }
    return null
  },
  // Match against FAKE_PK so the mount-time matcher adopts FAKE_CRED.
  getAllSessionRecords: async () => sessionRecords,
  putSession: async (_credentialId: string) => {},
  deleteSession: async (credentialId: string) => {
    deleteSessionCalls += 1
    sessionRecords = sessionRecords.filter((r) => r.key !== credentialId)
  },
  updateSelectedModel: async (_credentialId: string) => {
    updateSelectedModelCalls += 1
  },
  armSessionWriters: () => {
    isSessionLiveValue = true
  },
  disarmSessionWriters: () => {
    isSessionLiveValue = false
  },
  isSessionLive: () => isSessionLiveValue,
}))

vi.mock('./sign-submit', () => ({
  addressFromPublicKey: () => 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ',
  ensureSessionFunded: async () => ({ state: 'noop' }),
}))

let captured: ReturnType<typeof useSession> | null = null
function CaptureSession() {
  captured = useSession()
  return null
}

async function settleEffects() {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve()
  })
}

describe('SessionProvider — sessionCleared dispatch', () => {
  beforeEach(() => {
    capturedOnRevoke = null
    clearCalls = 0
    deleteSessionCalls = 0
    getSessionCalls = 0
    updateSelectedModelCalls = 0
    isSessionLiveValue = true
    captured = null
    gateClear = false
    releaseClear = null
    gateGetSession = false
    releaseGetSession = null
    sessionRecords = [SEED_RECORD]
    // Reset slice between tests via the action under test (idempotent).
    store.dispatch({ type: 'conversation/sessionCleared', meta: { fromBroadcast: false } })
  })

  afterEach(() => {
    void FAKE_PK
  })

  it('clear() dispatches sessionCleared so slice cleartext is wiped', async () => {
    render(
      <SessionProvider>
        <CaptureSession />
      </SessionProvider>,
    )
    await settleEffects()

    // Seed the slice as if the user had a conversation in memory.
    const seedAction = store.dispatch(conversationCreated())
    const seededId = (seedAction as ReturnType<typeof conversationCreated>).payload.id
    expect(store.getState().conversation.currentConversationId).toBe(seededId)

    expect(captured).not.toBeNull()
    await act(async () => {
      await captured!.clear()
    })

    expect(clearCalls).toBe(1)
    expect(deleteSessionCalls).toBeGreaterThanOrEqual(1)
    expect(store.getState().conversation.currentConversationId).toBeNull()
    expect(Object.keys(store.getState().conversation.conversations.entities)).toHaveLength(0)
  })

  it('setSelectedModel bails (no IDB read, no React-state repopulation) when the latch is disarmed', async () => {
    // Regression for the post-clear React-state divergence: after
    // clear() runs disarmSessionWriters() + setWarmRecord(null), a
    // late-firing chat-view auto-pick effect would call setSelectedModel
    // → updateSelectedModel (correctly bailed by idb.ts) → refreshWarm
    // (NOT gated, racy with deleteSession), which could re-populate
    // React `warmRecord` from a stale on-disk read and make the login
    // surface route to warmStart() instead of coldStart() after logout.
    render(
      <SessionProvider>
        <CaptureSession />
      </SessionProvider>,
    )
    await settleEffects()
    expect(captured).not.toBeNull()

    // Simulate the post-clear seam: latch disarmed.
    isSessionLiveValue = false

    const getSessionCallsBefore = getSessionCalls
    await act(async () => {
      await captured!.setSelectedModel({ operatorId: 7n, modelId: 'm-y' })
    })

    expect(updateSelectedModelCalls).toBe(0)
    // The critical assertion: no IDB read happened, so React `warmRecord`
    // cannot be re-populated from a stale on-disk record.
    expect(getSessionCalls).toBe(getSessionCallsBefore)
  })

  it('onRevoke (inactivity watchdog) dispatches sessionCleared but preserves the IDB warm record', async () => {
    render(
      <SessionProvider>
        <CaptureSession />
      </SessionProvider>,
    )
    await settleEffects()

    expect(capturedOnRevoke).not.toBeNull()

    const seedAction = store.dispatch(conversationCreated())
    const seededId = (seedAction as ReturnType<typeof conversationCreated>).payload.id
    expect(store.getState().conversation.currentConversationId).toBe(seededId)

    await act(async () => {
      await capturedOnRevoke!()
    })

    expect(clearCalls).toBe(1)
    // Lock-by-default posture: the watchdog must not delete the IDB
    // warm record.
    expect(deleteSessionCalls).toBe(0)
    expect(store.getState().conversation.currentConversationId).toBeNull()
    expect(Object.keys(store.getState().conversation.conversations.entities)).toHaveLength(0)
  })

  it('clear() does not expose (publicKey=null, hasWarmRecord=true) mid-teardown — no lock-panel flash window', async () => {
    // Regression for the logout lock-screen flash. During clear(),
    // client.clear()'s onCleared flips publicKey=null mid-flight; the combined `hasWarmRecord`
    // (warmRecord !== null || hasAnyWarmRecord) must already read false at
    // that moment, or chat-view's `lockNeeded` branch flashes the lock panel.
    render(
      <SessionProvider>
        <CaptureSession />
      </SessionProvider>,
    )
    await settleEffects()
    expect(captured).not.toBeNull()
    // Sanity: mounted warm + loaded (the state we tear down from).
    expect(captured!.publicKey).not.toBeNull()
    expect(captured!.hasWarmRecord).toBe(true)

    // Freeze clear() at the post-onCleared seam so React commits the true
    // mid-teardown state before deleteSession()/refreshAnyWarm() run.
    gateClear = true
    let clearPromise: Promise<void>
    await act(async () => {
      clearPromise = captured!.clear()
      // Let onCleared's setPublicKey(null) (and the synchronous warm-flag
      // drops) flush to a committed render while clear() is suspended.
      await Promise.resolve()
    })

    // The flash window: publicKey is null, so hasWarmRecord MUST be false —
    // otherwise the lock panel paints during logout.
    expect(captured!.publicKey).toBeNull()
    expect(captured!.hasWarmRecord).toBe(false)

    // Let teardown finish cleanly.
    releaseClear!()
    await act(async () => {
      await clearPromise
    })
    expect(deleteSessionCalls).toBeGreaterThanOrEqual(1)
  })

  it('onRevoke lock posture settles to (publicKey=null, hasWarmRecord=true) — the lock panel is meant to appear', async () => {
    // Positive control pinning the distinction between the two paths: the
    // inactivity watchdog's default 'lock' posture keeps the warm record, so
    // (null, true) — the lock panel — is the intended resting state. A future
    // change must not "fix" the logout flash by suppressing this legitimate
    // lock.
    render(
      <SessionProvider>
        <CaptureSession />
      </SessionProvider>,
    )
    await settleEffects()
    expect(capturedOnRevoke).not.toBeNull()

    await act(async () => {
      await capturedOnRevoke!()
    })

    // The IDB warm record is preserved (lock, not logout)...
    expect(deleteSessionCalls).toBe(0)
    // ...so the warm-but-locked state IS reached: the lock panel should show.
    expect(captured!.publicKey).toBeNull()
    expect(captured!.hasWarmRecord).toBe(true)
  })

  it('refreshWarmRecord bails when writers are disarmed mid getSession() — no stale warmRecord flip (logout lock-card flicker)', async () => {
    // Regression for the rare logout flicker: setSelectedModel (the chat-view
    // cold-start auto-pick) passes its isSessionLive() guards, then
    // refreshWarmRecord()'s getSession() read is still in flight when a logout
    // disarms the writers. Before the guard, that stale pre-delete record
    // resolved and re-populated `warmRecord`, flipping `hasWarmRecord` back
    // true after logout and briefly remounting <SessionLockPanel> on /chat
    // before the redirect to / settled. refreshWarmRecord must bail on a
    // disarmed (or profile-switched) resolution.
    render(
      <SessionProvider>
        <CaptureSession />
      </SessionProvider>,
    )
    await settleEffects()
    expect(captured).not.toBeNull()
    // Mount adopted FAKE_CRED + seeded warmRecord; the seed carries no
    // selectedModelId, so a later 'STALE' value can only come from the
    // racy getSession() resolution.
    expect(captured!.warmRecord?.selectedModelId ?? null).toBeNull()

    gateGetSession = true
    let pending: Promise<void>
    await act(async () => {
      // Live: passes setSelectedModel's guards → updateSelectedModel →
      // refreshWarmRecord → getSession (gated, suspended in flight).
      pending = captured!.setSelectedModel({ operatorId: 1n, modelId: 'm' })
      for (let i = 0; i < 6; i++) await Promise.resolve()
    })
    expect(getSessionCalls).toBeGreaterThan(0)

    // A logout disarms the writers while getSession() is still suspended.
    isSessionLiveValue = false
    await act(async () => {
      releaseGetSession!()
      await pending
    })

    // The stale record must NOT have been written into warmRecord.
    expect(captured!.warmRecord?.selectedModelId ?? null).toBeNull()
  })
})
