import algosdk from 'algosdk'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import type { Network } from '../algorand/algod'
import { FIXED_MIN_USDC_RESERVE_MICROUSDC } from '../funding/convert'
import type { AccountSnapshot } from './chain'
import type { CardFundingPlan } from './fund-plan'
import { GenerationWalkError } from './generation'
import {
  AccountChangedError,
  AfterSwapReadError,
  PinnedCardError,
  SwapFailedError,
  SWAP_SETTLE_PAUSE_MS,
  SWAP_SETTLE_READS,
  deriveFunding,
  paddedSwapAlgo,
  priceFunding,
  readFundOffer,
  runFunding,
  runFundingAdding,
  swapCeilingUsdc,
  swapWithinCeiling,
  usdcForAlgo,
  type FundCeiling,
  type FundDeps,
  type FundSnapshot,
} from './fund'
import type { SwapRef, SwapVerdict } from './swap-watch'

const MAIN = algosdk.encodeAddress(new Uint8Array(32).fill(1))
const CARD = algosdk.encodeAddress(new Uint8Array(32).fill(55))
const OTHER = algosdk.encodeAddress(new Uint8Array(32).fill(2))

const RESERVE = FIXED_MIN_USDC_RESERVE_MICROUSDC
const MAIN_MBR = 471_000n
// A new card's whole group: 964,700 to the card and five fees.
const NEW_CARD_ALGO = 969_700n
// The round every read is at, unless a test says otherwise, and the round a
// swap reports confirming in.
const ROUND = 50_000n

const NEW_CARD: AccountSnapshot = {
  address: CARD,
  balance: 0n,
  minBalance: 100_000n,
  authAddress: null,
  usdc: null,
  escrowOptedIn: false,
  round: ROUND,
}
const SET_UP_CARD: AccountSnapshot = {
  address: CARD,
  balance: 481_000n,
  minBalance: 471_000n,
  authAddress: null,
  usdc: 250_000n,
  escrowOptedIn: true,
  round: ROUND,
}
const FULL_POOL = { algoBalance: 483_700n, openTickets: 0n }

function main(over: Partial<AccountSnapshot> = {}): AccountSnapshot {
  return {
    address: MAIN,
    balance: 1_000_000n,
    minBalance: MAIN_MBR,
    authAddress: null,
    usdc: RESERVE + 1_000_000n,
    escrowOptedIn: true,
    round: ROUND,
    ...over,
  }
}

