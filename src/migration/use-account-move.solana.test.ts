/* @vitest-environment jsdom */
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SolanaAccountState } from '../auth/solana-account-sweep'
import { VaultRequestError } from '../auth/session-client'
import { addressFromPublicKey } from '../auth/sign-submit'

// An account move takes the source's Solana account too. It goes before the
// atomic Algorand group, so a Solana failure leaves the Algorand account as it
// was; once anything has moved, a retry finishes into the same new account.

const NEW_KEYS = [new Uint8Array(32).fill(2), new Uint8Array(32).fill(4)]

const m = vi.hoisted(() => ({
  log: [] as string[],
  railAvailable: true,
  auxSolana: 'SOLSRC' as string | 'none' | 'broken',
  algo: { algoMicroalgos: 5_000_000n, holdings: [], usdcAssetId: null } as {
    algoMicroalgos: bigint
    holdings: { assetId: bigint; amount: bigint }[]
    usdcAssetId: bigint | null
  },
  solana: null as SolanaAccountState | null,
  solanaSweep: vi.fn(),
  algorandSweep: vi.fn(),
  clearAuxiliary: vi.fn(() => Promise.resolve()),
  registerPasskey: vi.fn(),
  setRail: vi.fn(),
  mints: 0,
  primary: null as Uint8Array | null,
  // Another tab signed a different passkey in after this one minted.
  signedInElsewhere: false,
}))

const client = {
  clearAuxiliary: m.clearAuxiliary,
  sign: vi.fn(),
  solanaSign: vi.fn(),
  derive: vi.fn(async () => 'AGE-SECRET-KEY-1'),
  status: vi.fn(async () => ({ publicKey: m.signedInElsewhere ? NEW_KEYS[1] : m.primary })),
  solanaKey: vi.fn(async (slot: 'primary' | 'auxiliary') => {
    if (slot === 'primary') return { publicKey: new Uint8Array(32), address: `SOLDEST${m.mints}` }
    if (m.auxSolana === 'none') throw new VaultRequestError('no-session-key', 'none')
    if (m.auxSolana === 'broken') throw new Error('worker gone')
    return { publicKey: new Uint8Array(32), address: m.auxSolana }
  }),
}

vi.mock('../auth/session-provider', () => ({
  useSession: () => ({
    client,
    loadAuxiliaryFromCredential: async () => ({
      publicKey: new Uint8Array(32),
      credentialId: 'credA',
    }),
    registerPasskey: async () => {
      await m.registerPasskey()
      return { credentialId: `credB${++m.mints}` }
    },
    coldStart: async () => {
      m.primary = NEW_KEYS[m.mints - 1]!
      return { address: addressFromPublicKey(m.primary) }
    },
  }),
}))
vi.mock('@tanstack/react-router', () => ({ useRouter: () => ({ navigate: vi.fn() }) }))
vi.mock('react-redux', () => ({ useDispatch: () => vi.fn() }))
vi.mock('../state/conversation/hydration', () => ({ runHydration: vi.fn() }))
vi.mock('./migration-source', () => ({ takeMigrationSourceCredentialId: () => 'credA' }))
vi.mock('./discard-source', () => ({ discardSourceLocalData: vi.fn(async () => {}) }))
vi.mock('../auth/settings-rekey', () => ({ rekeyProfileSettings: vi.fn() }))
vi.mock('../persistence/index', () => ({
  carryHistory: vi.fn(async () => ({ conversations: 0, messages: 0 })),
  createAgeCodec: vi.fn(async () => ({})),
  locateProfileByCodec: vi.fn(async () => ({ credentialId: null })),
  readProfileHistoryRecords: vi.fn(async () => ({ conversations: [], messages: [] })),
}))
vi.mock('../rail/rail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../rail/rail')>()),
  solanaRailAvailable: () => m.railAvailable,
  setRail: (...a: unknown[]) => m.setRail(...a),
}))
vi.mock('./onchain', () => ({ readAccount: async () => m.algo }))
vi.mock('../auth/account-sweep', () => ({
  sweepAccount: (...a: unknown[]) => {
    m.log.push('algorand')
    return m.algorandSweep(...a)
  },
}))
vi.mock('../auth/solana-account-sweep', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/solana-account-sweep')>()),
  readSolanaAccount: vi.fn(async () => m.solana),
  sweepSolanaAccount: (...a: unknown[]) => {
    m.log.push('solana')
    return m.solanaSweep(...a)
  },
}))

import { SolanaSweepIncompleteError, readSolanaAccount } from '../auth/solana-account-sweep'
import { useAccountMove } from './use-account-move'

