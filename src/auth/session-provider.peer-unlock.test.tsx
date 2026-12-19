/* @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'

import { SessionProvider, useSession } from './session-provider'

// What a tab does when another tab unlocks. The announcement carries a public
// key and nothing else, and a key shown without its credential leaves the
// HydrationGate rendering nothing: no credential, no content codec. The
// worker, IDB, WebAuthn and crypto are mocked; the provider is real.

const PK_A = new Uint8Array(32).fill(0xaa)
const PK_B = new Uint8Array(32).fill(0xbb)

function record(key: string, pk: Uint8Array) {
  return {
    key,
    ciphertext: new Uint8Array(0),
    nonce: new Uint8Array(0),
    aad: new Uint8Array(0),
    pkSession: pk,
    createdAt: 0,
    lastActivityAt: 0,
  }
}

// --- worker ---------------------------------------------------------------
interface Events {
  onLoaded?: (pk: Uint8Array, loadedAt: number) => void
  onCleared?: () => void
}
let workerKey: Uint8Array | null = null
let events: Events = {}
// Held open by a test that needs to look at the tab while its own load is
// still in the worker.
let loadGate: Promise<void> | null = null
// Held open to stand in the gap between this tab asking for a load and the
// worker announcing it.
let announceGate: Promise<void> | null = null
vi.mock('./session-client', () => {
  class SessionClient {
    constructor(e?: Events) {
      events = e ?? {}
    }
    async connect() {
      return 'shared' as const
    }
    async status() {
      if (statusGate) await statusGate
      if (statusThrows) throw new Error('worker boom')
      return workerKey
        ? { hasKey: true, loadedAt: 1, publicKey: workerKey }
        : { hasKey: false, loadedAt: null, publicKey: null }
    }
    // As the worker does: it announces the load to every tab, the loading one
    // included, before it answers the request.
    async load(_rootKey: Uint8Array, pk: Uint8Array) {
      if (announceGate) await announceGate
      workerKey = pk
      // A copy: the client decodes a fresh array for each announcement.
      events.onLoaded?.(new Uint8Array(pk), 1)
      if (loadGate) await loadGate
    }
    async clear() {
      workerKey = null
      events.onCleared?.()
    }
    async sign() {
      return new Uint8Array(64)
    }
  }
  return { SessionClient, VaultRequestError: class extends Error {} }
})

// --- IDB warm records -----------------------------------------------------
let records: ReturnType<typeof record>[] = []
// Held open by a test that changes the world while the lookup is in flight.
let recordsGate: Promise<void> | null = null
// One gate per read, in call order, for a test that lands two reads out of order.
let recordsGates: Promise<void>[] = []
let recordsThrow = false
let statusThrows = false
// Held open to make the worker's answer arrive after this tab has moved on.
let statusGate: Promise<void> | null = null
let recordsReads = 0
// The per-tab writer latch (./idb): a logout disarms it, an unlock re-arms it.
let writersLive = true
vi.mock('./idb', () => ({
  getSession: async (cid: string) => records.find((r) => r.key === cid) ?? null,
  getAllSessionRecords: async () => {
    recordsReads++
    // What was on disk when the read ran, however late it is delivered.
    const read = records
    const own = recordsGates.shift()
    if (own) await own
    else if (recordsGate) await recordsGate
    if (recordsThrow) throw new Error('idb boom')
    return read
  },
  putSession: async (cid: string, rec: Omit<ReturnType<typeof record>, 'key'>) => {
    records = [...records.filter((r) => r.key !== cid), { key: cid, ...rec }]
  },
  deleteSession: async (cid: string) => {
    records = records.filter((r) => r.key !== cid)
  },
  updateSelectedModel: async () => {},
  armSessionWriters: () => {
    writersLive = true
  },
  disarmSessionWriters: () => {
    writersLive = false
  },
  isSessionLive: () => writersLive,
}))

// --- passkey + crypto -----------------------------------------------------
vi.mock('./webauthn', () => ({
  authenticate: async () => ({ credentialId: 'A', prfOutput: new Uint8Array(32) }),
  register: async () => ({ credentialId: 'A', prfEnabled: true }),
}))
vi.mock('./crypto', () => ({
  deriveWrapKey: async () => ({}),
  wrapKeyFingerprint: async () => 'fp',
  deriveSessionMaterial: async () => ({ rootKey: new Uint8Array(32), publicKey: PK_A }),
  encryptSecret: async () => ({
    ciphertext: new Uint8Array(0),
    nonce: new Uint8Array(0),
    aad: new Uint8Array(0),
  }),
  decryptSecret: async () => new Uint8Array(32),
}))
vi.mock('./sign-submit', () => ({
  addressFromPublicKey: () => 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ',
  ensureSessionFunded: async () => ({ state: 'noop' }),
}))

// --- boot probes + watchdog -----------------------------------------------
vi.mock('../persistence/device-account-probe', () => ({
  probeDeviceConversationActivity: async () => false,
}))
vi.mock('./inactivity-posture', () => ({ getInactivityPosture: () => 'lock' as const }))

const tracker = {
  claimOwnership: vi.fn(),
  watchCredential: vi.fn(),
  releaseOwnership: vi.fn(),
  setThresholdMs: vi.fn(),
  stop: vi.fn(),
}
let onRevoke: (() => Promise<void>) | null = null
vi.mock('./activity', () => ({
  createActivityTracker: (_ms: number, handlers: { onRevoke: () => Promise<void> }) => {
    onRevoke = handlers.onRevoke
    return tracker
  },
}))

vi.mock('../router/lifecycle', () => ({
  ensureRouterWarm: () => {},
  terminateRouterWorker: () => {},
}))

// --- harness --------------------------------------------------------------
let session: ReturnType<typeof useSession> | null = null
// Every (credential, key) pair a consumer was rendered with.
let rendered: string[] = []
function Capture() {
  session = useSession()
  rendered.push(`${session.credentialId ?? '-'}/${session.publicKey?.[0].toString(16) ?? '-'}`)
  return null
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve()
  })
}

async function boot() {
  const view = render(
    <SessionProvider inactivityThresholdMs={60_000}>
      <Capture />
    </SessionProvider>,
  )
  await settle()
  expect(session!.ready).toBe(true)
  return view
}

/** Another tab loads `pk` into the shared worker, which tells this tab. */
async function peerLoads(pk: Uint8Array) {
  workerKey = pk
  await act(async () => {
    // A copy, as the client decodes a fresh array for each announcement.
    events.onLoaded?.(new Uint8Array(pk), 1)
  })
}