function snapshot(over: Partial<FundSnapshot> = {}): FundSnapshot {
  return {
    network: 'mainnet',
    generation: 0,
    main: main(),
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

const setUp = (over: Partial<FundSnapshot> = {}) =>
  snapshot({ card: SET_UP_CARD, cardClass: 'live', deposit: FULL_POOL, quotaDue: 0n, ...over })

describe('deriveFunding, whether the account must buy ALGO first', () => {
  // Paying for the group must not leave the account under the level the
  // autoswap refills at (0.5 ALGO), or the chat tab spends the USDC reserve
  // on that refill a moment later.
  it.each([
    ['one below', 500_000n + NEW_CARD_ALGO - 1n, true],
    ['at', 500_000n + NEW_CARD_ALGO, false],
    ['one above', 500_000n + NEW_CARD_ALGO + 1n, false],
  ])('with a balance %s what keeps it at the refill level, swap is %s', (_n, balance, swaps) => {
    const f = deriveFunding(snapshot({ main: main({ balance }) }), 250_000n)
    expect(f.plan.algoFromMain).toBe(NEW_CARD_ALGO)
    expect(f.swapAlgo > 0n).toBe(swaps)
  })

  it('sizes the swap as the refill would be: to 1 ALGO, with the group’s ALGO on top', () => {
    const f = deriveFunding(snapshot({ main: main({ balance: 1_000_000n }) }), 250_000n)
    expect(f.swapAlgo).toBe(NEW_CARD_ALGO)
    const low = deriveFunding(snapshot({ main: main({ balance: 600_000n }) }), 250_000n)
    expect(low.swapAlgo).toBe(1_000_000n + NEW_CARD_ALGO - 600_000n)
  })

  // A two-fee top-up from an account sitting just above the refill level
  // must not become a swap for a few thousand µALGO.
  it('never sizes a swap smaller than the refill itself', () => {
    const f = deriveFunding(setUp({ main: main({ balance: 501_000n }) }), 500_000n)
    expect(f.plan.algoFromMain).toBe(2_000n)
    expect(f.swapAlgo).toBe(1_000_000n + 2_000n - 501_000n)
  })

  it('keeps an account with a high minimum balance above that minimum', () => {
    const heavy = main({ balance: 2_000_000n, minBalance: 1_500_000n })
    const f = deriveFunding(snapshot({ main: heavy }), 250_000n)
    expect(f.swapAlgo).toBe(1_500_000n + NEW_CARD_ALGO - 2_000_000n)
  })

  it('asks for no swap when no ALGO leaves the account', () => {
    const f = deriveFunding(setUp({ main: main({ balance: MAIN_MBR }) }), 250_000n)
    expect(f.plan.legs).toEqual([])
    expect(f.swapAlgo).toBe(0n)
  })
})

describe('swap arithmetic', () => {
  it('pads the ALGO asked for by 3%, rounding up', () => {
    expect(paddedSwapAlgo(1_000_000n)).toBe(1_030_000n)
    expect(paddedSwapAlgo(1n)).toBe(2n)
    expect(paddedSwapAlgo(739_100n)).toBe(761_273n)
  })

  it('prices ALGO in USDC, rounding up', () => {
    expect(usdcForAlgo(1_000_000n, 200_000n)).toBe(200_000n)
    expect(usdcForAlgo(1n, 200_000n)).toBe(1n)
    expect(usdcForAlgo(761_273n, 200_000n)).toBe(152_255n)
  })

  it('lets a swap cost up to 5% more than shown, and no more', () => {
    expect(swapWithinCeiling(105_000n, 100_000n)).toBe(true)
    expect(swapWithinCeiling(105_001n, 100_000n)).toBe(false)
    expect(swapWithinCeiling(1n, 0n)).toBe(false)
    expect(swapWithinCeiling(0n, 0n)).toBe(true)
  })

  it('names the dearest swap the ceiling lets through', () => {
    expect(swapCeilingUsdc(100_000n)).toBe(105_000n)
    expect(swapCeilingUsdc(152_255n)).toBe(159_867n)
    expect(swapCeilingUsdc(0n)).toBe(0n)
    // The two agree: the named ceiling passes, one more does not.
    for (const shown of [1n, 19n, 100_000n, 152_255n]) {
      expect(swapWithinCeiling(swapCeilingUsdc(shown), shown)).toBe(true)
      expect(swapWithinCeiling(swapCeilingUsdc(shown) + 1n, shown)).toBe(false)
    }
  })
})

describe('priceFunding', () => {
  const RATE = 200_000n // µUSDC per ALGO

  it('prices a new card: the setup swap, the allowance, and what is left to give', () => {
    const p = priceFunding(snapshot(), RATE, 250_000n)
    expect(p.swapAlgo).toBe(NEW_CARD_ALGO)
    expect(p.swapUsdc).toBe(199_759n)
    expect(p.usdcFromMain).toBe(250_000n + 199_759n)
    // Room is left for a swap 5% dearer than the one shown.
    expect(p.maxTargetUsdc).toBe(1_000_000n - 209_746n)
    expect(p.swapAlgoBought).toBe(998_791n)
    expect(p.algoChange).toBe(998_791n - NEW_CARD_ALGO)
    expect(p.refusal).toBeNull()
  })

  it('offers a maximum that Approve accepts and one more that it refuses', () => {
    const s = snapshot()
    const max = priceFunding(s, RATE, 0n).maxTargetUsdc
    expect(priceFunding(s, RATE, max).refusal).toBeNull()
    expect(priceFunding(s, RATE, max + 1n).refusal).toBe('over-max')
  })

  it('prices no swap when the account holds the ALGO', () => {
    const p = priceFunding(snapshot({ main: main({ balance: 3_000_000n }) }), RATE, 250_000n)
    expect(p.swapUsdc).toBe(0n)
    expect(p.usdcFromMain).toBe(250_000n)
    expect(p.maxTargetUsdc).toBe(1_000_000n)
  })

  // What the page says leaves the account has an ALGO side too: the swap is
  // sized to the autoswap's target, not to the group.
  it.each([
    ['at the autoswap target', 1_000_000n, 969_700n, 998_791n - 969_700n],
    ['above it, short of the group', 1_200_000n, 769_700n, 792_791n - 969_700n],
    ['well under it', 600_000n, 1_369_700n, 1_410_791n - 969_700n],
  ])('with the account %s, reports the change in its own ALGO', (_n, balance, swapAlgo, change) => {
    const p = priceFunding(snapshot({ main: main({ balance }) }), RATE, 250_000n)
    expect(p.swapAlgo).toBe(swapAlgo)
    expect(p.swapAlgoBought).toBe(paddedSwapAlgo(swapAlgo))
    expect(p.algoChange).toBe(change)
  })

  it('reports the whole group as leaving when nothing is swapped', () => {
    const p = priceFunding(snapshot({ main: main({ balance: 3_000_000n }) }), RATE, 250_000n)
    expect(p.swapAlgoBought).toBe(0n)
    expect(p.algoChange).toBe(-NEW_CARD_ALGO)
  })

  it('counts what the card already holds toward the maximum', () => {
    const p = priceFunding(setUp({ main: main({ balance: 3_000_000n }) }), RATE, 250_000n)
    expect(p.maxTargetUsdc).toBe(250_000n + 1_000_000n)
    expect(p.usdcFromMain).toBe(0n)
  })

  it.each([
    ['killed', 'card-killed'],
    ['foreign', 'card-foreign'],
  ] as const)('refuses a %s card', (cardClass, refusal) => {
    expect(priceFunding(setUp({ cardClass }), RATE, 250_000n).refusal).toBe(refusal)
  })

  it('says needs-algo off mainnet when the account is short', () => {
    expect(priceFunding(snapshot({ network: 'testnet' }), null, 250_000n).refusal).toBe(
      'needs-algo',
    )
  })

  it('says no-usdc for an account with nothing to give', () => {
    const s = snapshot({ main: main({ balance: 3_000_000n, usdc: null }) })
    expect(priceFunding(s, RATE, 250_000n).refusal).toBe('no-usdc')
  })

  it('refuses nothing for a card that needs nothing, whatever the account holds', () => {
    const s = setUp({ main: main({ balance: MAIN_MBR, usdc: null }), network: 'testnet' })
    expect(priceFunding(s, null, 250_000n).refusal).toBeNull()
  })
})

// --- runFunding -------------------------------------------------------------

const CEILING: FundCeiling = {
  algoFromMain: NEW_CARD_ALGO,
  usdcToCard: 250_000n,
  swapUsdc: 152_255n,
}
// What the page would have shown for another amount to a new card.
const shownFor = (usdcToCard: bigint): FundCeiling => ({ ...CEILING, usdcToCard })

function deps(snapshots: FundSnapshot[], over: Partial<FundDeps> = {}) {
  const calls: string[] = []
  let read = 0
  const d = {
    readSnapshot: vi.fn(async () => {
      calls.push('read')
      return snapshots[Math.min(read++, snapshots.length - 1)]
    }),
    quoteSwap: vi.fn(async (algo: bigint) => {
      calls.push(`quote:${algo}`)
      return 152_255n
    }),
    // A fresh note per call, so a test can tell which record a send carried.
    record: vi.fn(async (_snapshot: FundSnapshot) => {
      calls.push('record')
      return { note: new Uint8Array([calls.length]) }
    }),
    swap: vi.fn(async (usdcIn: bigint, minAlgo: bigint, _onSigned: (ref: SwapRef) => void) => {
      calls.push(`swap:${usdcIn}:${minAlgo}`)
      return { confirmedRound: ROUND }
    }),
    watchSwap: vi.fn(async (_ref: SwapRef, _network: Network): Promise<SwapVerdict> => {
      calls.push('watch')
      return { kind: 'unknown' }
    }),
    send: vi.fn(async (_plan: CardFundingPlan, _snapshot: FundSnapshot, _note: Uint8Array) => {
      calls.push('send')
    }),
    pause: vi.fn(async (ms: number) => {
      calls.push(`pause:${ms}`)
    }),
    onStage: vi.fn((stage: string) => {
      calls.push(`stage:${stage}`)
    }),
    ...over,
  } satisfies FundDeps
  return { d, calls }
}

// What the account holds once the swap has landed.
const AFTER_SWAP = snapshot({
  main: main({ balance: 1_000_000n + NEW_CARD_ALGO, usdc: RESERVE + 1_000_000n - 152_255n }),
})

describe('runFunding, an account that holds the ALGO', () => {
  const rich = snapshot({ main: main({ balance: 3_000_000n }) })

  it('reads, then sends, and never asks the router', async () => {
    const { d, calls } = deps([rich])
    const out = await runFunding(250_000n, CEILING, d)
    // The plan it reports is the one it sent: the page says what went from it.
    expect(out).toEqual({
      kind: 'funded',
      snapshot: rich,
      plan: vi.mocked(d.send).mock.calls[0][0],
    })
    expect(calls).toEqual(['stage:checking', 'read', 'record', 'stage:funding', 'send'])
    expect(d.quoteSwap).not.toHaveBeenCalled()
    expect(d.swap).not.toHaveBeenCalled()
  })

  it('sends the plan for the target, built from the snapshot it read', async () => {
    const { d } = deps([rich])
    await runFunding(250_000n, CEILING, d)
    const [plan, from] = vi.mocked(d.send).mock.calls[0]
    expect(plan.usdcFromMain).toBe(250_000n)
    expect(from).toBe(rich)
  })

  it('signs nothing for a card that needs nothing', async () => {
    const s = setUp()
    const { d, calls } = deps([s])
    expect(await runFunding(250_000n, CEILING, d)).toEqual({ kind: 'nothing-to-send', snapshot: s })
    expect(calls).toEqual(['stage:checking', 'read', 'record'])
  })

  it('refuses a target past what the account can spend, before signing', async () => {
    const { d } = deps([rich])
    expect(await runFunding(1_000_001n, shownFor(1_000_001n), d)).toEqual({
      kind: 'refused',
      reason: 'over-max',
    })
    expect(await runFunding(1_000_000n, shownFor(1_000_000n), d)).toMatchObject({
      kind: 'funded',
    })
    expect(d.send).toHaveBeenCalledTimes(1)
  })

  it('refuses an account with no USDC, before signing', async () => {
    const { d } = deps([snapshot({ main: main({ balance: 3_000_000n, usdc: null }) })])
    expect(await runFunding(250_000n, CEILING, d)).toEqual({ kind: 'refused', reason: 'no-usdc' })
    expect(d.send).not.toHaveBeenCalled()
  })

  it.each([
    ['killed', 'card-killed'],
    ['foreign', 'card-foreign'],
  ] as const)('refuses a %s card before anything else', async (cardClass, reason) => {
    const { d, calls } = deps([setUp({ cardClass, card: { ...SET_UP_CARD, usdc: 0n } })])
    expect(await runFunding(250_000n, CEILING, d)).toEqual({ kind: 'refused', reason })
    expect(calls).toEqual(['stage:checking', 'read', 'record'])
  })

  // "Nothing to send" ends in the key being handed over, so a card that needs
  // nothing must still be refused for what it is.
  it.each([
    ['killed', 'card-killed'],
    ['foreign', 'card-foreign'],
  ] as const)('refuses a %s card that needs nothing', async (cardClass, reason) => {
    const { d, calls } = deps([setUp({ cardClass })])
    expect(await runFunding(250_000n, CEILING, d)).toEqual({ kind: 'refused', reason })
    expect(calls).toEqual(['stage:checking', 'read', 'record'])
  })

  // The app can take the card's setup apart between approvals. The user
  // approved what the page showed, not whatever the card needs by now.
  it('refuses when the group needs more ALGO than the user was shown', async () => {
    const { d } = deps([rich])
    const out = await runFunding(250_000n, { ...CEILING, algoFromMain: NEW_CARD_ALGO - 1n }, d)
    expect(out).toEqual({ kind: 'refused', reason: 'costs-more' })
    expect(d.send).not.toHaveBeenCalled()
  })
})

// The app holds the card's key. It can empty the card after the page has read
// it and before the user clicks: the same target then needs far more USDC than
// the page showed.
describe('runFunding, a card emptied between the page and the click', () => {
  const rich = main({ balance: 3_000_000n })
  // The page read a card holding $0.25 and showed a top-up of one base unit.
  const shown: FundCeiling = { algoFromMain: 2_000n, usdcToCard: 1n, swapUsdc: 0n }
  const emptied = setUp({ main: rich, card: { ...SET_UP_CARD, usdc: 0n } })

  it('sends what was shown when the card is as the page read it', async () => {
    const { d } = deps([setUp({ main: rich })])
    expect(await runFunding(250_001n, shown, d)).toMatchObject({ kind: 'funded' })
    const [plan] = vi.mocked(d.send).mock.calls[0]
    expect(plan.usdcFromMain).toBe(1n)
  })

  it('refuses, with nothing signed, when the same target now needs more USDC', async () => {
    const { d } = deps([emptied])
    expect(await runFunding(250_001n, shown, d)).toEqual({ kind: 'refused', reason: 'costs-more' })
    expect(d.send).not.toHaveBeenCalled()
  })

  it('holds the USDC to exactly what was shown', async () => {
    const { d } = deps([setUp({ main: rich })])
    expect(await runFunding(250_002n, shown, d)).toMatchObject({ reason: 'costs-more' })
    expect(await runFunding(250_001n, shown, d)).toMatchObject({ kind: 'funded' })
    expect(d.send).toHaveBeenCalledTimes(1)
  })

  it('refuses when the card is emptied while the swap runs', async () => {
    const short = setUp({ main: main({ balance: 501_000n }) })
    const after = setUp({
      main: main({ balance: 1_002_000n }),
      card: { ...SET_UP_CARD, usdc: 0n },
    })
    const { d } = deps([short, after])
    const out = await runFunding(250_001n, { ...shown, swapUsdc: 152_255n }, d)
    expect(d.swap).toHaveBeenCalledTimes(1)
    expect(out).toEqual({ kind: 'refused', reason: 'costs-more' })
    expect(d.send).not.toHaveBeenCalled()
  })
})

describe('runFunding, an account short of ALGO on mainnet', () => {
  it('quotes, swaps, reads again, then sends', async () => {
    const { d, calls } = deps([snapshot(), AFTER_SWAP])
    const out = await runFunding(250_000n, CEILING, d)
    expect(out).toEqual({
      kind: 'funded',
      snapshot: AFTER_SWAP,
      plan: vi.mocked(d.send).mock.calls[0][0],
    })
    expect(calls).toEqual([
      'stage:checking',
      'read',
      `quote:${paddedSwapAlgo(NEW_CARD_ALGO)}`,
      'record',
      'stage:swapping',
      `swap:152255:${NEW_CARD_ALGO}`,
      'stage:checking',
      'read',
      'stage:funding',
      'send',
    ])
  })

  // The router's real quote must reach the ALGO needed, unpadded: the swap
  // dep refuses a quote under this before it signs.
  it('gives the swap the unpadded ALGO as its floor', async () => {
    const { d } = deps([snapshot(), AFTER_SWAP])
    await runFunding(250_000n, CEILING, d)
    expect(d.swap).toHaveBeenCalledWith(152_255n, NEW_CARD_ALGO, expect.any(Function))
  })

  it('refuses a swap more than 5% dearer than shown, before swapping', async () => {
    const { d } = deps([snapshot(), AFTER_SWAP], {
      quoteSwap: vi.fn(async () => (152_255n * 105n) / 100n + 1n),
    })
    expect(await runFunding(250_000n, CEILING, d)).toEqual({
      kind: 'refused',
      reason: 'costs-more',
    })
    expect(d.swap).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
  })

  it('refuses a swap the user was shown none of', async () => {
    const { d } = deps([snapshot(), AFTER_SWAP])
    const out = await runFunding(250_000n, { ...CEILING, swapUsdc: 0n }, d)
    expect(out).toEqual({ kind: 'refused', reason: 'costs-more' })
    expect(d.swap).not.toHaveBeenCalled()
  })

  it('counts the swap against what the account can spend, before swapping', async () => {
    const { d } = deps([snapshot(), AFTER_SWAP])
    const max = 1_000_000n - 152_255n
    expect(await runFunding(max + 1n, shownFor(max + 1n), d)).toEqual({
      kind: 'refused',
      reason: 'over-max',
    })
    expect(d.swap).not.toHaveBeenCalled()
    expect(await runFunding(max, shownFor(max), d)).toMatchObject({ kind: 'funded' })
  })

  // The page's "Up to" must be an amount Approve takes, even when the real
  // quote comes back as dear as the ceiling allows.
  it('funds the maximum the page offers, with the swap at the top of its drift', async () => {
    const s = snapshot()
    const offered = priceFunding(s, 200_000n, 0n).maxTargetUsdc
    const price = priceFunding(s, 200_000n, offered)
    expect(price.refusal).toBeNull()
    const dear = swapCeilingUsdc(price.swapUsdc)
    const { d } = deps(
      [s, { ...AFTER_SWAP, main: { ...AFTER_SWAP.main, usdc: RESERVE + 1_000_000n - dear } }],
      { quoteSwap: vi.fn(async () => dear) },
    )
    const out = await runFunding(
      offered,
      {
        algoFromMain: price.plan.algoFromMain,
        usdcToCard: price.plan.usdcFromMain,
        swapUsdc: price.swapUsdc,
      },
      d,
    )
    expect(out).toMatchObject({ kind: 'funded' })
  })

  it('stops when the swap bought too little for the group to land', async () => {
    const thin = snapshot({ main: main({ balance: MAIN_MBR + NEW_CARD_ALGO - 1n }) })
    const { d } = deps([snapshot(), thin])
    expect(await runFunding(250_000n, CEILING, d)).toEqual({
      kind: 'refused',
      reason: 'needs-algo',
    })
    expect(d.swap).toHaveBeenCalledTimes(1)
    expect(d.send).not.toHaveBeenCalled()
  })

  it('sends when the swap left the account exactly at its minimum after the group', async () => {
    const exact = snapshot({ main: main({ balance: MAIN_MBR + NEW_CARD_ALGO }) })
    const { d } = deps([snapshot(), exact])
    expect(await runFunding(250_000n, CEILING, d)).toMatchObject({ kind: 'funded' })
    expect(d.swap).toHaveBeenCalledTimes(1)
  })

  it('refuses when another account is loaded after the swap', async () => {
    const swapped = { ...AFTER_SWAP, main: { ...AFTER_SWAP.main, address: OTHER } }
    const { d } = deps([snapshot(), swapped])
    expect(await runFunding(250_000n, CEILING, d)).toEqual({
      kind: 'refused',
      reason: 'account-changed',
    })
    expect(d.send).not.toHaveBeenCalled()
  })

  it('refuses when the card read after the swap is another card', async () => {
    const moved = { ...AFTER_SWAP, card: { ...AFTER_SWAP.card, address: OTHER } }
    const { d } = deps([snapshot(), moved])
    expect(await runFunding(250_000n, CEILING, d)).toMatchObject({ reason: 'account-changed' })
    expect(d.send).not.toHaveBeenCalled()
  })

  it('refuses a card rekeyed while the swap ran', async () => {
    const { d } = deps([snapshot(), { ...AFTER_SWAP, cardClass: 'foreign' }])
    expect(await runFunding(250_000n, CEILING, d)).toMatchObject({ reason: 'card-foreign' })
    expect(d.send).not.toHaveBeenCalled()
  })

  it('holds the group read after the swap to the same ALGO ceiling', async () => {
    const dearer = { ...AFTER_SWAP, minFee: 2_000n }
    const { d } = deps([snapshot(), dearer])
    expect(await runFunding(250_000n, CEILING, d)).toMatchObject({ reason: 'costs-more' })
    expect(d.send).not.toHaveBeenCalled()
  })

  it('checks the USDC again after the swap, against what is left', async () => {
    const drained = {
      ...AFTER_SWAP,
      main: { ...AFTER_SWAP.main, usdc: RESERVE + 249_999n },
    }
    const { d } = deps([snapshot(), drained])
    expect(await runFunding(250_000n, CEILING, d)).toMatchObject({ reason: 'over-max' })
    expect(d.send).not.toHaveBeenCalled()
  })
})

describe('runFunding, an account short of ALGO off mainnet', () => {
  it.each(['testnet', 'localnet'] as const)(
    'returns needs-algo on %s and never calls the router',
    async (network) => {
      const { d, calls } = deps([snapshot({ network })])
      expect(await runFunding(250_000n, CEILING, d)).toEqual({
        kind: 'refused',
        reason: 'needs-algo',
      })
      expect(d.quoteSwap).not.toHaveBeenCalled()
      expect(d.swap).not.toHaveBeenCalled()
      expect(d.send).not.toHaveBeenCalled()
      expect(calls).toEqual(['stage:checking', 'read'])
    },
  )

  it('funds without the router when the account holds the ALGO', async () => {
    const { d } = deps([snapshot({ network: 'testnet', main: main({ balance: 3_000_000n }) })])
    expect(await runFunding(250_000n, CEILING, d)).toMatchObject({ kind: 'funded' })
    expect(d.quoteSwap).not.toHaveBeenCalled()
  })
})

// A swap that fails before it is signed was never sent. One that fails after
// may have been: the router sends it and then waits for it to confirm, and
// that wait can fail by itself. Giving up there would release the lock with
// the bought ALGO in the account, for the chat tab to sell back.
const SIGNED: SwapRef = { txIds: ['SWAPLEG'], firstValid: ROUND - 3n, lastValid: ROUND + 7n }
const LOST = new Error('network changed')
const lostAfterSigning = () =>
  vi.fn(async (_usdcIn: bigint, _minAlgo: bigint, onSigned: (ref: SwapRef) => void) => {
    onSigned(SIGNED)
    throw LOST
  })
const verdict = (v: SwapVerdict) => vi.fn(async (_ref: SwapRef, _network: Network) => v)
const stagesOf = (calls: string[]) =>
  calls.filter((c) => c.startsWith('stage:')).map((c) => c.slice('stage:'.length))

describe('runFunding, a swap that throws before it is signed', () => {
  const refused = new Error('quote under the floor')
  const unsigned = () =>
    vi.fn(async (): Promise<{ confirmedRound: bigint }> => Promise.reject(refused))

  it('stops with SwapFailedError at once: no read, no pause, no watch', async () => {
    const { d, calls } = deps([snapshot(), AFTER_SWAP], { swap: unsigned() })
    const err = await runFunding(250_000n, CEILING, d).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(SwapFailedError)
    expect((err as Error).cause).toBe(refused)
    expect(d.readSnapshot).toHaveBeenCalledTimes(1)
    expect(d.pause).not.toHaveBeenCalled()
    expect(d.watchSwap).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
    expect(stagesOf(calls)).toEqual(['checking', 'swapping'])
  })
})

describe('runFunding, a swap that throws after it is signed', () => {
  it('waits on the watch, with the swap it signed and the network it read', async () => {
    const { d } = deps([snapshot(), AFTER_SWAP], { swap: lostAfterSigning() })
    await runFunding(250_000n, CEILING, d).catch(() => {})
    expect(d.watchSwap).toHaveBeenCalledTimes(1)
    const [ref, network] = vi.mocked(d.watchSwap).mock.calls[0]
    expect(ref).toBe(SIGNED)
    expect(network).toBe('mainnet')
  })

  it('funds when the watch finds it confirmed, with every check after the swap', async () => {
    const after = { ...AFTER_SWAP, main: { ...AFTER_SWAP.main, round: ROUND + 2n } }
    const { d, calls } = deps([snapshot(), after], {
      swap: lostAfterSigning(),
      watchSwap: verdict({ kind: 'confirmed', round: ROUND + 2n }),
    })
    expect(await runFunding(250_000n, CEILING, d)).toEqual({
      kind: 'funded',
      snapshot: after,
      plan: vi.mocked(d.send).mock.calls[0][0],
    })
    expect(d.swap).toHaveBeenCalledTimes(1)
    expect(stagesOf(calls)).toEqual(['checking', 'swapping', 'confirming', 'checking', 'funding'])
    expect(vi.mocked(d.send).mock.calls[0][1]).toBe(after)
  })

  // The watch's round, not the SDK's (it threw): a read from before it shows
  // the account without the ALGO.
  it('holds the read after it to the round the watch found it in', async () => {
    const behind = { ...AFTER_SWAP, main: { ...AFTER_SWAP.main, round: ROUND + 1n } }
    const caught = { ...AFTER_SWAP, main: { ...AFTER_SWAP.main, round: ROUND + 2n } }
    const { d, calls } = deps([snapshot(), behind, caught], {
      swap: lostAfterSigning(),
      watchSwap: verdict({ kind: 'confirmed', round: ROUND + 2n }),
    })
    expect(await runFunding(250_000n, CEILING, d)).toEqual({
      kind: 'funded',
      snapshot: caught,
      plan: vi.mocked(d.send).mock.calls[0][0],
    })
    expect(calls.filter((c) => c.startsWith('pause'))).toEqual([`pause:${SWAP_SETTLE_PAUSE_MS}`])
  })

  // The read the watch let through is checked like the read after any swap.
  it.each([
    ['needs-algo', snapshot({ main: main({ balance: MAIN_MBR + NEW_CARD_ALGO - 1n }) })],
    ['account-changed', { ...AFTER_SWAP, main: { ...AFTER_SWAP.main, address: OTHER } }],
    ['account-changed', { ...AFTER_SWAP, card: { ...NEW_CARD, address: OTHER } }],
    ['card-foreign', { ...AFTER_SWAP, cardClass: 'foreign' as const }],
    ['costs-more', { ...AFTER_SWAP, minFee: 2_000n }],
    ['over-max', { ...AFTER_SWAP, main: { ...AFTER_SWAP.main, usdc: RESERVE + 249_999n } }],
  ])('still refuses as %s after a swap the watch confirmed', async (reason, after) => {
    const { d } = deps([snapshot(), after], {
      swap: lostAfterSigning(),
      watchSwap: verdict({ kind: 'confirmed', round: ROUND }),
    })
    expect(await runFunding(250_000n, CEILING, d)).toEqual({ kind: 'refused', reason })
    expect(d.send).not.toHaveBeenCalled()
  })

  it('stops with SwapFailedError, the swap’s error its cause, when the watch says expired', async () => {
    const { d, calls } = deps([snapshot(), AFTER_SWAP], {
      swap: lostAfterSigning(),
      watchSwap: verdict({ kind: 'expired' }),
    })
    const err = await runFunding(250_000n, CEILING, d).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(SwapFailedError)
    expect((err as Error).cause).toBe(LOST)
    expect(d.readSnapshot).toHaveBeenCalledTimes(1)
    expect(d.send).not.toHaveBeenCalled()
    expect(stagesOf(calls)).toEqual(['checking', 'swapping', 'confirming'])
  })

  // Undecided: the swap may still land, so the copy must not say it did not.
  it('stops with the swap’s own error, still confirming, when the watch cannot tell', async () => {
    const { d, calls } = deps([snapshot(), AFTER_SWAP], {
      swap: lostAfterSigning(),
      watchSwap: verdict({ kind: 'unknown' }),
    })
    await expect(runFunding(250_000n, CEILING, d)).rejects.toBe(LOST)
    expect(d.readSnapshot).toHaveBeenCalledTimes(1)
    expect(d.send).not.toHaveBeenCalled()
    expect(stagesOf(calls)).toEqual(['checking', 'swapping', 'confirming'])
  })

  it('pauses for nothing and watches nothing when the swap succeeds', async () => {
    const { d, calls } = deps([snapshot(), AFTER_SWAP])
    await runFunding(250_000n, CEILING, d)
    expect(d.pause).not.toHaveBeenCalled()
    expect(d.watchSwap).not.toHaveBeenCalled()
    expect(stagesOf(calls)).toEqual(['checking', 'swapping', 'checking', 'funding'])
  })
})

// The swap confirmed; the connection then drops on the read that follows.
describe('runFunding, a failed read after the swap', () => {
  const flaky = (failures: number, err: unknown = new Error('offline')) => {
    let read = 0
    return vi.fn(async () => {
      read += 1
      if (read === 1) return snapshot()
      if (read <= 1 + failures) throw err
      return AFTER_SWAP
    })
  }

  it('reads again after a pause, and funds', async () => {
    const { d, calls } = deps([], { readSnapshot: flaky(2) })
    expect(await runFunding(250_000n, CEILING, d)).toEqual({
      kind: 'funded',
      snapshot: AFTER_SWAP,
      plan: vi.mocked(d.send).mock.calls[0][0],
    })
    expect(calls.filter((c) => c.startsWith('pause'))).toEqual([
      `pause:${SWAP_SETTLE_PAUSE_MS}`,
      `pause:${SWAP_SETTLE_PAUSE_MS}`,
    ])
    expect(d.swap).toHaveBeenCalledTimes(1)
  })

  it('gives up with AfterSwapReadError after four more tries, the last read’s error its cause', async () => {
    const offline = new Error('offline')
    const readSnapshot = flaky(1 + SWAP_SETTLE_READS, offline)
    const { d } = deps([], { readSnapshot })
    const err = await runFunding(250_000n, CEILING, d).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AfterSwapReadError)
    expect((err as Error).cause).toBe(offline)
    expect(readSnapshot).toHaveBeenCalledTimes(2 + SWAP_SETTLE_READS)
    expect(d.pause).toHaveBeenCalledTimes(SWAP_SETTLE_READS)
    expect(d.send).not.toHaveBeenCalled()
    expect(SWAP_SETTLE_READS).toBe(4)
    expect(SWAP_SETTLE_PAUSE_MS).toBe(3_000)
  })

  it('funds when the last of those tries is the one that works', async () => {
    const { d } = deps([], { readSnapshot: flaky(SWAP_SETTLE_READS) })
    expect(await runFunding(250_000n, CEILING, d)).toMatchObject({ kind: 'funded' })
  })

  it('does not read again when the session is another account’s', async () => {
    const final = new AccountChangedError()
    const readSnapshot = flaky(1, final)
    const { d } = deps([], { readSnapshot })
    await expect(runFunding(250_000n, CEILING, d)).rejects.toBe(final)
    expect(readSnapshot).toHaveBeenCalledTimes(2)
    expect(d.pause).not.toHaveBeenCalled()
  })

  it('does not read again when the app has no generation left', async () => {
    const final = new GenerationWalkError('no generation left')
    const readSnapshot = flaky(1, final)
    const { d } = deps([], { readSnapshot })
    await expect(runFunding(250_000n, CEILING, d)).rejects.toBe(final)
    expect(readSnapshot).toHaveBeenCalledTimes(2)
    expect(d.pause).not.toHaveBeenCalled()
  })

  it('does not retry the first read, before anything has been bought', async () => {
    const readSnapshot = vi.fn(async () => Promise.reject(new Error('offline')))
    const { d } = deps([], { readSnapshot })
    await expect(runFunding(250_000n, CEILING, d)).rejects.toThrow('offline')
    expect(readSnapshot).toHaveBeenCalledTimes(1)
    expect(d.pause).not.toHaveBeenCalled()
  })
})

// A load-balanced algod can answer from a node that has not seen the swap's
// round yet: the account it shows has no bought ALGO in it.
describe('runFunding, the read after the swap is held to its round', () => {
  const SWAP_ROUND = ROUND + 5n
  const at = (round: bigint) => ({ ...AFTER_SWAP, main: { ...AFTER_SWAP.main, round } })
  const confirmedIn = (round: bigint) =>
    vi.fn(async (_u: bigint, _m: bigint, _s: (ref: SwapRef) => void) => ({ confirmedRound: round }))

  it('reads again after a read one round behind, and takes one at the round', async () => {
    const { d, calls } = deps([snapshot(), at(SWAP_ROUND - 1n), at(SWAP_ROUND)], {
      swap: confirmedIn(SWAP_ROUND),
    })
    expect(await runFunding(250_000n, CEILING, d)).toEqual({
      kind: 'funded',
      snapshot: at(SWAP_ROUND),
      plan: vi.mocked(d.send).mock.calls[0][0],
    })
    expect(d.readSnapshot).toHaveBeenCalledTimes(3)
    expect(calls.filter((c) => c.startsWith('pause'))).toEqual([`pause:${SWAP_SETTLE_PAUSE_MS}`])
    expect(vi.mocked(d.send).mock.calls[0][1]).toEqual(at(SWAP_ROUND))
  })

  it('takes a read past the round at once', async () => {
    const { d } = deps([snapshot(), at(SWAP_ROUND + 1n)], { swap: confirmedIn(SWAP_ROUND) })
    expect(await runFunding(250_000n, CEILING, d)).toMatchObject({ kind: 'funded' })
    expect(d.pause).not.toHaveBeenCalled()
  })

  it('throws AfterSwapReadError, with no cause, when every read stays behind', async () => {
    const { d } = deps([snapshot(), at(SWAP_ROUND - 1n)], { swap: confirmedIn(SWAP_ROUND) })
    const err = await runFunding(250_000n, CEILING, d).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AfterSwapReadError)
    expect((err as Error).cause).toBeUndefined()
    expect(d.readSnapshot).toHaveBeenCalledTimes(2 + SWAP_SETTLE_READS)
    expect(d.pause).toHaveBeenCalledTimes(SWAP_SETTLE_READS)
    expect(d.send).not.toHaveBeenCalled()
  })

  it('funds when the last read allowed is the first to catch up', async () => {
    const reads = [
      snapshot(),
      ...Array(SWAP_SETTLE_READS).fill(at(SWAP_ROUND - 1n)),
      at(SWAP_ROUND),
    ]
    const { d } = deps(reads, { swap: confirmedIn(SWAP_ROUND) })
    expect(await runFunding(250_000n, CEILING, d)).toMatchObject({ kind: 'funded' })
  })

  it('stops at once, with no pause, when the session is another account’s', async () => {
    const final = new AccountChangedError()
    let read = 0
    const readSnapshot = vi.fn(async () => {
      read += 1
      if (read === 1) return snapshot()
      if (read === 2) return at(SWAP_ROUND - 1n)
      throw final
    })
    const { d } = deps([], { swap: confirmedIn(SWAP_ROUND), readSnapshot })
    await expect(runFunding(250_000n, CEILING, d)).rejects.toBe(final)
    expect(readSnapshot).toHaveBeenCalledTimes(3)
    expect(d.pause).toHaveBeenCalledTimes(1)
  })
})

