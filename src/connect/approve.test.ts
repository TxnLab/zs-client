import { ed25519 } from '@noble/curves/ed25519.js'
import { base64urlnopad } from '@scure/base'
import algosdk from 'algosdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FIXED_MIN_USDC_RESERVE_MICROUSDC } from '../funding/convert'
import {
  VERIFIED_HERE_MS,
  approve,
  deny,
  getApprovalState,
  markVerifiedHere,
  resetApprovalForTests,
  subscribeApproval,
  type ApproveArgs,
} from './approve'
import { ConnectStoreError } from './app-store'
import { ConnectWrongNetworkError, type AccountSnapshot } from './chain'
import { AccountChangedError, QuoteFailedError, type FundSnapshot } from './fund'
import { GenerationWalkError } from './generation'
import type { ConnectRequest } from './handoff'
import { ConnectLockError } from './op-lock'
import {
  GroupExpiredError,
  GroupNotSentError,
  GroupRejectedError,
  GroupUndecidedError,
} from './send-group'

const REQUEST: ConnectRequest = {
  origin: 'https://app.example.com',
  nonce: 'AAAAAAAAAAAAAAAAAAAAAA',
  rail: 'algorand',
  appName: null,
  cap: null,
}
const CREDENTIAL = 'c0ffee'
const ACCOUNT = algosdk.encodeAddress(new Uint8Array(32).fill(1))
const SEED = new Uint8Array(32).map((_, i) => i + 1)
const PUBLIC_KEY = ed25519.getPublicKey(SEED)
const CARD = algosdk.encodeAddress(PUBLIC_KEY)

// A new card costs 969,700 µALGO; this account can pay it and stay above the
// level the autoswap refills at, so no swap is needed unless a test says so.
const NEW_CARD_ALGO = 969_700n
const CEILING = { algoFromMain: NEW_CARD_ALGO, usdcToCard: 250_000n, swapUsdc: 0n }

const NEW_CARD: AccountSnapshot = {
  address: CARD,
  balance: 0n,
  minBalance: 100_000n,
  authAddress: null,
  usdc: null,
  escrowOptedIn: false,
  round: 9n,
}

function snapshot(over: Partial<FundSnapshot> = {}): FundSnapshot {
  return {
    network: 'testnet',
    generation: 0,
    main: {
      address: ACCOUNT,
      balance: 3_000_000n,
      minBalance: 471_000n,
      authAddress: null,
      usdc: FIXED_MIN_USDC_RESERVE_MICROUSDC + 1_000_000n,
      escrowOptedIn: true,
      round: 9n,
    },
    card: NEW_CARD,
    cardClass: 'empty',
    deposit: { algoBalance: 0n, openTickets: 0n },
    ticketMbr: 115_300n,
    quotaDue: 22_500n,
    minFee: 1_000n,
    algoUsdPrice: null,
    ...over,
  }
}

// A card that already has everything: nothing to send.
const SET_UP = snapshot({
  card: {
    ...NEW_CARD,
    balance: 481_000n,
    minBalance: 471_000n,
    usdc: 250_000n,
    escrowOptedIn: true,
  },
  cardClass: 'live',
  deposit: { algoBalance: 483_700n, openTickets: 0n },
  quotaDue: 0n,
})

let postMessage: ReturnType<typeof vi.fn>
let calls: string[]

function fund(over: Partial<ApproveArgs['fund']> = {}, read: FundSnapshot = snapshot()) {
  return {
    readSnapshot: vi.fn(async () => {
      calls.push('read')
      return read
    }),
    quoteSwap: vi.fn(async () => {
      calls.push('quote')
      return 152_255n
    }),
    record: vi.fn(async () => {
      calls.push('record')
      return { note: new Uint8Array([7]) }
    }),
    swap: vi.fn(async () => {
      calls.push('swap')
      return { confirmedRound: 9n }
    }),
    watchSwap: vi.fn(async () => {
      calls.push('watch')
      return { kind: 'unknown' as const }
    }),
    send: vi.fn(async () => {
      calls.push('send')
    }),
    pause: vi.fn(async () => {}),
    ...over,
  } satisfies ApproveArgs['fund']
}

function args(over: Partial<ApproveArgs> = {}): ApproveArgs {
  return {
    request: REQUEST,
    credentialId: CREDENTIAL,
    accountAddress: ACCOUNT,
    network: 'testnet',
    rail: 'algorand',
    targetUsdc: 250_000n,
    ceiling: CEILING,
    assertUserVerification: vi.fn(async (id: string) => {
      calls.push(`uv:${id}`)
    }),
    withLock: vi.fn(async <T>(fn: () => Promise<T>) => {
      calls.push('lock')
      try {
        return await fn()
      } finally {
        calls.push('unlock')
      }
    }) as ApproveArgs['withLock'],
    fund: fund(),
    connectSeed: vi.fn(async (origin: string, generation: number) => {
      calls.push(`seed:${origin}:${generation}`)
      return { seed: new Uint8Array(SEED), publicKey: PUBLIC_KEY }
    }),
    ...over,
  }
}

function setOpener(value: unknown) {
  Object.defineProperty(window, 'opener', { value, configurable: true })
}

