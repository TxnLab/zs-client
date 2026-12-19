/* @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'

import { SessionProvider, useSession } from './session-provider'
import { useLogout } from './use-logout'
import { endLogout } from './logout-transition'
import { readAppHint, writeAppHint } from './app-hint'

// Where each `zs:app` write lands in the session lifecycle. The worker, IDB,
// WebAuthn and crypto are mocked; the provider and useLogout are real, so the
// ordering assertions (hint before navigation) exercise the actual call chain.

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
let workerKey: Uint8Array | null = null
let clearThrows = false
vi.mock('./session-client', () => {
  class SessionClient {
    private onCleared?: () => void
    constructor(events?: { onCleared?: () => void }) {
      this.onCleared = events?.onCleared
    }
    async connect() {
      return 'fallback' as const
    }
    async status() {
      return workerKey
        ? { hasKey: true, loadedAt: 1, publicKey: workerKey }
        : { hasKey: false, loadedAt: null, publicKey: null }
    }
    async load(_rootKey: Uint8Array, pk: Uint8Array) {
      workerKey = pk
    }
    async clear() {
      if (clearThrows) throw new Error('worker boom')
      workerKey = null
      this.onCleared?.()
    }
    async sign() {
      return new Uint8Array(64)
    }
  }
  return { SessionClient, VaultRequestError: class extends Error {} }
})

// --- IDB warm records -----------------------------------------------------
let records: ReturnType<typeof record>[] = []
vi.mock('./idb', () => ({
  getSession: async (cid: string) => records.find((r) => r.key === cid) ?? null,
  getAllSessionRecords: async () => records,
  putSession: async (cid: string, rec: Omit<ReturnType<typeof record>, 'key'>) => {
    records = [...records.filter((r) => r.key !== cid), { key: cid, ...rec }]
  },
  deleteSession: async (cid: string) => {
    records = records.filter((r) => r.key !== cid)
  },
  updateSelectedModel: async () => {},
  armSessionWriters: () => {},
  disarmSessionWriters: () => {},
  isSessionLive: () => true,
}))

// --- passkey + crypto -----------------------------------------------------
let assertedCred = 'A'
vi.mock('./webauthn', () => ({
  authenticate: async () => ({ credentialId: assertedCred, prfOutput: new Uint8Array(32) }),
  register: async () => ({ credentialId: assertedCred, prfEnabled: true }),
}))
vi.mock('./crypto', () => ({
  deriveWrapKey: async () => ({}),
  wrapKeyFingerprint: async () => 'fp',
  deriveSessionMaterial: async () => ({
    rootKey: new Uint8Array(32),
    publicKey: assertedCred === 'A' ? PK_A : PK_B,
  }),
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
let conversationHistory = false
vi.mock('../persistence/device-account-probe', () => ({
  probeDeviceConversationActivity: async () => conversationHistory,
}))

let posture: 'lock' | 'logout' = 'lock'
vi.mock('./inactivity-posture', () => ({ getInactivityPosture: () => posture }))

let onRevoke: (() => Promise<void>) | null = null
vi.mock('./activity', () => ({
  createActivityTracker: (_ms: number, handlers: { onRevoke: () => Promise<void> }) => {
    onRevoke = handlers.onRevoke
    return {
      claimOwnership: () => {},
      releaseOwnership: () => {},
      setThresholdMs: () => {},
      stop: () => {},
    }
  },
}))

vi.mock('../router/lifecycle', () => ({
  ensureRouterWarm: () => {},
  terminateRouterWorker: () => {},
}))

// Records the hint as it stood at the moment of navigation — the landing page
// reads it before paint, so a write that lands after this call is too late.
const hintAtNavigation: Array<string | null> = []
vi.mock('../lib/marketing-links', () => ({
  leaveForMarketing: () => hintAtNavigation.push(readAppHint()),
}))

// --- harness --------------------------------------------------------------
let session: ReturnType<typeof useSession> | null = null
let logout: ReturnType<typeof useLogout> | null = null
function Capture() {
  session = useSession()
  logout = useLogout()
  return null
}

async function boot() {
  const view = render(
    <SessionProvider inactivityThresholdMs={60_000}>
      <Capture />
    </SessionProvider>,
  )
  await act(async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve()
  })
  expect(session!.ready).toBe(true)
  return view
}

describe('SessionProvider — zs:app returning-user hint', () => {
  beforeEach(() => {
    workerKey = null
    clearThrows = false
    records = []
    assertedCred = 'A'
    conversationHistory = false
    posture = 'lock'
    onRevoke = null
    session = null
    logout = null
    hintAtNavigation.length = 0
    endLogout()
  })

  describe('upgrades to session only on proof', () => {
    it('coldStart (login / recovery / migrate mint) writes session', async () => {
      await boot()
      expect(readAppHint()).toBeNull()
      await act(async () => {
        await session!.coldStart()
      })
      expect(readAppHint()).toBe('session')
    })

    it('warmStart (lock-panel unlock) writes session', async () => {
      records = [record('A', PK_A)]
      writeAppHint('signed-out')
      await boot()
      expect(readAppHint()).toBe('signed-out')
      await act(async () => {
        await session!.warmStart()
      })
      expect(readAppHint()).toBe('session')
    })

    it('adopting a key a warm SharedWorker already holds writes session at boot', async () => {
      records = [record('A', PK_A)]
      workerKey = PK_A
      await boot()
      expect(session!.publicKey).not.toBeNull()
      expect(readAppHint()).toBe('session')
    })

    it('a worker key with no matching record on disk is still a session — reconciliation must not undo it', async () => {
      workerKey = PK_A
      await boot()
      expect(readAppHint()).toBe('session')
    })
  })

  describe('downgrades', () => {
    it('explicit logout writes signed-out BEFORE navigating to the marketing landing', async () => {
      await boot()
      await act(async () => {
        await session!.coldStart()
      })
      expect(readAppHint()).toBe('session')

      await act(async () => {
        await logout!.logout()
      })
      expect(hintAtNavigation).toEqual(['signed-out'])
    })

    it('a logout whose teardown throws still leaves signed-out, and never navigates', async () => {
      await boot()
      await act(async () => {
        await session!.coldStart()
      })
      clearThrows = true
      await act(async () => {
        await expect(logout!.logout()).rejects.toThrow('worker boom')
      })
      expect(hintAtNavigation).toEqual([])
      expect(readAppHint()).toBe('signed-out')
    })

    it('watchdog lock posture leaves session (still resumable)', async () => {
      await boot()
      await act(async () => {
        await session!.coldStart()
      })
      posture = 'lock'
      await act(async () => {
        await onRevoke!()
      })
      expect(session!.publicKey).toBeNull()
      expect(readAppHint()).toBe('session')
    })

    it('watchdog logout posture writes signed-out', async () => {
      await boot()
      await act(async () => {
        await session!.coldStart()
      })
      posture = 'logout'
      await act(async () => {
        await onRevoke!()
      })
      expect(readAppHint()).toBe('signed-out')
    })
  })

  describe('boot reconciliation — downgrade only', () => {
    it('session hint with no warm record and account history → signed-out (the IDB-cleared-by-hand case)', async () => {
      writeAppHint('session')
      conversationHistory = true
      await boot()
      expect(readAppHint()).toBe('signed-out')
    })

    it('session hint with no warm record and no history → key removed', async () => {
      writeAppHint('session')
      await boot()
      expect(localStorage.getItem('zs:app')).toBeNull()
    })

    it('session hint with a surviving warm record (locked tab reload) stays session', async () => {
      writeAppHint('session')
      records = [record('A', PK_A)]
      await boot()
      expect(readAppHint()).toBe('session')
    })

    it('no hint + a warm record (pre-existing user) → signed-out, never session', async () => {
      records = [record('A', PK_A)]
      await boot()
      expect(readAppHint()).toBe('signed-out')
    })

    it('multi-profile: logging out of A while B’s record survives stays signed-out across a reboot', async () => {
      records = [record('A', PK_A), record('B', PK_B)]
      workerKey = PK_A
      const first = await boot()
      expect(readAppHint()).toBe('session')

      await act(async () => {
        await logout!.logout()
      })
      expect(hintAtNavigation).toEqual(['signed-out'])
      // B's record is what the lock-panel signal reconciles back to true…
      expect(records.map((r) => r.key)).toEqual(['B'])
      expect(session!.hasWarmRecord).toBe(true)

      // …and the next page load sees a warm record on disk, which must NOT
      // upgrade the hint: only an unlock proves a session.
      first.unmount()
      endLogout()
      await boot()
      expect(session!.hasWarmRecord).toBe(true)
      expect(readAppHint()).toBe('signed-out')

      // Unlocking B is the proof.
      assertedCred = 'B'
      await act(async () => {
        await session!.warmStart()
      })
      expect(readAppHint()).toBe('session')
    })
  })
})