describe('runFunding, failures', () => {
  it('passes a failed read on, with nothing signed', async () => {
    const { d } = deps([], {
      readSnapshot: vi.fn(async () => {
        throw new Error('algod down')
      }),
    })
    await expect(runFunding(250_000n, CEILING, d)).rejects.toThrow('algod down')
    expect(d.send).not.toHaveBeenCalled()
  })

  it('passes a failed send on', async () => {
    const { d } = deps([snapshot({ main: main({ balance: 3_000_000n }) })], {
      send: vi.fn(async () => {
        throw new Error('rejected')
      }),
    })
    await expect(runFunding(250_000n, CEILING, d)).rejects.toThrow('rejected')
  })
})

// A crash after a signature must not leave a funded card that no list on the
// device shows, and nothing local may fail once a swap has been signed. So the
// card is recorded, and the note sealed, before the first signature of any
// kind; a card already on chain, before any refusal too.
describe('runFunding, the device’s record of the card', () => {
  const rich = main({ balance: 3_000_000n })
  const noteOf = async (d: ReturnType<typeof deps>['d'], call = 0) =>
    (await vi.mocked(d.record).mock.results[call].value).note as Uint8Array
  const count = (calls: string[], name: string) => calls.filter((c) => c === name).length

  it('records a live card straight after the first read, and sends the note it sealed', async () => {
    const s = setUp({ main: rich })
    const shown: FundCeiling = { algoFromMain: 2_000n, usdcToCard: 1n, swapUsdc: 0n }
    const { d, calls } = deps([s])
    expect(await runFunding(250_001n, shown, d)).toMatchObject({ kind: 'funded' })
    expect(calls).toEqual(['stage:checking', 'read', 'record', 'stage:funding', 'send'])
    expect(d.record).toHaveBeenCalledExactlyOnceWith(s)
    expect(vi.mocked(d.send).mock.calls[0][2]).toBe(await noteOf(d))
  })

  it('records an empty card after every check, just before the send', async () => {
    const s = snapshot({ main: rich })
    const { d, calls } = deps([s])
    expect(await runFunding(250_000n, CEILING, d)).toMatchObject({ kind: 'funded' })
    expect(calls).toEqual(['stage:checking', 'read', 'record', 'stage:funding', 'send'])
    expect(d.record).toHaveBeenCalledExactlyOnceWith(s)
    expect(vi.mocked(d.send).mock.calls[0][2]).toBe(await noteOf(d))
  })

  it('records an empty card before the swap, once, and sends that note', async () => {
    const first = snapshot()
    const { d, calls } = deps([first, AFTER_SWAP])
    expect(await runFunding(250_000n, CEILING, d)).toEqual({
      kind: 'funded',
      snapshot: AFTER_SWAP,
      plan: vi.mocked(d.send).mock.calls[0][0],
    })
    expect(calls).toEqual([
      'stage:checking',
      'read',
      `quote:${paddedSwapAlgo(NEW_CARD_ALGO)}`,
      'record',
      'stage:swapping',
      `swap:152255:${NEW_CARD_ALGO}`,
      'stage:checking',
      'read',
      'stage:funding',
      'send',
    ])
    expect(d.record).toHaveBeenCalledExactlyOnceWith(first)
    expect(vi.mocked(d.send).mock.calls[0][2]).toBe(await noteOf(d))
  })

  it.each([
    ['confirmed by the router', {}, true],
    [
      'confirmed by the watch',
      { swap: lostAfterSigning(), watchSwap: verdict({ kind: 'confirmed', round: ROUND }) },
      true,
    ],
    ['expired', { swap: lostAfterSigning(), watchSwap: verdict({ kind: 'expired' }) }, false],
    ['undecided', { swap: lostAfterSigning(), watchSwap: verdict({ kind: 'unknown' }) }, false],
  ] as const)('records once, before the swap, for a swap %s', async (_name, over, funds) => {
    const { d, calls } = deps([snapshot(), AFTER_SWAP], { ...over })
    const out = await runFunding(250_000n, CEILING, d).catch((e: unknown) => e)
    expect(count(calls, 'record')).toBe(1)
    expect(vi.mocked(d.record).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(d.swap).mock.invocationCallOrder[0],
    )
    if (funds) {
      expect(out).toMatchObject({ kind: 'funded' })
      expect(vi.mocked(d.send).mock.calls[0][2]).toBe(await noteOf(d))
    } else {
      expect(d.send).not.toHaveBeenCalled()
    }
  })

  it('records once, before the swap, when the read after it has to be retried', async () => {
    let read = 0
    const readSnapshot = vi.fn(async () => {
      read += 1
      if (read === 1) return snapshot()
      if (read === 2) throw new Error('offline')
      return AFTER_SWAP
    })
    const { d } = deps([], { readSnapshot })
    expect(await runFunding(250_000n, CEILING, d)).toMatchObject({ kind: 'funded' })
    expect(d.record).toHaveBeenCalledTimes(1)
    expect(vi.mocked(d.record).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(d.swap).mock.invocationCallOrder[0],
    )
  })

  // The key is handed over next: the device must know the card it went to.
  it('records a card that needs nothing', async () => {
    const s = setUp()
    const { d } = deps([s])
    expect(await runFunding(250_000n, CEILING, d)).toEqual({ kind: 'nothing-to-send', snapshot: s })
    expect(d.record).toHaveBeenCalledExactlyOnceWith(s)
  })

  // The card may hold money from an earlier approval, made on another device.
  // A refusal here is this device's chance to learn of it.
  it.each([
    ['card-killed', setUp({ main: rich, cardClass: 'killed' }), 250_001n, null],
    ['card-foreign', setUp({ main: rich, cardClass: 'foreign' }), 250_001n, null],
    [
      'costs-more',
      setUp({ main: rich, card: { ...SET_UP_CARD, usdc: 0n } }),
      250_001n,
      { algoFromMain: 2_000n, usdcToCard: 1n, swapUsdc: 0n },
    ],
    [
      'over-max',
      setUp({ main: rich }),
      1_250_001n,
      { algoFromMain: 2_000n, usdcToCard: 1_000_001n, swapUsdc: 0n },
    ],
    [
      'no-usdc',
      setUp({ main: main({ balance: 3_000_000n, usdc: null }) }),
      250_001n,
      { algoFromMain: 2_000n, usdcToCard: 1n, swapUsdc: 0n },
    ],
    [
      'needs-algo',
      setUp({ network: 'testnet', main: main({ balance: 501_000n }) }),
      250_001n,
      { algoFromMain: 2_000n, usdcToCard: 1n, swapUsdc: 0n },
    ],
  ] as const)('records an existing card it refuses as %s', async (reason, s, target, ceiling) => {
    const { d, calls } = deps([s])
    expect(await runFunding(target, ceiling ?? CEILING, d)).toEqual({ kind: 'refused', reason })
    expect(d.record).toHaveBeenCalledExactlyOnceWith(s)
    expect(calls.indexOf('record')).toBe(calls.indexOf('read') + 1)
    expect(d.swap).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
  })

  // A first approval refused before anything is signed leaves no trace.
  it.each([
    [
      'costs-more',
      snapshot({ main: rich }),
      250_000n,
      { ...CEILING, algoFromMain: NEW_CARD_ALGO - 1n },
      {},
    ],
    ['needs-algo off mainnet', snapshot({ network: 'testnet' }), 250_000n, CEILING, {}],
    ['over-max', snapshot({ main: rich }), 1_000_001n, shownFor(1_000_001n), {}],
    [
      'over-max with the swap counted',
      snapshot(),
      1_000_000n - 152_255n + 1n,
      shownFor(1_000_000n - 152_255n + 1n),
      {},
    ],
    [
      'costs-more for a swap quote over the ceiling',
      snapshot(),
      250_000n,
      CEILING,
      { quoteSwap: vi.fn(async () => swapCeilingUsdc(152_255n) + 1n) },
    ],
  ])('records nothing for an empty card refused as %s', async (_name, s, target, ceiling, over) => {
    const { d } = deps([s], over)
    expect(await runFunding(target, ceiling, d)).toMatchObject({ kind: 'refused' })
    expect(d.record).not.toHaveBeenCalled()
    expect(d.swap).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
  })

  it.each([
    ['before the swap', [snapshot(), AFTER_SWAP]],
    ['before the send', [snapshot({ main: rich })]],
    ['for a card already on chain', [setUp({ main: rich })]],
  ])('passes a failed record on, with nothing signed, %s', async (_name, snapshots) => {
    const failure = new Error('disk full')
    const { d, calls } = deps(snapshots, { record: vi.fn(async () => Promise.reject(failure)) })
    const shown = { ...CEILING, usdcToCard: 250_001n }
    await expect(runFunding(250_001n, shown, d)).rejects.toBe(failure)
    expect(d.record).toHaveBeenCalledTimes(1)
    expect(d.swap).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
    // The stage never claimed a swap or a send: their failure copy would say
    // something may have moved.
    expect(calls.filter((c) => c.startsWith('stage:'))).toEqual(['stage:checking'])
  })

  it.each([
    ['account-changed', { ...AFTER_SWAP, main: { ...AFTER_SWAP.main, address: OTHER } }],
    ['card-killed', { ...AFTER_SWAP, cardClass: 'killed' as const }],
    ['card-foreign', { ...AFTER_SWAP, cardClass: 'foreign' as const }],
    ['costs-more', { ...AFTER_SWAP, minFee: 2_000n }],
    ['needs-algo', snapshot({ main: main({ balance: MAIN_MBR + NEW_CARD_ALGO - 1n }) })],
  ])('records nothing more when it refuses after the swap as %s', async (reason, after) => {
    const { d, calls } = deps([snapshot(), after])
    expect(await runFunding(250_000n, CEILING, d)).toEqual({ kind: 'refused', reason })
    expect(d.swap).toHaveBeenCalledTimes(1)
    expect(count(calls, 'record')).toBe(1)
    expect(d.send).not.toHaveBeenCalled()
  })

  it('records nothing more when the card needs nothing after the swap', async () => {
    const after = setUp({ main: AFTER_SWAP.main })
    const { d } = deps([snapshot(), after])
    expect(await runFunding(250_000n, CEILING, d)).toEqual({
      kind: 'nothing-to-send',
      snapshot: after,
    })
    expect(d.record).toHaveBeenCalledExactlyOnceWith(snapshot())
    expect(d.send).not.toHaveBeenCalled()
  })
})

