import algosdk from 'algosdk'
import { type Client, type Config, SignerAddressError, solanaDevnet } from '@txnlab/zerosignal'
import { solanaKeyFromEntropy } from '@txnlab/zerosignal/accounts/solana'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AlgodConfig } from '../algorand/algod'
import type { Rail } from '../rail/rail'
import { recordAlgoUSDPrice } from '../funding/algo-price'
import { MBR_DEPOSIT_SLOTS } from '../funding/funding-floor'
import { deriveEmergencyReserveMicroUsdc } from '../funding/spendable'
import { SpendCapError } from '../funding/zs-spend-guard'
import { idbTicketJournal } from '../persistence/zs-journal'

import {
  type ZsClientDeps,
  type ZsSession,
  ZsNoSolanaAccountError,
  ZsSessionClosedError,
  buildZsClient,
  getActiveZsSession,
  restartZsClient,
  setActiveZsSession,
  tabZsClientSlot,
  zsClientSlot,
} from './zs-client'

// Leaves exactly 1000 spendable with no ALGO price seen.
const BALANCE = deriveEmergencyReserveMicroUsdc(null) + 1000n
const SOLANA_USDC = 5000n

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function session(over: Partial<ZsSession> = {}): ZsSession {
  return {
    address: algosdk.generateAccount().addr.toString(),
    credentialId: 'cafe',
    signer: { sign: vi.fn(), signBytes: vi.fn() },
    ...over,
  }
}

function harness() {
  const log: string[] = []
  const configs: Config[] = []
  let n = 0
  let algod: AlgodConfig = { network: 'testnet', endpoint: 'https://algod.example', token: '' }
  let staging = false
  let rail: Rail = 'algorand'
  const gates: Array<ReturnType<typeof deferred<void>>> = []
  const deps: ZsClientDeps = {
    create: vi.fn(async (config: Config) => {
      const id = ++n
      configs.push(config)
      log.push(`create ${id}`)
      const gate = gates.shift()
      if (gate) await gate.promise
      log.push(`built ${id}`)
      return {
        id,
        // As the SDK's, it ends the sweep before it lets go of the journal.
        close: vi.fn(async () => {
          log.push(`close ${id}`)
          await new Promise((r) => setTimeout(r, 0))
          log.push(`closed ${id}`)
        }),
      } as unknown as Client
    }),
    algod: () => algod,
    escrowAppId: () => 77n,
    allowStaging: vi.fn(() => staging),
    readUsdc: vi.fn(async () => BALANCE),
    readSolanaUsdc: vi.fn(async () => SOLANA_USDC),
    rail: vi.fn(() => rail),
    solanaNetwork: () => solanaDevnet(),
  }
  return {
    deps,
    log,
    configs,
    setRail(r: Rail) {
      rail = r
    },
    gate() {
      const g = deferred<void>()
      gates.push(g)
      return g
    },
    setAlgod(a: AlgodConfig) {
      algod = a
    },
    setStaging(on: boolean) {
      staging = on
    },
  }
}

const idOf = (c: Client) => (c as unknown as { id: number }).id

beforeEach(() => {
  localStorage.clear()
})