/** Nothing was signed and no key was asked for. */
function expectNothingMoved(a: ApproveArgs) {
  expect(a.fund.swap).not.toHaveBeenCalled()
  expect(a.fund.send).not.toHaveBeenCalled()
  expect(a.connectSeed).not.toHaveBeenCalled()
  expect(postMessage).not.toHaveBeenCalled()
}

beforeEach(() => {
  vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', 'https://app.example.com')
  resetApprovalForTests()
  calls = []
  postMessage = vi.fn(() => {
    calls.push('post')
  })
  setOpener({ postMessage, closed: false })
})

afterEach(() => {
  vi.unstubAllEnvs()
  setOpener(null)
  vi.useRealTimers()
})

describe('approve', () => {
  it('verifies, then under the lock reads, funds, takes the key and posts it', async () => {
    await approve(args())
    expect(calls).toEqual([
      `uv:${CREDENTIAL}`,
      'lock',
      'read',
      'record',
      'send',
      'seed:https://app.example.com:0',
      'post',
      'unlock',
    ])
  })

  it('reports each stage as it enters it', async () => {
    const stages: string[] = []
    const stop = subscribeApproval(() => {
      const s = getApprovalState()
      stages.push(s.kind === 'working' ? s.stage : s.kind)
    })
    await approve(args())
    stop()
    expect(stages).toEqual(['verifying', 'checking', 'funding', 'handing-over', 'done'])
  })

  it('funds what the user asked for, within what they were shown', async () => {
    const a = args({ targetUsdc: 400_000n, ceiling: { ...CEILING, usdcToCard: 400_000n } })
    await approve(a)
    const [plan] = vi.mocked(a.fund.send).mock.calls[0]
    expect(plan.usdcFromMain).toBe(400_000n)
    expect(plan.algoFromMain).toBe(NEW_CARD_ALGO)
  })

  // The generation is the chain's, not a constant: after a revoke the app
  // must get the next key, and the reply must say which it got.
  it('derives and reports the generation the chain gives', async () => {
    const a = args({ fund: fund({}, snapshot({ generation: 3 })) })
    await approve(a)
    expect(a.connectSeed).toHaveBeenCalledWith('https://app.example.com', 3)
    expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved', generation: 3 })
  })

  // Another tab signed in as a different account meanwhile: the worker now
  // derives that account's key, for a generation nobody read as live for it.
  // The seed is in this page's memory by then, so it is wiped, not posted.
  it('posts nothing when the key is not the card that was read and funded', async () => {
    const seed = new Uint8Array(SEED)
    const other = algosdk.encodeAddress(new Uint8Array(32).fill(9))
    const a = args({
      fund: fund({}, snapshot({ card: { ...NEW_CARD, address: other } })),
      connectSeed: vi.fn(async () => ({ seed, publicKey: PUBLIC_KEY })),
    })
    await approve(a)
    expect(postMessage).not.toHaveBeenCalled()
    expect(seed.every((b) => b === 0)).toBe(true)
    expect(getApprovalState()).toEqual({
      kind: 'error',
      message: 'Your ZeroSignal account changed while connecting. Try again.',
    })
  })

  // The page checks the policy before it offers Approve; a caller that did
  // not must still get no key.
  it.each([
    ['no policy', '', 'testnet', 'https://app.example.com'],
    [
      'a list without the origin',
      'https://other.example.com',
      'testnet',
      'https://app.example.com',
    ],
    ['a local origin on mainnet', '*', 'mainnet', 'https://localhost'],
  ] as const)('asks for nothing under %s', async (_name, policy, network, origin) => {
    vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', policy)
    const a = args({ network, request: { ...REQUEST, origin } })
    await approve(a)
    expect(a.assertUserVerification).not.toHaveBeenCalled()
    expect(a.fund.readSnapshot).not.toHaveBeenCalled()
    expectNothingMoved(a)
    expect(getApprovalState()).toEqual({
      kind: 'error',
      message: 'This app is not one that can connect to ZeroSignal yet.',
    })
  })

  // A card is an Algorand account, funded from the Algorand one.
  it('refuses a passkey that pays on Solana, before asking for anything', async () => {
    const a = args({ rail: 'solana' })
    await approve(a)
    expect(a.assertUserVerification).not.toHaveBeenCalled()
    expect(a.withLock).not.toHaveBeenCalled()
    expectNothingMoved(a)
    expect(getApprovalState()).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('pays on Solana'),
    })
  })

  // A funded card whose key has nowhere to go helps nobody.
  it.each([
    ['gone', null],
    ['closed', { postMessage: vi.fn(), closed: true }],
  ])('moves nothing when the app’s window is %s before Approve', async (_name, opener) => {
    setOpener(opener)
    const a = args()
    await approve(a)
    expect(a.assertUserVerification).not.toHaveBeenCalled()
    expect(a.fund.readSnapshot).not.toHaveBeenCalled()
    expectNothingMoved(a)
    expect(getApprovalState()).toEqual({
      kind: 'error',
      message: 'The app’s window has closed. Go back and try again.',
    })
  })

  // A guess here could be a revoked generation, whose key someone else holds.
  it('signs nothing and asks for no key when the chain cannot be read', async () => {
    const a = args({
      fund: fund({
        readSnapshot: vi.fn(async () => {
          throw new Error('algod unreachable')
        }),
      }),
    })
    await approve(a)
    expectNothingMoved(a)
    expect(getApprovalState()).toEqual({
      kind: 'error',
      message: 'Could not check this app’s key. Try again.',
    })
  })

  it('says so when every generation is revoked, and can be retried', async () => {
    const a = args({
      fund: fund({
        readSnapshot: vi
          .fn<ApproveArgs['fund']['readSnapshot']>()
          .mockRejectedValueOnce(new GenerationWalkError('all 64 generations are revoked'))
          .mockResolvedValue(snapshot()),
      }),
    })
    await approve(a)
    expect(getApprovalState()).toEqual({
      kind: 'error',
      message: 'This app has been revoked too many times to connect again.',
    })
    await approve(a)
    expect(getApprovalState()).toMatchObject({ kind: 'done', status: 'approved' })
  })

  it('names the node setting when the algod serves another network', async () => {
    const a = args({
      fund: fund({
        readSnapshot: vi.fn(async () => {
          throw new ConnectWrongNetworkError('mainnet')
        }),
      }),
    })
    await approve(a)
    expectNothingMoved(a)
    expect(getApprovalState()).toMatchObject({
      message: expect.stringContaining('points at another network'),
    })
  })

  it('reads, signs and asks for nothing when UV is refused', async () => {
    const a = args({
      assertUserVerification: vi.fn(async () => {
        throw new Error('cancelled')
      }),
    })
    await approve(a)
    expect(a.withLock).not.toHaveBeenCalled()
    expect(a.fund.readSnapshot).not.toHaveBeenCalled()
    expectNothingMoved(a)
    expect(getApprovalState()).toMatchObject({ kind: 'error' })
  })

  it('asks for neither UV nor a key without the session credential', async () => {
    const a = args({ credentialId: null })
    await approve(a)
    expect(a.assertUserVerification).not.toHaveBeenCalled()
    expect(a.fund.readSnapshot).not.toHaveBeenCalled()
    expectNothingMoved(a)
  })

  // The targetOrigin is the origin binding; the seed must be the worker's,
  // not a zeroed or substituted buffer.
  it('posts the key once, to the requested origin', async () => {
    await approve(args())
    expect(postMessage).toHaveBeenCalledTimes(1)
    const [reply, targetOrigin] = postMessage.mock.calls[0]
    expect(targetOrigin).toBe('https://app.example.com')
    expect(base64urlnopad.decode(reply.seed)).toEqual(SEED)
    expect(reply.address).toBe(CARD)
    expect(reply).toMatchObject({ status: 'approved', nonce: REQUEST.nonce, network: 'testnet' })
    expect(getApprovalState()).toEqual({
      kind: 'done',
      status: 'approved',
      address: CARD,
      usdc: 250_000n,
    })
  })

  // A remounted page reads this state; a second click or a second page
  // instance must not post again, or fund again.
  it('posts and funds nothing more once answered', async () => {
    const a = args()
    await approve(a)
    await approve(a)
    deny(REQUEST)
    expect(postMessage).toHaveBeenCalledTimes(1)
    expect(a.fund.send).toHaveBeenCalledTimes(1)
  })

  it('ignores a second approve while the first is in flight', async () => {
    let release!: () => void
    const first = args({
      assertUserVerification: vi.fn(() => new Promise<void>((r) => (release = r))),
    })
    const pending = approve(first)
    expect(getApprovalState()).toEqual({ kind: 'working', stage: 'verifying', step: 1, of: 4 })
    const second = args()
    await approve(second)
    deny(REQUEST)
    expect(second.assertUserVerification).not.toHaveBeenCalled()
    expect(second.fund.readSnapshot).not.toHaveBeenCalled()
    release()
    await pending
    expect(postMessage).toHaveBeenCalledTimes(1)
    expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved' })
  })

  it('allows a retry after an error', async () => {
    await approve(
      args({
        assertUserVerification: vi.fn(async () => {
          throw new Error('cancelled')
        }),
      }),
    )
    await approve(args())
    expect(postMessage).toHaveBeenCalledTimes(1)
  })
})