describe('readFundOffer', () => {
  // It runs before the user has approved anything: a page the user only looked
  // at must not add the app to the device's list. It is not even handed the dep.
  it('is never given record, and calls nothing beyond its reads', async () => {
    expectTypeOf<Parameters<typeof readFundOffer>[0]>().not.toHaveProperty('record')
    const { d, calls } = deps([setUp({ main: main({ balance: 501_000n }) })])
    await readFundOffer(d)
    expect(d.record).not.toHaveBeenCalled()
    expect(calls).toEqual(['read', `quote:1000000`])
  })

  it('asks the router for its rate per ALGO when a swap would be needed', async () => {
    const { d } = deps([snapshot()], { quoteSwap: vi.fn(async () => 200_000n) })
    expect(await readFundOffer(d)).toEqual({ snapshot: snapshot(), usdcPerAlgo: 200_000n })
    expect(d.quoteSwap).toHaveBeenCalledExactlyOnceWith(1_000_000n)
  })

  it('does not ask when the account holds the ALGO', async () => {
    const rich = snapshot({ main: main({ balance: 3_000_000n }) })
    const { d } = deps([rich])
    expect(await readFundOffer(d)).toEqual({ snapshot: rich, usdcPerAlgo: null })
    expect(d.quoteSwap).not.toHaveBeenCalled()
  })

  it('never asks off mainnet', async () => {
    const { d } = deps([snapshot({ network: 'testnet' })])
    expect((await readFundOffer(d)).usdcPerAlgo).toBeNull()
    expect(d.quoteSwap).not.toHaveBeenCalled()
  })

  it('does not ask for a card that cannot be funded', async () => {
    const { d } = deps([snapshot({ cardClass: 'foreign' })])
    expect((await readFundOffer(d)).usdcPerAlgo).toBeNull()
    expect(d.quoteSwap).not.toHaveBeenCalled()
  })

  // A top-up from an account just above the refill level needs a swap only
  // because of its two fees: the rate must be there to price it.
  it('asks for a set-up card whose top-up alone would need a swap', async () => {
    const { d } = deps([setUp({ main: main({ balance: 501_000n }) })])
    expect((await readFundOffer(d)).usdcPerAlgo).toBe(152_255n)
  })
})