describe('on the Solana rail', () => {
  const solana = solanaKeyFromEntropy(new Uint8Array(32).fill(5))

  it('pays with the session’s Solana signer on the Solana network', async () => {
    const h = harness()
    h.setRail('solana')
    const sign = vi.fn(async () => new Uint8Array(64).fill(1))
    const s = session({ solana: { address: solana.address, sign } })
    const z = await buildZsClient(s, undefined, h.deps)
    const c = h.configs[0]!
    expect(h.deps.rail).toHaveBeenCalledWith('cafe')
    expect(c.signer).toBeUndefined()
    expect(c.network).toEqual(solanaDevnet())
    expect(c.solanaSigner?.address).toBe(solana.address)
    const msg = new Uint8Array([1, 2, 3])
    expect(await c.solanaSigner!.signTransactionMessage(solana.address, msg)).toEqual(
      new Uint8Array(64).fill(1),
    )
    expect(sign).toHaveBeenCalledWith(msg)
    await expect(c.solanaSigner!.signBytes(s.address, msg)).rejects.toThrow(SignerAddressError)
    // The Algorand-only settings stay off a Solana Client.
    expect(c.concurrentSlots).toBeUndefined()
    expect(c.remedies).toBeUndefined()
    // What both rails share.
    expect(c.privacy).toBe('relay_required')
    expect(c.stores?.journal).toBe(idbTicketJournal('cafe'))
    expect(c.registry).toBeDefined()
    expect(c.spendGuard).toBe(z.spendGuard)
  })

  it('guards on the Solana account’s USDC, all of it spendable', async () => {
    const h = harness()
    h.setRail('solana')
    // A seen ALGO price that would hold back most of the balance on Algorand.
    recordAlgoUSDPrice(1000)
    const s = session({ solana: { address: solana.address, sign: vi.fn() } })
    const { spendGuard: g } = await buildZsClient(s, undefined, h.deps)
    await g.refresh()
    expect(h.deps.readSolanaUsdc).toHaveBeenCalledWith(solana.address, solanaDevnet())
    expect(h.deps.readUsdc).not.toHaveBeenCalled()
    expect(() => g.reserve('t1', Number(SOLANA_USDC) + 1)).toThrow(SpendCapError)
    expect(() => g.reserve('t1', Number(SOLANA_USDC))).not.toThrow()
  })

  it('refuses a session with no Solana account', async () => {
    const h = harness()
    h.setRail('solana')
    await expect(buildZsClient(session(), undefined, h.deps)).rejects.toThrow(
      ZsNoSolanaAccountError,
    )
    expect(h.deps.create).not.toHaveBeenCalled()
  })

  it('stays on Algorand for a session that has a Solana account', async () => {
    const h = harness()
    const s = session({ solana: { address: solana.address, sign: vi.fn() } })
    await buildZsClient(s, undefined, h.deps)
    expect(h.configs[0]!.signer?.address).toBe(s.address)
    expect(h.configs[0]!.solanaSigner).toBeUndefined()
  })

  it('rebuilds the Client when the rail changes', async () => {
    const h = harness()
    const slot = zsClientSlot(h.deps)
    const s = session({ solana: { address: solana.address, sign: vi.fn() } })
    const first = await slot.get(s)
    expect(await slot.get(s)).toBe(first)
    h.setRail('solana')
    const next = await slot.get(s)
    expect(next).not.toBe(first)
    expect(h.configs[1]!.solanaSigner?.address).toBe(solana.address)
    expect(first.client.close).toHaveBeenCalled()
  })
})

