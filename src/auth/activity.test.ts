import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const idb = vi.hoisted(() => ({
  getSession: vi.fn(),
  updateLastActivity: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('./idb', () => idb)

import { createActivityTracker } from './activity'

class FakeBroadcastChannel {
  static instances: FakeBroadcastChannel[] = []

  onmessage: ((event: MessageEvent) => void) | null = null
  postMessage = vi.fn()
  close = vi.fn()

  constructor() {
    FakeBroadcastChannel.instances.push(this)
  }

  receive(data: unknown) {
    this.onmessage?.(new MessageEvent('message', { data }))
  }
}

describe('activity revoke latch', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)
    FakeBroadcastChannel.instances = []
    idb.getSession.mockResolvedValue({ lastActivityAt: 0 })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('revokes once and stays terminal — activity alone does not re-arm', async () => {
    const onRevoke = vi.fn().mockResolvedValue(undefined)
    const tracker = createActivityTracker(500, { onRevoke })
    tracker.claimOwnership('credential')

    await vi.advanceTimersByTimeAsync(1_001)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(onRevoke).toHaveBeenCalledTimes(1)

    // Under the default 'lock' posture the revoke leaves ownership and the
    // credential bound, and these listeners stay attached — so typing on the
    // lock panel reaches recordActivity. It must not schedule a second
    // teardown of the session that is already locked.
    tracker.recordActivity()
    await vi.advanceTimersByTimeAsync(1_001)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(onRevoke).toHaveBeenCalledTimes(1)
    tracker.stop()
  })

  it('re-arms when a session claims ownership again', async () => {
    const onRevoke = vi.fn().mockResolvedValue(undefined)
    const tracker = createActivityTracker(500, { onRevoke })
    tracker.claimOwnership('credential')
    await vi.advanceTimersByTimeAsync(1_001)
    expect(onRevoke).toHaveBeenCalledTimes(1)

    tracker.releaseOwnership()
    tracker.claimOwnership('credential')
    await vi.advanceTimersByTimeAsync(1_001)
    expect(onRevoke).toHaveBeenCalledTimes(2)
    tracker.stop()
  })

  it('re-arms when broadcast ownership returns after a peer releases it', async () => {
    const onRevoke = vi.fn().mockResolvedValue(undefined)
    const tracker = createActivityTracker(500, { onRevoke })
    const channel = FakeBroadcastChannel.instances[0]
    tracker.claimOwnership('credential')
    await vi.advanceTimersByTimeAsync(1_001)
    expect(onRevoke).toHaveBeenCalledTimes(1)

    channel.receive({ type: 'claim', tabId: 'peer' })
    expect(tracker.isOwner()).toBe(false)
    channel.receive({ type: 'release', tabId: 'peer' })
    expect(tracker.isOwner()).toBe(true)

    await vi.advanceTimersByTimeAsync(1_001)
    expect(onRevoke).toHaveBeenCalledTimes(2)
    tracker.stop()
  })

  it('watching a credential claims nothing, and it is the one watched once ownership arrives', async () => {
    const onRevoke = vi.fn().mockResolvedValue(undefined)
    const tracker = createActivityTracker(500, { onRevoke })
    const channel = FakeBroadcastChannel.instances[0]

    // A tab that picked up a session another tab loaded. That tab owns the
    // watchdog; a claim from here would take it and stop its activity counting.
    tracker.watchCredential('credential')
    expect(tracker.isOwner()).toBe(false)
    expect(channel.postMessage).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(onRevoke).not.toHaveBeenCalled()

    // The owner closes. Ownership comes here, and the watchdog needs a
    // credential to read: with none bound it would never lock this session.
    channel.receive({ type: 'release', tabId: 'peer' })
    expect(tracker.isOwner()).toBe(true)
    await vi.advanceTimersByTimeAsync(1_001)
    expect(idb.getSession).toHaveBeenCalledWith('credential')
    expect(onRevoke).toHaveBeenCalledTimes(1)
    tracker.stop()
  })

  it('a tab that owns the watchdog with nothing bound starts watching once a credential is', async () => {
    const onRevoke = vi.fn().mockResolvedValue(undefined)
    const tracker = createActivityTracker(500, { onRevoke })
    const channel = FakeBroadcastChannel.instances[0]

    // A signed-out tab inherits ownership when the owner closes.
    channel.receive({ type: 'release', tabId: 'peer' })
    expect(tracker.isOwner()).toBe(true)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(idb.getSession).not.toHaveBeenCalled()

    tracker.watchCredential('credential')
    await vi.advanceTimersByTimeAsync(1_001)
    expect(onRevoke).toHaveBeenCalledTimes(1)
    tracker.stop()
  })

  it('watching a credential does not re-arm a tab that already revoked', async () => {
    const onRevoke = vi.fn().mockResolvedValue(undefined)
    const tracker = createActivityTracker(500, { onRevoke })
    tracker.claimOwnership('credential')
    await vi.advanceTimersByTimeAsync(1_001)
    expect(onRevoke).toHaveBeenCalledTimes(1)

    // Another tab unlocks a second passkey and this one follows it. This tab
    // is still the owner until that tab's claim arrives, and its own clock is
    // as idle as it was: re-armed, it would lock the session just unlocked.
    tracker.watchCredential('other')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(onRevoke).toHaveBeenCalledTimes(1)
    tracker.stop()
  })

  it('latches before the IDB read so overlapping ticks cannot revoke twice', async () => {
    let resolveRead!: (record: { lastActivityAt: number }) => void
    idb.getSession.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve
        }),
    )
    const onRevoke = vi.fn().mockResolvedValue(undefined)
    const tracker = createActivityTracker(500, { onRevoke })
    tracker.claimOwnership('credential')

    vi.advanceTimersByTime(3_001)
    expect(idb.getSession).toHaveBeenCalledTimes(1)

    resolveRead({ lastActivityAt: 0 })
    await vi.advanceTimersByTimeAsync(0)
    expect(onRevoke).toHaveBeenCalledTimes(1)
    tracker.stop()
  })

  it('does not revoke from a tick already in flight when stop() lands', async () => {
    let resolveRead!: (record: { lastActivityAt: number }) => void
    idb.getSession.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve
        }),
    )
    const onRevoke = vi.fn().mockResolvedValue(undefined)
    const tracker = createActivityTracker(500, { onRevoke })
    tracker.claimOwnership('credential')

    vi.advanceTimersByTime(1_001)
    expect(idb.getSession).toHaveBeenCalledTimes(1)

    // clearInterval cannot recall a tick that is already awaiting IDB; the
    // epoch bump is what stops it firing into a torn-down provider.
    tracker.stop()
    resolveRead({ lastActivityAt: 0 })
    await vi.advanceTimersByTimeAsync(0)
    expect(onRevoke).not.toHaveBeenCalled()
  })

  it('does not revoke from a tick that straddles a peer claim/release handoff', async () => {
    let resolveRead!: (record: { lastActivityAt: number }) => void
    idb.getSession.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve
        }),
    )
    const onRevoke = vi.fn().mockResolvedValue(undefined)
    const tracker = createActivityTracker(500, { onRevoke })
    const channel = FakeBroadcastChannel.instances[0]
    tracker.claimOwnership('credential')

    vi.advanceTimersByTime(1_001)
    expect(idb.getSession).toHaveBeenCalledTimes(1)

    // Ownership leaves and comes back while the read is outstanding: `owner` is
    // true again by the time the tick resumes, so only the epoch distinguishes
    // the pre-handoff read from a current one. The peer may have loaded a fresh
    // key in between.
    channel.receive({ type: 'claim', tabId: 'peer' })
    channel.receive({ type: 'release', tabId: 'peer' })
    expect(tracker.isOwner()).toBe(true)

    resolveRead({ lastActivityAt: 0 })
    await vi.advanceTimersByTimeAsync(0)
    expect(onRevoke).not.toHaveBeenCalled()
    tracker.stop()
  })

  it('does not overwrite a re-claim performed during revoke teardown', async () => {
    const trackerRef: { current: ReturnType<typeof createActivityTracker> | null } = {
      current: null,
    }
    const onRevoke = vi.fn(async () => {
      trackerRef.current!.releaseOwnership()
      trackerRef.current!.claimOwnership('credential')
    })
    const tracker = createActivityTracker(500, { onRevoke })
    trackerRef.current = tracker
    tracker.claimOwnership('credential')

    await vi.advanceTimersByTimeAsync(1_001)
    await vi.advanceTimersByTimeAsync(1_001)
    expect(onRevoke).toHaveBeenCalledTimes(2)
    tracker.stop()
  })
})