// A Settings top-up's read is pinned to the row's card (./fund-chain). Its
// refusal after a swap is a fact about the card, not a node that is behind:
// reading again cannot make the row's card fundable.
describe('runFunding, a pinned read that refuses after the swap', () => {
  it.each(['switched-off', 'held', 'foreign', 'closed', 'other-card', 'network'] as const)(
    'stops at once for %s: one read after the swap, no pause, nothing sent',
    async (reason) => {
      const refusal = new PinnedCardError(reason)
      let read = 0
      const readSnapshot = vi.fn(async () => {
        read += 1
        if (read === 1) return snapshot()
        throw refusal
      })
      const { d, calls } = deps([], { readSnapshot })
      await expect(runFundingAdding(250_000n, CEILING, d)).rejects.toBe(refusal)
      expect(readSnapshot).toHaveBeenCalledTimes(2)
      expect(d.pause).not.toHaveBeenCalled()
      expect(d.swap).toHaveBeenCalledTimes(1)
      expect(d.send).not.toHaveBeenCalled()
      // The record made before the swap, and none after it.
      expect(calls.filter((c) => c === 'record')).toHaveLength(1)
      expect(calls.indexOf('record')).toBeLessThan(calls.indexOf('stage:swapping'))
    },
  )
})

// The app holds the card's key and can spend from it between the dialog's
// read and the send. An amount to add must send that amount, not the gap to
// a target the dialog worked out from an older balance.
describe('runFundingAdding', () => {
  const rich = main({ balance: 3_000_000n })
  // The two fees of a top-up to a set-up card: send-usdc and the card's proof.
  const shown = (usdcToCard: bigint): FundCeiling => ({
    algoFromMain: 2_000n,
    usdcToCard,
    swapUsdc: 0n,
  })

  it('sends exactly the amount when the card holds less at the read than was shown', async () => {
    // The dialog saw $0.25 in the card; the app spent $0.15 of it since.
    const spent = setUp({ main: rich, card: { ...SET_UP_CARD, usdc: 100_000n } })
    const { d } = deps([spent])
    expect(await runFundingAdding(50_000n, shown(50_000n), d)).toMatchObject({ kind: 'funded' })
    const [plan, from] = vi.mocked(d.send).mock.calls[0]
    expect(plan.usdcFromMain).toBe(50_000n)
    expect(from).toBe(spent)
    // The target the dialog would have computed sends more, and is refused.
    const { d: fixed } = deps([spent])
    expect(await runFunding(300_000n, shown(50_000n), fixed)).toEqual({
      kind: 'refused',
      reason: 'costs-more',
    })
  })

  it('adds to a card not yet opted into USDC as to one holding nothing', async () => {
    const { d } = deps([snapshot({ main: rich })])
    expect(await runFundingAdding(250_000n, CEILING, d)).toMatchObject({ kind: 'funded' })
    expect(vi.mocked(d.send).mock.calls[0][0].usdcFromMain).toBe(250_000n)
  })

  it('takes the target from the read after a swap, and sends exactly the amount again', async () => {
    const short = setUp({ main: main({ balance: 501_000n }) })
    // Bought ALGO in the account; the app spent from the card meanwhile.
    const after = setUp({
      main: main({ balance: 1_002_000n, usdc: RESERVE + 1_000_000n - 152_255n }),
      card: { ...SET_UP_CARD, usdc: 100_000n },
    })
    const { d } = deps([short, after])
    const out = await runFundingAdding(50_000n, { ...shown(50_000n), swapUsdc: 152_255n }, d)
    expect(out).toMatchObject({ kind: 'funded', snapshot: after })
    expect(d.swap).toHaveBeenCalledTimes(1)
    const [plan, from] = vi.mocked(d.send).mock.calls[0]
    expect(plan.usdcFromMain).toBe(50_000n)
    expect(from).toBe(after)
  })

  it('refuses a plan dearer in ALGO than shown, with nothing swapped or sent', async () => {
    const s = setUp({ main: rich })
    const { d } = deps([s])
    expect(await runFundingAdding(50_000n, { ...shown(50_000n), algoFromMain: 1_999n }, d)).toEqual(
      { kind: 'refused', reason: 'costs-more' },
    )
    // A card already on chain is recorded at the read, as runFunding does;
    // nothing past that.
    expect(d.record).toHaveBeenCalledExactlyOnceWith(s)
    expect(d.quoteSwap).not.toHaveBeenCalled()
    expect(d.swap).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
  })

  it('refuses a swap dearer than shown, with nothing swapped or sent', async () => {
    const short = setUp({ main: main({ balance: 501_000n }) })
    const { d } = deps([short], { quoteSwap: vi.fn(async () => swapCeilingUsdc(152_255n) + 1n) })
    expect(await runFundingAdding(50_000n, { ...shown(50_000n), swapUsdc: 152_255n }, d)).toEqual({
      kind: 'refused',
      reason: 'costs-more',
    })
    expect(d.swap).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
  })

  // The real allowance (./allowance): nothing out of the emergency reserve.
  it('refuses an amount past what the account can spend, and signs nothing', async () => {
    const { d } = deps([setUp({ main: rich })])
    expect(await runFundingAdding(1_000_001n, shown(1_000_001n), d)).toEqual({
      kind: 'refused',
      reason: 'over-max',
    })
    expect(d.swap).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
    expect(await runFundingAdding(1_000_000n, shown(1_000_000n), d)).toMatchObject({
      kind: 'funded',
    })
  })

  it('refuses any amount from an account with nothing it can spend, and signs nothing', async () => {
    const broke = setUp({ main: main({ balance: 3_000_000n, usdc: RESERVE }) })
    const { d } = deps([broke])
    expect(await runFundingAdding(1n, shown(1n), d)).toEqual({ kind: 'refused', reason: 'no-usdc' })
    expect(d.swap).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
  })
})