describe('approve, funding', () => {
  it('re-issues the key and signs nothing for a card that lacks nothing', async () => {
    const a = args({ fund: fund({}, SET_UP) })
    await approve(a)
    expect(a.fund.send).not.toHaveBeenCalled()
    expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved', address: CARD })
    expect(calls).toEqual([
      `uv:${CREDENTIAL}`,
      'lock',
      'read',
      'record',
      'seed:https://app.example.com:0',
      'post',
      'unlock',
    ])
  })

  it.each([
    [
      'a card switched off',
      snapshot({ cardClass: 'killed' }),
      250_000n,
      'switched off, so it can’t be given anything. Finish switching it off in Settings → App accounts.',
    ],
    ['a card under another key', snapshot({ cardClass: 'foreign' }), 250_000n, 'did not issue'],
    ['more than the account can give', snapshot(), 1_000_001n, 'Lower the amount'],
    [
      'an account with no USDC',
      snapshot({ main: { ...snapshot().main, usdc: null } }),
      250_000n,
      'Add funds',
    ],
    [
      'an account short of ALGO off mainnet',
      snapshot({ main: { ...snapshot().main, balance: 600_000n } }),
      250_000n,
      'needs more ALGO',
    ],
  ])('signs nothing and hands out no key for %s', async (_name, read, targetUsdc, copy) => {
    const a = args({
      fund: fund({}, read),
      targetUsdc,
      ceiling: { ...CEILING, usdcToCard: targetUsdc },
    })
    await approve(a)
    expectNothingMoved(a)
    expect(a.fund.quoteSwap).not.toHaveBeenCalled()
    expect(getApprovalState()).toMatchObject({
      kind: 'error',
      message: expect.stringContaining(copy),
    })
  })

  // The app can take its card's setup apart between approvals; the user
  // agreed to the figures on the page, not to whatever it costs by now.
  it('signs nothing when it would cost more ALGO than the user was shown', async () => {
    const a = args({ ceiling: { ...CEILING, algoFromMain: NEW_CARD_ALGO - 1n } })
    await approve(a)
    expectNothingMoved(a)
    expect(getApprovalState()).toMatchObject({
      message: expect.stringContaining('cost has changed'),
    })
  })

  // The app holds the card's key and can empty the card after the page read
  // it. The same target would then take far more USDC than the page showed.
  it('signs nothing when the app would get more USDC than the user was shown', async () => {
    const a = args({ ceiling: { ...CEILING, usdcToCard: 249_999n } })
    await approve(a)
    expectNothingMoved(a)
    expect(getApprovalState()).toMatchObject({
      message: expect.stringContaining('cost has changed'),
    })
  })

  it('says the account changed when the session is another account’s by the read', async () => {
    const a = args({
      fund: fund({
        readSnapshot: vi.fn(async () => {
          throw new AccountChangedError()
        }),
      }),
    })
    await approve(a)
    expectNothingMoved(a)
    expect(getApprovalState()).toEqual({
      kind: 'error',
      message: 'Your ZeroSignal account changed while connecting. Try again.',
    })
  })

  // runFunding records before it signs anything, so the copy may promise that
  // nothing was sent. And no key goes to an app this device has not recorded.
  it.each([
    ['a card about to be funded', snapshot()],
    ['a card that needs nothing', SET_UP],
  ])('says nothing was sent when %s cannot be saved on this device', async (_name, read) => {
    const a = args({
      fund: fund(
        {
          record: vi.fn(async () => {
            throw new ConnectStoreError('the app list failed: QuotaExceededError')
          }),
        },
        read,
      ),
    })
    await approve(a)
    expect(a.fund.record).toHaveBeenCalledTimes(1)
    expectNothingMoved(a)
    expect(getApprovalState()).toEqual({
      kind: 'error',
      message: 'Could not save this app on this device, so nothing was sent. Try again.',
    })
  })

  it('swaps first on mainnet when the account is short of ALGO, then funds', async () => {
    const short = snapshot({
      network: 'mainnet',
      main: { ...snapshot().main, balance: 1_000_000n },
    })
    const after = snapshot({
      network: 'mainnet',
      main: { ...snapshot().main, balance: 1_000_000n + NEW_CARD_ALGO },
    })
    const readSnapshot = vi
      .fn<ApproveArgs['fund']['readSnapshot']>()
      .mockResolvedValueOnce(short)
      .mockResolvedValue(after)
    const a = args({
      network: 'mainnet',
      fund: fund({ readSnapshot }),
      ceiling: { ...CEILING, swapUsdc: 152_255n },
    })
    const stages: string[] = []
    const stop = subscribeApproval(() => {
      const s = getApprovalState()
      stages.push(s.kind === 'working' ? s.stage : s.kind)
    })
    await approve(a)
    stop()
    expect(calls).toEqual([
      `uv:${CREDENTIAL}`,
      'lock',
      'quote',
      'record',
      'swap',
      'send',
      'seed:https://app.example.com:0',
      'post',
      'unlock',
    ])
    expect(stages).toEqual([
      'verifying',
      'checking',
      'swapping',
      'checking',
      'funding',
      'handing-over',
      'done',
    ])
  })

  describe('a setup swap that does not go through', () => {
    const short = () =>
      snapshot({ network: 'mainnet', main: { ...snapshot().main, balance: 1_000_000n } })
    const swapArgs = (over: Partial<ApproveArgs['fund']>) =>
      args({
        network: 'mainnet',
        ceiling: { ...CEILING, swapUsdc: 152_255n },
        fund: fund(over, short()),
      })
    const unsigned = () =>
      vi.fn(async (): Promise<{ confirmedRound: bigint }> => {
        throw new Error('quote drifted')
      })
    const lostAfterSigning = () =>
      vi.fn(
        async (
          _usdcIn: bigint,
          _minAlgo: bigint,
          onSigned: (ref: { txIds: string[]; firstValid: bigint; lastValid: bigint }) => void,
        ): Promise<{ confirmedRound: bigint }> => {
          onSigned({ txIds: ['SWAPLEG'], firstValid: 5n, lastValid: 15n })
          throw new Error('network changed')
        },
      )
    const stagesDuring = async (a: ApproveArgs) => {
      const stages: string[] = []
      const stop = subscribeApproval(() => {
        const s = getApprovalState()
        if (s.kind === 'working') stages.push(s.stage)
      })
      await approve(a)
      stop()
      return stages
    }
    const NOTHING_LEFT =
      'The conversion of USDC to ALGO did not go through, so nothing left your account. Try again.'

    it('hands out no key, and says nothing left, when the swap fails before it is signed', async () => {
      const a = swapArgs({ swap: unsigned() })
      expect(await stagesDuring(a)).not.toContain('confirming')
      expect(a.fund.send).not.toHaveBeenCalled()
      expect(a.connectSeed).not.toHaveBeenCalled()
      expect(postMessage).not.toHaveBeenCalled()
      expect(getApprovalState()).toEqual({ kind: 'error', message: NOTHING_LEFT })
    })

    it('says nothing left when the watch finds the signed swap expired', async () => {
      const a = swapArgs({
        swap: lostAfterSigning(),
        watchSwap: vi.fn(async () => ({ kind: 'expired' as const })),
      })
      expect((await stagesDuring(a)).at(-1)).toBe('confirming')
      expect(a.connectSeed).not.toHaveBeenCalled()
      expect(getApprovalState()).toEqual({ kind: 'error', message: NOTHING_LEFT })
    })

    // Undecided: it may still land, so the copy must not say it did not.
    it('says it could not confirm the conversion when the watch cannot tell', async () => {
      const a = swapArgs({ swap: lostAfterSigning() })
      expect((await stagesDuring(a)).at(-1)).toBe('confirming')
      expect(a.connectSeed).not.toHaveBeenCalled()
      expect(getApprovalState()).toEqual({
        kind: 'error',
        message:
          'Could not confirm the conversion of USDC to ALGO. Nothing was sent to the app. Wait a minute, then check the amounts and try again.',
      })
    })

    // Every read after the swap answers from a round before it landed.
    it('says the USDC was converted when the account cannot be read after the swap', async () => {
      const a = swapArgs({ swap: vi.fn(async () => ({ confirmedRound: 10n })) })
      await approve(a)
      expect(a.fund.readSnapshot).toHaveBeenCalledTimes(6)
      expect(a.fund.send).not.toHaveBeenCalled()
      expect(a.connectSeed).not.toHaveBeenCalled()
      expect(getApprovalState()).toEqual({
        kind: 'error',
        message:
          'Your USDC was converted to ALGO, but ZeroSignal could not read your account afterwards, so nothing was sent to the app. Check the amounts and try again.',
      })
    })
  })

  // The key is the app's licence to spend the card. An unfunded card's key
  // would read to the app as a working payer.
  it('hands out no key when the fund fails', async () => {
    const a = args({
      fund: fund({
        send: vi.fn(async () => {
          throw new Error('rejected by the network')
        }),
      }),
    })
    await approve(a)
    expect(a.connectSeed).not.toHaveBeenCalled()
    expect(postMessage).not.toHaveBeenCalled()
    expect(getApprovalState()).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('Could not confirm the payment'),
    })
  })

  describe('a fund group that cannot land', () => {
    // Not "nothing left your account": a conversion may already have run in
    // this approval, before the group.
    const NOT_SENT =
      'The payment to the app did not go through, so nothing was sent to the app. Check the amounts and try again.'

    it.each([
      ['never signed', new GroupNotSentError(new Error('cancelled'))],
      ['refused by algod', new GroupRejectedError(400, 'overspend', ['T'])],
      ['expired unseen', new GroupExpiredError(['T'], 20n)],
    ])('says the payment did not go through when the group was %s', async (_name, error) => {
      const a = args({
        fund: fund({
          send: vi.fn(async () => {
            throw error
          }),
        }),
      })
      await approve(a)
      expect(a.connectSeed).not.toHaveBeenCalled()
      expect(postMessage).not.toHaveBeenCalled()
      expect(getApprovalState()).toEqual({ kind: 'error', message: NOT_SENT })
    })

    // It may still land: the copy must not say it did not.
    it('says it could not confirm the payment when the group is undecided', async () => {
      const a = args({
        fund: fund({
          send: vi.fn(async () => {
            throw new GroupUndecidedError(['T'], 20n)
          }),
        }),
      })
      await approve(a)
      expect(a.connectSeed).not.toHaveBeenCalled()
      expect(getApprovalState()).toEqual({
        kind: 'error',
        message:
          'Could not confirm the payment to the app. Wait a minute, then check the amounts and try again.',
      })
    })
  })

  it('says the price could not be had when the quote at Approve fails, and signs nothing', async () => {
    const a = args({
      network: 'mainnet',
      ceiling: { ...CEILING, swapUsdc: 152_255n },
      fund: fund(
        {
          quoteSwap: vi.fn(async (): Promise<bigint> => {
            throw new QuoteFailedError(new Error('router 503'))
          }),
        },
        snapshot({ network: 'mainnet', main: { ...snapshot().main, balance: 1_000_000n } }),
      ),
    })
    await approve(a)
    expectNothingMoved(a)
    expect(a.fund.quoteSwap).toHaveBeenCalledTimes(1)
    expect(getApprovalState()).toEqual({
      kind: 'error',
      message: 'Could not get a price for converting USDC to ALGO. Try again.',
    })
  })

  it('says the account is funded when the app’s window closes during the fund', async () => {
    const a = args({
      fund: fund({
        send: vi.fn(async () => {
          setOpener({ postMessage, closed: true })
        }),
      }),
    })
    await approve(a)
    expect(postMessage).not.toHaveBeenCalled()
    expect(getApprovalState()).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('Its account is funded'),
    })
  })

  it('does not claim a fund when the window closes and nothing was sent', async () => {
    const a = args({
      fund: fund({
        readSnapshot: vi.fn(async () => {
          setOpener(null)
          return SET_UP
        }),
      }),
    })
    await approve(a)
    expect(getApprovalState()).toEqual({
      kind: 'error',
      message: 'The app’s window has closed. Go back and try again.',
    })
  })

  // The card is funded by then. The copy must not promise that approving again
  // sends nothing: the app may have spent in between, and the page says what a
  // retry would send.
  it('says the account is funded when the key cannot be derived after the fund', async () => {
    const a = args({
      connectSeed: vi.fn(async () => {
        throw new Error('worker gone')
      }),
    })
    await approve(a)
    expect(a.fund.send).toHaveBeenCalledTimes(1)
    expect(postMessage).not.toHaveBeenCalled()
    expect(getApprovalState()).toMatchObject({
      message: expect.stringContaining('funded, but its key could not be created'),
    })
  })

  it.each([
    ['busy', 'busy with your account in another tab'],
    ['unsupported', 'missing a feature'],
  ] as const)('reads and signs nothing when the lock is %s', async (reason, copy) => {
    const a = args({
      withLock: vi.fn(async () => {
        throw new ConnectLockError(reason)
      }) as ApproveArgs['withLock'],
    })
    await approve(a)
    expect(a.fund.readSnapshot).not.toHaveBeenCalled()
    expectNothingMoved(a)
    expect(getApprovalState()).toMatchObject({ message: expect.stringContaining(copy) })
  })

  it('holds the lock until the key has been posted', async () => {
    await approve(args())
    expect(calls.indexOf('post')).toBeLessThan(calls.indexOf('unlock'))
    expect(calls.indexOf('lock')).toBeLessThan(calls.indexOf('read'))
  })

  it('releases the lock on a failure, so the next approve can run', async () => {
    const a = args({
      fund: fund({
        send: vi.fn(async () => {
          throw new Error('rejected')
        }),
      }),
    })
    await approve(a)
    expect(calls.at(-1)).toBe('unlock')
    await approve(args())
    expect(getApprovalState()).toMatchObject({ kind: 'done', status: 'approved' })
  })
})