function gate() {
  let open!: () => void
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

describe('SessionProvider: a session another tab unlocked', () => {
  beforeEach(() => {
    workerKey = null
    events = {}
    loadGate = null
    announceGate = null
    records = []
    recordsGate = null
    recordsGates = []
    recordsThrow = false
    statusThrows = false
    statusGate = null
    recordsReads = 0
    onRevoke = null
    session = null
    rendered = []
    writersLive = true
    vi.clearAllMocks()
  })

  it('a locked tab takes the key and the credential whose saved record holds it', async () => {
    records = [record('A', PK_A), record('B', PK_B)]
    await boot()
    expect(session!.credentialId).toBeNull()
    expect(session!.hasWarmRecord).toBe(true)

    await peerLoads(PK_B)
    await settle()

    expect(session!.publicKey).toEqual(PK_B)
    expect(session!.credentialId).toBe('B')
  })

  it('a signed-out tab takes them too, from the record the other tab just wrote', async () => {
    await boot()
    expect(session!.hasWarmRecord).toBe(false)

    records = [record('A', PK_A)]
    await peerLoads(PK_A)
    await settle()

    expect(session!.publicKey).toEqual(PK_A)
    expect(session!.credentialId).toBe('A')
    expect(session!.hasWarmRecord).toBe(true)
  })

  it('never shows the key before its credential', async () => {
    // The pair a consumer must not see: with a key and no credential the
    // content codec is never built, and the page renders nothing.
    records = [record('A', PK_A)]
    await boot()
    const held = gate()
    recordsGate = held.promise
    await peerLoads(PK_A)
    await settle()
    expect(session!.publicKey).toBeNull()

    held.open()
    await settle()
    expect(rendered).toContain('A/aa')
    expect(rendered).not.toContain('-/aa')
  })

  it('binds the credential to the watchdog without taking it from the tab that unlocked', async () => {
    records = [record('A', PK_A)]
    await boot()
    await peerLoads(PK_A)
    await settle()

    expect(tracker.watchCredential).toHaveBeenCalledWith('A')
    expect(tracker.claimOwnership).not.toHaveBeenCalled()
  })

  it('stays locked when this tab’s own worker does not hold the key', async () => {
    // No SharedWorker: each tab has a worker of its own, and the announcement
    // arrives over the BroadcastChannel with no key behind it.
    records = [record('A', PK_A)]
    await boot()
    await act(async () => {
      events.onLoaded?.(new Uint8Array(PK_A), 1)
    })
    await settle()

    expect(session!.publicKey).toBeNull()
    expect(session!.credentialId).toBeNull()
    expect(tracker.watchCredential).not.toHaveBeenCalled()
  })

  it('stays locked when the worker holds a different key from the one announced', async () => {
    records = [record('A', PK_A), record('B', PK_B)]
    await boot()
    workerKey = PK_B
    await act(async () => {
      events.onLoaded?.(new Uint8Array(PK_A), 1)
    })
    await settle()

    expect(session!.publicKey).toBeNull()
    expect(session!.credentialId).toBeNull()
  })

  it('stays locked when no saved record holds the key', async () => {
    records = [record('B', PK_B)]
    await boot()
    await peerLoads(PK_A)
    await settle()

    expect(session!.publicKey).toBeNull()
    expect(session!.credentialId).toBeNull()
  })

  it('takes nothing when the session is cleared while the lookup is in flight', async () => {
    records = [record('A', PK_A)]
    await boot()
    const held = gate()
    recordsGate = held.promise
    const readsBefore = recordsReads

    await peerLoads(PK_A)
    await settle()
    // The worker has confirmed the key and the records read is waiting.
    expect(recordsReads).toBe(readsBefore + 1)

    // The other tab logs out. Its record is still in the read this tab holds.
    await act(async () => {
      workerKey = null
      events.onCleared?.()
    })
    held.open()
    await settle()

    expect(session!.publicKey).toBeNull()
    expect(session!.credentialId).toBeNull()
  })

  it('tells keys apart that differ in a single byte', async () => {
    const lastByte = new Uint8Array(PK_A)
    lastByte[31] ^= 1
    const firstByte = new Uint8Array(PK_A)
    firstByte[0] ^= 1
    // A first: a comparison that skipped a byte would stop at it.
    records = [record('A', PK_A), record('last', lastByte), record('first', firstByte)]
    await boot()

    await peerLoads(lastByte)
    await settle()
    expect(session!.credentialId).toBe('last')

    await peerLoads(firstByte)
    await settle()
    expect(session!.credentialId).toBe('first')
  })

  it('a lookup for one announcement does not act once another key is announced', async () => {
    records = [record('A', PK_A), record('B', PK_B)]
    await boot()
    const older = gate()
    const newer = gate()
    recordsGates = [older.promise, newer.promise]

    // A is loaded, and the worker confirms it. Before this tab's records read
    // lands, B is loaded over it, and B's read lands first.
    await peerLoads(PK_A)
    await settle()
    await peerLoads(PK_B)
    await settle()
    newer.open()
    await settle()
    expect(session!.credentialId).toBe('B')
    older.open()
    await settle()

    expect(session!.publicKey).toEqual(PK_B)
    expect(session!.credentialId).toBe('B')
  })

  it('stays locked when the worker cannot be asked', async () => {
    records = [record('A', PK_A)]
    await boot()
    statusThrows = true
    await peerLoads(PK_A)
    await settle()

    expect(session!.publicKey).toBeNull()
    expect(session!.credentialId).toBeNull()
  })

  it('does nothing once the provider is gone', async () => {
    records = [record('A', PK_A)]
    const view = await boot()
    const held = gate()
    recordsGate = held.promise
    await peerLoads(PK_A)
    await settle()

    view.unmount()
    // What the page that replaced it left behind must not be re-armed.
    writersLive = false
    held.open()
    await settle()

    expect(writersLive).toBe(false)
  })

  describe('a tab signed in as one passkey when the worker is given another’s key', () => {
    async function liveAsA() {
      records = [record('A', PK_A)]
      workerKey = PK_A
      await boot()
      expect(session!.publicKey).toEqual(PK_A)
      expect(session!.credentialId).toBe('A')
    }

    it('locks when no saved record names the new key', async () => {
      // It would otherwise keep A's address on screen while the worker signs as B.
      await liveAsA()
      await peerLoads(PK_B)
      await settle()

      expect(session!.publicKey).toBeNull()
      expect(session!.credentialId).toBe('A')
    })

    it('locks when the saved records cannot be read', async () => {
      await liveAsA()
      records = [record('A', PK_A), record('B', PK_B)]
      recordsThrow = true
      await peerLoads(PK_B)
      await settle()

      expect(session!.publicKey).toBeNull()
    })

    it('follows when a saved record does name it', async () => {
      await liveAsA()
      records = [record('A', PK_A), record('B', PK_B)]
      await peerLoads(PK_B)
      await settle()

      expect(session!.publicKey).toEqual(PK_B)
      expect(session!.credentialId).toBe('B')
      expect(rendered).not.toContain('A/bb')
    })

    it('stays as it is when its own key is announced again and its record is gone', async () => {
      await liveAsA()
      records = []
      await peerLoads(PK_A)
      await settle()

      expect(session!.publicKey).toEqual(PK_A)
      expect(session!.credentialId).toBe('A')
    })
  })

  describe('a tab that kept its credential through an inactivity lock', () => {
    async function lockedAs(cid: 'A' | 'B') {
      records = [record('A', PK_A), record('B', PK_B)]
      workerKey = cid === 'A' ? PK_A : PK_B
      await boot()
      expect(session!.credentialId).toBe(cid)
      await act(async () => {
        await onRevoke!()
      })
      expect(session!.publicKey).toBeNull()
      expect(session!.credentialId).toBe(cid)
      rendered = []
      vi.clearAllMocks()
    }

    it('shows the same passkey’s unlock and leaves the watchdog as it is', async () => {
      await lockedAs('A')
      await peerLoads(PK_A)
      await settle()

      expect(session!.publicKey).toEqual(PK_A)
      expect(session!.credentialId).toBe('A')
      expect(tracker.watchCredential).not.toHaveBeenCalled()
    })

    it('moves to the other passkey when that is the one unlocked', async () => {
      await lockedAs('A')
      const held = gate()
      recordsGate = held.promise
      await peerLoads(PK_B)
      await settle()
      expect(session!.publicKey).toBeNull()

      held.open()
      await settle()
      expect(session!.publicKey).toEqual(PK_B)
      expect(session!.credentialId).toBe('B')
      expect(tracker.watchCredential).toHaveBeenCalledWith('B')
      // B's key under A's credential would open A's database with B's codec.
      expect(rendered).not.toContain('A/bb')
    })

    it('never shows another passkey’s key under it when this tab unlocks as that passkey', async () => {
      await lockedAs('B')
      const held = gate()
      loadGate = held.promise
      let unlocking: Promise<unknown> | null = null
      await act(async () => {
        unlocking = session!.warmStart()
        for (let i = 0; i < 24; i++) await Promise.resolve()
      })
      // The worker has announced A's key; this tab still holds B's credential.
      expect(workerKey).toEqual(PK_A)
      expect(session!.publicKey).toBeNull()

      await act(async () => {
        held.open()
        await unlocking
      })
      expect(session!.publicKey).toEqual(PK_A)
      expect(session!.credentialId).toBe('A')
      expect(rendered).not.toContain('B/aa')
    })
  })

  it('leaves this tab’s own unlock to coldStart, which takes the rail invite first', async () => {
    await boot()
    const held = gate()
    loadGate = held.promise

    let done = false
    let unlocking: Promise<unknown> | null = null
    await act(async () => {
      unlocking = session!.coldStart().then(() => {
        done = true
      })
      for (let i = 0; i < 24; i++) await Promise.resolve()
    })
    // The worker has announced the load and the record is on disk, but the
    // load request has not returned: the credential must not be active yet.
    expect(workerKey).toEqual(PK_A)
    expect(records.map((r) => r.key)).toEqual(['A'])
    expect(done).toBe(false)
    expect(session!.credentialId).toBeNull()
    expect(session!.publicKey).toBeNull()

    await act(async () => {
      held.open()
      await unlocking
    })
    expect(session!.credentialId).toBe('A')
    expect(tracker.claimOwnership).toHaveBeenCalledWith('A')
    expect(tracker.watchCredential).not.toHaveBeenCalled()
  })

  it('leaves this tab’s own unlock to warmStart', async () => {
    records = [record('A', PK_A)]
    await boot()
    const held = gate()
    loadGate = held.promise

    let unlocking: Promise<unknown> | null = null
    await act(async () => {
      unlocking = session!.warmStart()
      for (let i = 0; i < 24; i++) await Promise.resolve()
    })
    expect(workerKey).toEqual(PK_A)
    expect(session!.credentialId).toBeNull()

    await act(async () => {
      held.open()
      await unlocking
    })
    expect(session!.credentialId).toBe('A')
    expect(tracker.watchCredential).not.toHaveBeenCalled()
  })

  it('starts no lookup for this tab’s own unlock', async () => {
    // The worker answers the load before it would answer a lookup started at
    // the announcement, so that lookup would land after this tab had adopted
    // the credential and show the same key again as a new array. Whatever is
    // tied to the key's identity (the Solana account) would be dropped and
    // asked for again.
    records = [record('A', PK_A)]
    await boot()
    const held = gate()
    statusGate = held.promise
    await act(async () => {
      await session!.warmStart()
    })
    const shown = session!.publicKey
    expect(shown).toEqual(PK_A)

    held.open()
    await settle()
    expect(session!.publicKey).toBe(shown)
  })

  it('a peer’s unlock does not make a credential active while this tab’s own unlock is in the worker', async () => {
    records = [record('A', PK_A)]
    await boot()
    const lookup = gate()
    recordsGate = lookup.promise
    await peerLoads(PK_A)
    await settle()

    // This tab's own unlock starts and has not been announced yet. It takes
    // the rail invite before its credential goes active; the lookup for the
    // peer's unlock must not get there first.
    const ownLoad = gate()
    announceGate = ownLoad.promise
    let unlocking: Promise<unknown> | null = null
    await act(async () => {
      unlocking = session!.warmStart()
      for (let i = 0; i < 24; i++) await Promise.resolve()
    })
    recordsGate = null
    lookup.open()
    await settle()
    expect(session!.credentialId).toBeNull()

    await act(async () => {
      ownLoad.open()
      await unlocking
    })
    expect(session!.credentialId).toBe('A')
    expect(tracker.watchCredential).not.toHaveBeenCalled()
  })

  it('picks up a peer’s unlock after this tab signed in and out again', async () => {
    await boot()
    await act(async () => {
      await session!.coldStart()
    })
    expect(session!.credentialId).toBe('A')
    await act(async () => {
      await session!.clear()
    })
    expect(session!.credentialId).toBeNull()
    // The logout left this tab's writers disarmed, and it is not reloaded.
    expect(writersLive).toBe(false)
    vi.clearAllMocks()

    records = [record('A', PK_A)]
    await peerLoads(PK_A)
    await settle()

    expect(session!.credentialId).toBe('A')
    expect(tracker.watchCredential).toHaveBeenCalledWith('A')
    // Or model picks and last-activity writes would silently do nothing.
    expect(writersLive).toBe(true)
  })

  it('picks up a peer’s unlock after this tab’s own unlock attempt failed', async () => {
    records = [record('A', PK_A)]
    await boot()
    const failing = gate()
    loadGate = failing.promise.then(() => {
      throw new Error('worker refused the load')
    })
    let unlocking: Promise<unknown> | null = null
    await act(async () => {
      unlocking = session!.warmStart().catch(() => {})
      for (let i = 0; i < 24; i++) await Promise.resolve()
    })
    await act(async () => {
      failing.open()
      await unlocking
    })
    expect(session!.credentialId).toBeNull()
    loadGate = null

    await peerLoads(PK_A)
    await settle()

    expect(session!.credentialId).toBe('A')
  })
})