function solanaState(over: Partial<SolanaAccountState> = {}): SolanaAccountState {
  return {
    address: 'SOLSRC',
    lamports: 3_000_000n,
    mint: 'MINT',
    decimals: 6,
    usdc: { exists: true, frozen: false, closable: true, amount: 5_000_000n, lamports: 2_039_280n },
    pool: { exists: false, lamports: 0n, openTickets: 0n },
    tickets: { endable: [], running: 0, frozen: 0 },
    tokenAccountRent: 2_039_280n,
    accountRent: 890_880n,
    ...over,
  }
}

const NO_USDC = { exists: false, frozen: false, closable: true, amount: 0n, lamports: 0n }
const SOLANA_RESULT = {
  usdcMoved: 5n,
  solSent: 1n,
  ticketsEnded: 0,
  poolClosed: false,
  signatures: ['s'],
}
const ALGO_RESULT = { confirmedRound: 7n, groupTxId: 'G' }

beforeEach(() => {
  vi.clearAllMocks()
  Object.assign(m, {
    log: [],
    railAvailable: true,
    auxSolana: 'SOLSRC',
    algo: { algoMicroalgos: 5_000_000n, holdings: [], usdcAssetId: null },
    solana: solanaState(),
    mints: 0,
    primary: null,
    signedInElsewhere: false,
  })
  m.solanaSweep.mockResolvedValue(SOLANA_RESULT)
  m.algorandSweep.mockResolvedValue(ALGO_RESULT)
})
afterEach(cleanup)

type Hook = ReturnType<typeof renderHook<ReturnType<typeof useAccountMove>, unknown>>

async function preview(hook?: Hook) {
  const h = hook ?? renderHook(() => useAccountMove('assertion'))
  act(() => h.result.current.loadFromCredential())
  await waitFor(() => expect(h.result.current.phase.kind).not.toBe('loading-source'))
  return h
}

async function move(hook?: Hook) {
  const h = await preview(hook)
  expect(h.result.current.phase.kind).toBe('preview')
  act(() => h.result.current.confirm())
  await waitFor(() => expect(['done', 'error']).toContain(h.result.current.phase.kind))
  return h
}