// One prompt per connect: a sign-in or unlock this window just ran is the
// verification, so Approve does not ask again. Nothing else may stand in for it.
describe('approve after verifying in this window', () => {
  it('skips the UV prompt for the account that just verified here', async () => {
    markVerifiedHere(ACCOUNT)
    const a = args()
    await approve(a)
    expect(a.assertUserVerification).not.toHaveBeenCalled()
    expect(postMessage).toHaveBeenCalledTimes(1)
  })

  it('still prompts when another account verified here', async () => {
    markVerifiedHere('SOMEONEELSE')
    const a = args()
    await approve(a)
    expect(a.assertUserVerification).toHaveBeenCalledWith(CREDENTIAL)
  })

  it('still prompts once the verification is no longer fresh', async () => {
    vi.useFakeTimers()
    markVerifiedHere(ACCOUNT)
    vi.advanceTimersByTime(VERIFIED_HERE_MS + 1)
    const a = args()
    await approve(a)
    expect(a.assertUserVerification).toHaveBeenCalledWith(CREDENTIAL)
  })

  it('accepts it at the edge of the window', async () => {
    vi.useFakeTimers()
    markVerifiedHere(ACCOUNT)
    vi.advanceTimersByTime(VERIFIED_HERE_MS)
    const a = args()
    await approve(a)
    expect(a.assertUserVerification).not.toHaveBeenCalled()
  })

  // Spent by the first Approve, whatever its outcome: a retry after an error
  // is a new decision and gets its own prompt.
  it('is spent by the first approve', async () => {
    markVerifiedHere(ACCOUNT)
    await approve(args({ fund: fund({}, snapshot({ cardClass: 'foreign' })) }))
    expect(getApprovalState()).toMatchObject({ kind: 'error' })
    const retry = args()
    await approve(retry)
    expect(retry.assertUserVerification).toHaveBeenCalledWith(CREDENTIAL)
  })

  // A sign-in resolves only after its funding leg, so its record can land
  // after an Approve the user already started and cancelled.
  it('ignores a verification recorded after Approve was pressed', async () => {
    await approve(
      args({
        assertUserVerification: vi.fn(async () => {
          throw new Error('cancelled')
        }),
      }),
    )
    markVerifiedHere(ACCOUNT)
    const retry = args()
    await approve(retry)
    expect(retry.assertUserVerification).toHaveBeenCalledWith(CREDENTIAL)
  })

  it('treats a record from the future (clock stepped back) as stale', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000_000)
    markVerifiedHere(ACCOUNT)
    vi.setSystemTime(10_000_000 - 1)
    const a = args()
    await approve(a)
    expect(a.assertUserVerification).toHaveBeenCalledWith(CREDENTIAL)
  })

  it('never stands in for a missing session credential', async () => {
    markVerifiedHere(ACCOUNT)
    const a = args({ credentialId: null })
    await approve(a)
    expect(a.connectSeed).not.toHaveBeenCalled()
    expect(postMessage).not.toHaveBeenCalled()
  })
})