describe('buildZsClient', () => {
  it('builds the SDK Client from the app’s parts', async () => {
    const h = harness()
    h.setStaging(true)
    const s = session()
    const z = await buildZsClient(s, undefined, h.deps)
    const c = h.configs[0]!
    expect(c.signer?.address).toBe(s.address)
    expect(c.network).toEqual({
      network: 'testnet',
      algodEndpoint: 'https://algod.example',
      algodToken: '',
      escrowAppId: 77n,
    })
    expect(c.privacy).toBe('relay_required')
    expect(c.allowPrivacyOverride).toBe(true)
    expect(c.concurrentSlots).toBe(Number(MBR_DEPOSIT_SLOTS))
    expect(h.deps.allowStaging).toHaveBeenCalledWith('cafe')
    expect(c.allowStaging).toBe(true)
    // The test environment allows localhost operators.
    expect(c.allowPrivateHosts).toBe(true)
    expect(c.spendGuard).toBe(z.spendGuard)
    expect(c.stores?.journal).toBe(idbTicketJournal('cafe'))
    expect(c.stores).toMatchObject({
      relayLatency: expect.anything(),
      relayReputation: expect.anything(),
      targetBackoff: expect.anything(),
      nodeExclusions: expect.anything(),
    })
    expect(c.registry).toBeDefined()
    expect(c.logger).toBeDefined()
    for (const r of Object.values(c.remedies ?? {})) expect(r).not.toBe('')
    expect(Object.keys(c.remedies ?? {}).sort()).toEqual(
      ['fund', 'raiseSlots', 'raiseSpendCap', 'recoverTicket'].sort(),
    )
    expect(idOf(z.client)).toBe(1)
  })

  it('holds staging and private hosts out unless they are allowed', async () => {
    vi.stubEnv('VITE_ZS_ALLOW_LOCALHOST', '0')
    try {
      const h = harness()
      await buildZsClient(session(), undefined, h.deps)
      expect(h.configs[0]!.allowStaging).toBe(false)
      expect(h.configs[0]!.allowPrivateHosts).toBe(false)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('guards on the payer’s USDC, less the reserve at the seen price', async () => {
    const h = harness()
    const s = session()
    const { spendGuard: g } = await buildZsClient(s, undefined, h.deps)
    await g.refresh()
    expect(h.deps.readUsdc).toHaveBeenCalledWith(s.address)
    expect(() => g.reserve('t1', 1001)).toThrow(SpendCapError)
    expect(() => g.reserve('t1', 1000)).not.toThrow()
    // A dearer ALGO raises the swap-fuel reserve under the balance.
    recordAlgoUSDPrice(1000)
    expect(() => g.reserve('t2', 1)).toThrow(SpendCapError)
  })
})

describe('zsClientSlot', () => {
  it('hands out one Client while nothing it was built from changes', async () => {
    const h = harness()
    const slot = zsClientSlot(h.deps)
    const s = session()
    const a = slot.get(s)
    expect(slot.get(s)).toBe(a)
    await a
    expect(await slot.get(s)).toBe(await a)
    expect(h.deps.create).toHaveBeenCalledTimes(1)
  })

  it('is one slot per tab', () => {
    expect(tabZsClientSlot()).toBe(tabZsClientSlot())
  })

  it.each([
    [
      'the algod endpoint',
      (h: ReturnType<typeof harness>) =>
        h.setAlgod({ network: 'testnet', endpoint: 'https://other.example', token: '' }),
    ],
    [
      'the algod token',
      (h: ReturnType<typeof harness>) =>
        h.setAlgod({ network: 'testnet', endpoint: 'https://algod.example', token: 't' }),
    ],
    [
      'the network',
      (h: ReturnType<typeof harness>) =>
        h.setAlgod({ network: 'localnet', endpoint: 'https://algod.example', token: '' }),
    ],
    ['the staging toggle', (h: ReturnType<typeof harness>) => h.setStaging(true)],
  ])('rebuilds when %s changes, closing the old Client first', async (_, change) => {
    const h = harness()
    const slot = zsClientSlot(h.deps)
    const s = session()
    await slot.get(s)
    change(h)
    const z = await slot.get(s)
    expect(idOf(z.client)).toBe(2)
    expect(h.log).toEqual(['create 1', 'built 1', 'close 1', 'closed 1', 'create 2', 'built 2'])
  })

  it.each([
    ['session on the same profile', {}],
    ['profile', { credentialId: 'beef' }],
    ['account', { address: algosdk.generateAccount().addr.toString() }],
  ])('rebuilds for another %s', async (_, over) => {
    const h = harness()
    const slot = zsClientSlot(h.deps)
    const s = session()
    await slot.get(s)
    const z = await slot.get({ ...s, ...over })
    expect(idOf(z.client)).toBe(2)
    expect(h.log).toEqual(['create 1', 'built 1', 'close 1', 'closed 1', 'create 2', 'built 2'])
  })

  // The SDK refuses a second Client over a journal the first still sweeps.
  it('waits for a Client still being built before closing it and building the next', async () => {
    const h = harness()
    const gate = h.gate()
    const slot = zsClientSlot(h.deps)
    const s = session()
    const first = slot.get(s)
    h.setStaging(true)
    const second = slot.get(s)
    await new Promise((r) => setTimeout(r, 0))
    expect(h.log).toEqual(['create 1'])
    gate.resolve()
    await second
    expect(h.log).toEqual(['create 1', 'built 1', 'close 1', 'closed 1', 'create 2', 'built 2'])
    expect(idOf((await first).client)).toBe(1)
  })

  // A turn from before the lock can still ask; its signer is gone.
  it('closes a session’s Client on close, and refuses that session after', async () => {
    const h = harness()
    const slot = zsClientSlot(h.deps)
    const s = session()
    await slot.get(s)
    await slot.close(s)
    expect(h.log).toEqual(['create 1', 'built 1', 'close 1', 'closed 1'])
    await expect(slot.get(s)).rejects.toThrow(ZsSessionClosedError)
    const z = await slot.get({ ...s })
    expect(idOf(z.client)).toBe(2)
    expect(h.log).toEqual(['create 1', 'built 1', 'close 1', 'closed 1', 'create 2', 'built 2'])
  })

  it('retires a session closed after the slot moved on, leaving the current Client', async () => {
    const h = harness()
    const slot = zsClientSlot(h.deps)
    const s = session()
    await slot.get(s)
    const next = { ...s }
    await slot.get(next)
    await slot.close(s)
    await expect(slot.get(s)).rejects.toThrow(ZsSessionClosedError)
    expect(idOf((await slot.get(next)).client)).toBe(2)
    expect(h.log).toEqual(['create 1', 'built 1', 'close 1', 'closed 1', 'create 2', 'built 2'])
  })

  it('closes a Client still being built once it is built', async () => {
    const h = harness()
    const gate = h.gate()
    const slot = zsClientSlot(h.deps)
    const s = session()
    void slot.get(s)
    const closed = slot.close(s)
    const next = slot.get({ ...s })
    gate.resolve()
    await closed
    await next
    expect(h.log).toEqual(['create 1', 'built 1', 'close 1', 'closed 1', 'create 2', 'built 2'])
  })

  it('releases the Client without retiring its session', async () => {
    const h = harness()
    const slot = zsClientSlot(h.deps)
    const s = session()
    await slot.get(s)
    await slot.release()
    expect(h.log).toEqual(['create 1', 'built 1', 'close 1', 'closed 1'])
    await slot.release()
    expect(idOf((await slot.get(s)).client)).toBe(2)
    expect(h.log).toEqual(['create 1', 'built 1', 'close 1', 'closed 1', 'create 2', 'built 2'])
  })

  it('builds the next Client only once a released one has closed', async () => {
    const h = harness()
    const gate = h.gate()
    const slot = zsClientSlot(h.deps)
    const s = session()
    void slot.get(s)
    void slot.release()
    const next = slot.get(s)
    gate.resolve()
    await next
    expect(h.log).toEqual(['create 1', 'built 1', 'close 1', 'closed 1', 'create 2', 'built 2'])
  })

  it('retries a failed build at the next get, with nothing to close', async () => {
    const h = harness()
    const gate = h.gate()
    const slot = zsClientSlot(h.deps)
    const s = session()
    const first = slot.get(s)
    gate.reject(new Error('escrow config read failed'))
    await expect(first).rejects.toThrow('escrow config read failed')
    const z = await slot.get(s)
    expect(idOf(z.client)).toBe(2)
    expect(h.log).toEqual(['create 1', 'create 2', 'built 2'])
  })

  // A late failure must not clear the entry built after it, or the next get
  // would build a third Client over a journal the second still sweeps.
  it('keeps the next build when one it replaced fails late', async () => {
    const h = harness()
    const gate = h.gate()
    const slot = zsClientSlot(h.deps)
    const s = session()
    const first = slot.get(s)
    h.setStaging(true)
    const second = slot.get(s)
    gate.reject(new Error('escrow config read failed'))
    await expect(first).rejects.toThrow('escrow config read failed')
    const z = await second
    expect(await slot.get(s)).toBe(z)
    expect(h.log).toEqual(['create 1', 'create 2', 'built 2'])
  })

  it('lets a caller stop waiting without ending the shared build', async () => {
    const h = harness()
    const gate = h.gate()
    const slot = zsClientSlot(h.deps)
    const s = session()
    const ac = new AbortController()
    const mine = slot.get(s, ac.signal)
    const theirs = slot.get(s)
    ac.abort(new Error('turn cancelled'))
    await expect(mine).rejects.toThrow('turn cancelled')
    gate.resolve()
    expect(idOf((await theirs).client)).toBe(1)
    await expect(slot.get(s, AbortSignal.abort(new Error('gone')))).rejects.toThrow('gone')
    expect(h.deps.create).toHaveBeenCalledTimes(1)
  })
})

describe('setActiveZsSession', () => {
  // The holder is module state: each test starts and ends locked.
  let slot: ReturnType<typeof zsClientSlot>
  beforeEach(() => setActiveZsSession(null, slot))

  it('starts the unlocked session’s Client at once', async () => {
    const h = harness()
    slot = zsClientSlot(h.deps)
    const s = session()
    setActiveZsSession(s, slot)
    expect(getActiveZsSession()).toBe(s)
    await vi.waitFor(() => expect(h.log).toContain('built 1'))
    expect(idOf((await slot.get(s)).client)).toBe(1)
    expect(h.deps.create).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a lock', () => null],
    ['another unlock', () => session()],
  ])('closes the session’s Client at %s, and refuses the session after', async (_, next) => {
    const h = harness()
    slot = zsClientSlot(h.deps)
    const s = session()
    setActiveZsSession(s, slot)
    await slot.get(s)
    const n = next()
    setActiveZsSession(n, slot)
    expect(getActiveZsSession()).toBe(n)
    await vi.waitFor(() => expect(h.log).toContain('closed 1'))
    await expect(slot.get(s)).rejects.toBeInstanceOf(ZsSessionClosedError)
  })

  it('replaces the Client at once when a setting it was built from changes', async () => {
    const h = harness()
    slot = zsClientSlot(h.deps)
    const s = session()
    setActiveZsSession(s, slot)
    await vi.waitFor(() => expect(h.log).toContain('built 1'))
    h.setStaging(true)
    restartZsClient(slot)
    await vi.waitFor(() => expect(h.log).toContain('built 2'))
    expect(h.log).toEqual(['create 1', 'built 1', 'close 1', 'closed 1', 'create 2', 'built 2'])
    expect(h.configs[1]!.allowStaging).toBe(true)
  })

  it('only closes the Client when locked', async () => {
    const h = harness()
    slot = zsClientSlot(h.deps)
    const s = session()
    await slot.get(s)
    restartZsClient(slot)
    await vi.waitFor(() => expect(h.log).toContain('closed 1'))
    expect(h.deps.create).toHaveBeenCalledTimes(1)
  })

  // The rail event reaches the slot before the session provider has the
  // passkey's Solana account; the session it hands over next carries one.
  it('waits quietly for the Solana account after a switch to Solana', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const h = harness()
      slot = zsClientSlot(h.deps)
      const s = session()
      setActiveZsSession(s, slot)
      await vi.waitFor(() => expect(h.log).toContain('built 1'))
      h.setRail('solana')
      restartZsClient(slot)
      await vi.waitFor(() => expect(h.log).toContain('closed 1'))
      await new Promise((r) => setTimeout(r, 0))
      expect(warn).not.toHaveBeenCalled()
      expect(h.deps.create).toHaveBeenCalledTimes(1)

      // Any other failure is still reported.
      h.setRail('algorand')
      vi.mocked(h.deps.create).mockRejectedValueOnce(new Error('algod down'))
      restartZsClient(slot)
      await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce())
    } finally {
      warn.mockRestore()
    }
  })

  it('leaves a failed start for the next turn to build', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = harness()
    slot = zsClientSlot(h.deps)
    vi.mocked(h.deps.create).mockRejectedValueOnce(new Error('algod down'))
    const s = session()
    setActiveZsSession(s, slot)
    await vi.waitFor(() => expect(warn).toHaveBeenCalled())
    expect(idOf((await slot.get(s)).client)).toBe(1)
    warn.mockRestore()
  })
})