describe('useAccountMove on the Solana rail', () => {
  it('moves the Solana account first, from the aux key to the new primary one', async () => {
    const { result } = await move()
    expect(m.log).toEqual(['solana', 'algorand'])
    expect(m.solanaSweep).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'SOLSRC', destination: 'SOLDEST1' }),
    )
    expect(result.current.phase).toMatchObject({
      kind: 'done',
      solana: SOLANA_RESULT,
      result: ALGO_RESULT,
    })
    // The new passkey opens on the rail its funds moved to.
    expect(m.setRail).toHaveBeenCalledWith('solana', 'credB1')
  })

  it('signs the Solana move with the aux slot', async () => {
    await move()
    const { sourceSigner } = m.solanaSweep.mock.calls[0]![0] as {
      sourceSigner: { signTransactionMessage: (a: string, b: Uint8Array) => Promise<Uint8Array> }
    }
    await sourceSigner.signTransactionMessage('SOLSRC', new Uint8Array([1]))
    expect(client.solanaSign).toHaveBeenCalledWith(new Uint8Array([1]), 'auxiliary')
  })

  it('leaves the Algorand account alone when the Solana move fails, and says nothing moved', async () => {
    m.solanaSweep.mockRejectedValue(new Error('rpc down'))
    const { result } = await move()
    expect(m.log).toEqual(['solana'])
    expect(result.current.phase).toMatchObject({ kind: 'error', canRetry: true })
    expect((result.current.phase as { message: string }).message).toMatch(/nothing moved/)
    expect((result.current.phase as { partial?: string }).partial).toBeUndefined()
    expect(m.clearAuxiliary).toHaveBeenCalled()
    expect(m.setRail).not.toHaveBeenCalled()
  })

  it('says the Solana funds may have moved when the last step went out unconfirmed', async () => {
    m.solanaSweep.mockRejectedValue(
      new SolanaSweepIncompleteError(true, ['s'], new Error('expired')),
    )
    const { result } = await move()
    expect((result.current.phase as { partial?: string }).partial).toMatch(
      /may already be in the new account/,
    )
  })

  it('says what moved when the Algorand group fails after the Solana move', async () => {
    m.algorandSweep.mockRejectedValue(new Error('group refused'))
    const { result } = await move()
    expect(m.log).toEqual(['solana', 'algorand'])
    expect((result.current.phase as { partial?: string }).partial).toMatch(
      /Solana funds moved to the new account/,
    )
  })

  it('finishes a retried move into the account it already minted', async () => {
    m.algorandSweep.mockRejectedValueOnce(new Error('group refused'))
    const hook = await move()
    expect(hook.result.current.phase.kind).toBe('error')
    act(() => hook.result.current.goToEnterSource())
    m.solana = solanaState({ lamports: 0n, usdc: NO_USDC })
    await move(hook)
    expect(m.registerPasskey).toHaveBeenCalledTimes(1)
    expect(hook.result.current.phase).toMatchObject({
      kind: 'done',
      destinationAddress: addressFromPublicKey(NEW_KEYS[0]!),
    })
  })

  it('mints again when the account it minted is no longer signed in', async () => {
    m.algorandSweep.mockRejectedValueOnce(new Error('group refused'))
    const hook = await move()
    act(() => hook.result.current.goToEnterSource())
    m.primary = null
    await move(hook)
    expect(m.registerPasskey).toHaveBeenCalledTimes(2)
  })

  it('sends no Algorand group for an account that holds nothing there', async () => {
    m.algo = { algoMicroalgos: 0n, holdings: [], usdcAssetId: null }
    const { result } = await move()
    expect(m.log).toEqual(['solana'])
    expect(result.current.phase).toMatchObject({
      kind: 'done',
      result: null,
      solana: SOLANA_RESULT,
    })
  })

  it('sends no Solana move for an empty Solana account', async () => {
    m.solana = solanaState({ lamports: 0n, usdc: NO_USDC })
    const { result } = await move()
    expect(m.log).toEqual(['algorand'])
    expect(result.current.phase).toMatchObject({ kind: 'done', solana: null })
  })

  // Dust too little to pay its own move is left behind, and must not hold up
  // the Algorand move the preview offers.
  it('moves the Algorand funds past a Solana account holding only dust', async () => {
    m.solana = solanaState({ lamports: 3_000n, usdc: NO_USDC })
    const { result } = await move()
    expect(m.registerPasskey).toHaveBeenCalledTimes(1)
    expect(m.log).toEqual(['algorand'])
    expect(result.current.phase).toMatchObject({ kind: 'done', solana: null })
  })

  it('moves no Solana funds into an account no longer signed in', async () => {
    const hook = await preview()
    m.signedInElsewhere = true
    act(() => hook.result.current.confirm())
    await waitFor(() => expect(hook.result.current.phase.kind).toBe('error'))
    expect(m.log).toEqual([])
  })

  it('finds an account holding only Solana funds worth moving', async () => {
    m.algo = { algoMicroalgos: 0n, holdings: [], usdcAssetId: null }
    expect((await preview()).result.current.phase.kind).toBe('preview')
    m.solana = solanaState({ lamports: 0n, usdc: NO_USDC })
    expect((await preview()).result.current.phase.kind).toBe('empty')
  })

  it('mints nothing while a Solana ticket is still running', async () => {
    m.solana = solanaState({
      pool: { exists: true, lamports: 9_000_000n, openTickets: 1n },
      tickets: { endable: [], running: 1, frozen: 0 },
    })
    const { result } = await preview()
    act(() => result.current.confirm())
    await new Promise((r) => setTimeout(r, 0))
    expect(m.registerPasskey).not.toHaveBeenCalled()
    expect(result.current.phase.kind).toBe('preview')
  })

  it('refuses to sign as a Solana account other than the one the preview showed', async () => {
    const hook = await preview()
    m.auxSolana = 'SOLOTHER'
    act(() => hook.result.current.confirm())
    await waitFor(() => expect(hook.result.current.phase.kind).toBe('error'))
    expect(m.log).toEqual([])
  })

  it('stops at the preview when the aux slot has lost its Solana key', async () => {
    m.auxSolana = 'none'
    const { result } = await preview()
    expect(result.current.phase.kind).toBe('enter-source')
    expect(m.registerPasskey).not.toHaveBeenCalled()
  })

  it('stops at the preview when the Solana key can’t be read', async () => {
    m.auxSolana = 'broken'
    const { result } = await preview()
    expect(result.current.phase.kind).toBe('enter-source')
  })

  it('reads no Solana account in a build without the rail', async () => {
    m.railAvailable = false
    const { result } = await move()
    expect(readSolanaAccount).not.toHaveBeenCalled()
    expect(m.log).toEqual(['algorand'])
    expect(result.current.phase).toMatchObject({ kind: 'done', solana: null })
  })
})