describe('approve, what the card holds once connected', () => {
  // The app can add to its own card; a reconnect that sends nothing must not
  // tell the user it holds less than it does.
  it('says what the card holds when that is more than the target', async () => {
    const richer = snapshot({ ...SET_UP, card: { ...SET_UP.card, usdc: 400_000n } })
    const a = args({ fund: fund({}, richer) })
    await approve(a)
    expect(a.fund.send).not.toHaveBeenCalled()
    expect(getApprovalState()).toMatchObject({ status: 'approved', usdc: 400_000n })
  })

  // A group that only refills the card's deposit leaves its USDC as it was.
  it('says what the card holds when a group refilled only its deposit', async () => {
    const richer = snapshot({
      ...SET_UP,
      card: { ...SET_UP.card, usdc: 400_000n },
      deposit: { algoBalance: 0n, openTickets: 0n },
    })
    const a = args({ fund: fund({}, richer) })
    await approve(a)
    expect(a.fund.send).toHaveBeenCalledTimes(1)
    expect(vi.mocked(a.fund.send).mock.calls[0][0].usdcFromMain).toBe(0n)
    expect(getApprovalState()).toMatchObject({ status: 'approved', usdc: 400_000n })
  })

  it('says the target when the approval brought the card to it', async () => {
    await approve(args({ targetUsdc: 250_000n }))
    expect(getApprovalState()).toMatchObject({ status: 'approved', usdc: 250_000n })
  })
})

describe('deny', () => {
  it('posts a denial to the requested origin, once', () => {
    deny(REQUEST)
    deny(REQUEST)
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: 'denied', nonce: REQUEST.nonce }),
      'https://app.example.com',
    )
    expect(getApprovalState()).toEqual({
      kind: 'done',
      status: 'denied',
      told: true,
      sent: null,
      converted: false,
    })
  })

  it('says the app was not told when its window has gone', () => {
    setOpener(null)
    deny(REQUEST)
    expect(getApprovalState()).toEqual({
      kind: 'done',
      status: 'denied',
      told: false,
      sent: null,
      converted: false,
    })
  })

  // The group landed and the key never reached the app: a cancel now leaves
  // money in the card, and the page must say how much and what to do.
  it('carries what reached the card into a cancel after a failed handover', async () => {
    const a = args({
      connectSeed: vi.fn(async () => {
        throw new Error('worker gone')
      }),
    })
    await approve(a)
    const [plan] = vi.mocked(a.fund.send).mock.calls[0]
    const toCard = plan.legs.reduce(
      (sum, leg) => (leg.kind === 'pay-card' ? sum + leg.amount : sum),
      0n,
    )
    // Only what pays the card: the group's fee goes to the network.
    expect(toCard).toBeLessThan(plan.algoFromMain)
    deny(REQUEST)
    expect(getApprovalState()).toEqual({
      kind: 'done',
      status: 'denied',
      told: true,
      sent: { usdc: plan.usdcFromMain, algo: toCard },
      converted: false,
    })
    expect(plan.usdcFromMain).toBe(250_000n)
  })

  // A send that fails without proof it can never land may still land: a
  // cancel must not then say nothing was sent, nor close by itself.
  it.each([
    ['an error that proves nothing', () => new Error('timed out')],
    ['an undecided group', () => new GroupUndecidedError(['TX'], 9n)],
  ])('says a payment may still go through after %s from the send', async (_name, error) => {
    const a = args({
      fund: fund({
        send: vi.fn(async () => {
          throw error()
        }),
      }),
    })
    await approve(a)
    expect(getApprovalState()).toMatchObject({ kind: 'error' })
    deny(REQUEST)
    expect(getApprovalState()).toMatchObject({ status: 'denied', sent: 'unknown' })
  })

  it.each([
    ['not sent', () => new GroupNotSentError(new Error('no'))],
    ['refused by algod', () => new GroupRejectedError(400, 'overspend', ['TX'])],
    ['expired', () => new GroupExpiredError(['TX'], 9n)],
  ])('says nothing was sent after a group %s', async (_name, error) => {
    const a = args({
      fund: fund({
        send: vi.fn(async () => {
          throw error()
        }),
      }),
    })
    await approve(a)
    deny(REQUEST)
    expect(getApprovalState()).toMatchObject({ status: 'denied', sent: null, converted: false })
  })

  // A swap that ran moved USDC into the account's own ALGO: the cancel must
  // not say nothing left the account, even when nothing reached the app.
  describe('after a setup swap', () => {
    const short = () =>
      snapshot({ network: 'mainnet', main: { ...snapshot().main, balance: 1_000_000n } })
    const after = () =>
      snapshot({
        network: 'mainnet',
        main: { ...snapshot().main, balance: 1_000_000n + NEW_CARD_ALGO },
      })
    const swapping = (over: Partial<ApproveArgs['fund']>) => {
      const readSnapshot = vi
        .fn<ApproveArgs['fund']['readSnapshot']>()
        .mockResolvedValueOnce(short())
        .mockResolvedValue(after())
      return args({
        network: 'mainnet',
        ceiling: { ...CEILING, swapUsdc: 152_255n },
        fund: fund({ readSnapshot, ...over }),
      })
    }

    it('says a conversion ran when the group after it was refused', async () => {
      await approve(
        swapping({
          send: vi.fn(async () => {
            throw new GroupRejectedError(400, 'overspend', ['TX'])
          }),
        }),
      )
      deny(REQUEST)
      expect(getApprovalState()).toMatchObject({ sent: null, converted: true })
    })

    it('says a conversion may have run when the swap’s fate is unknown', async () => {
      await approve(
        swapping({
          swap: vi.fn(async (_usdcIn, _minAlgo, onSigned) => {
            onSigned({ txIds: ['SWAPLEG'], firstValid: 5n, lastValid: 15n })
            throw new Error('network changed')
          }),
        }),
      )
      deny(REQUEST)
      expect(getApprovalState()).toMatchObject({ sent: null, converted: true })
    })

    // The swap landed; the approval then stopped without a throw.
    it('says a conversion ran when the approval was refused after it', async () => {
      const readSnapshot = vi
        .fn<ApproveArgs['fund']['readSnapshot']>()
        .mockResolvedValueOnce(short())
        // Another account by the time of the read after the swap.
        .mockResolvedValue(
          snapshot({
            network: 'mainnet',
            main: { ...after().main, address: algosdk.encodeAddress(new Uint8Array(32).fill(9)) },
          }),
        )
      const a = args({
        network: 'mainnet',
        ceiling: { ...CEILING, swapUsdc: 152_255n },
        fund: fund({ readSnapshot }),
      })
      await approve(a)
      expect(a.fund.swap).toHaveBeenCalledTimes(1)
      expect(a.fund.send).not.toHaveBeenCalled()
      deny(REQUEST)
      expect(getApprovalState()).toMatchObject({ sent: null, converted: true })
    })

    it('says no conversion ran when the swap was never signed', async () => {
      const a = swapping({
        swap: vi.fn(async () => {
          throw new Error('quote drifted')
        }),
      })
      await approve(a)
      expect(a.fund.send).not.toHaveBeenCalled()
      deny(REQUEST)
      expect(getApprovalState()).toMatchObject({ sent: null, converted: false })
    })

    // The bar counts the swap's step, and never slides back when the account
    // is read again after it.
    it('counts five steps, and holds the third through the read after the swap', async () => {
      const steps: string[] = []
      const stop = subscribeApproval(() => {
        const s = getApprovalState()
        if (s.kind === 'working') steps.push(`${s.stage} ${s.step}/${s.of}`)
      })
      await approve(swapping({}))
      stop()
      expect(steps).toEqual([
        'verifying 1/5',
        'checking 2/5',
        'swapping 3/5',
        'checking 3/5',
        'funding 4/5',
        'handing-over 5/5',
      ])
    })
  })

  // Two approvals on one page, each landing and each failing at the handover:
  // the cancel counts both.
  it('adds up what each approval on the page put in the card', async () => {
    const failing = () =>
      args({
        connectSeed: vi.fn(async () => {
          throw new Error('worker gone')
        }),
      })
    const first = failing()
    await approve(first)
    const second = failing()
    await approve(second)
    const [a] = vi.mocked(first.fund.send).mock.calls[0]
    const [b] = vi.mocked(second.fund.send).mock.calls[0]
    const toCard = (plan: typeof a) =>
      plan.legs.reduce((sum, leg) => (leg.kind === 'pay-card' ? sum + leg.amount : sum), 0n)
    deny(REQUEST)
    expect(getApprovalState()).toMatchObject({
      sent: { usdc: a.usdcFromMain + b.usdcFromMain, algo: toCard(a) + toCard(b) },
    })
    expect(a.usdcFromMain).toBeGreaterThan(0n)
  })

  // Something that only may have happened never outranks what is known to.
  it('keeps what is known to have landed over a later send whose fate is unknown', async () => {
    const first = args({
      connectSeed: vi.fn(async () => {
        throw new Error('worker gone')
      }),
    })
    await approve(first)
    const [plan] = vi.mocked(first.fund.send).mock.calls[0]
    const second = args({
      fund: fund({
        send: vi.fn(async () => {
          throw new Error('timed out')
        }),
      }),
    })
    await approve(second)
    deny(REQUEST)
    expect(getApprovalState()).toMatchObject({ sent: { usdc: plan.usdcFromMain } })
  })

  it('says nothing was sent after an approval refused at its checks', async () => {
    const a = args({ ceiling: { ...CEILING, usdcToCard: 0n } })
    await approve(a)
    expect(a.fund.send).not.toHaveBeenCalled()
    deny(REQUEST)
    expect(getApprovalState()).toMatchObject({ status: 'denied', sent: null })
  })
})
