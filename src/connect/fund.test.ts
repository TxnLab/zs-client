import type { OwnedGrantTicket } from '@txnlab/zerosignal'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import type { Network } from '../algorand/algod'
import { FIXED_MIN_USDC_RESERVE_MICROUSDC } from '../funding/convert'
import { ownedGrant, testAddress, type OwnedGrantOverrides } from '../test/grants'
import type { AccountSnapshot } from './chain'
import type { GrantFundingPlan } from './grant-plan'
import {
  AccountChangedError,
  AfterSwapReadError,
  CREATE_ATTEMPTS,
  CREATE_RETRY_PAUSE_MS,
  OTHER_OPERATORS,
  PinnedGrantError,
  SwapFailedError,
  SWAP_SETTLE_PAUSE_MS,
  SWAP_SETTLE_READS,
  ceilingOf,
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
import { GroupExpiredError, GroupRejectedError, GroupUndecidedError } from './send-group'
import type { SwapRef, SwapVerdict } from './swap-watch'

const MAIN = testAddress(1)
const OTHER = testAddress(2)
const AGENT = testAddress(55)
const OPS = [3n, 9n]

const RESERVE = FIXED_MIN_USDC_RESERVE_MICROUSDC
const MAIN_MBR = 471_000n
// A new grant's whole group: 606,200 into the escrow and five fees.
const NEW_GRANT_ALGO = 611_200n
// The round every read is at, unless a test says otherwise, and the round a
// swap reports confirming in.
const ROUND = 50_000n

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
    main: main(),
    grant: { id: '12', agent: AGENT, held: null },
    lease: new Uint8Array(32).fill(8),
    ticketMbr: 115_300n,
    minFee: 1_000n,
    algoUsdPrice: null,
    stuck: [],
    ...over,
  }
}

const heldGrant = (over: OwnedGrantOverrides = {}) => ({
  id: '7',
  agent: AGENT,
  held: ownedGrant(over),
})
/** A site whose grant holds $0.25 and has everything else it needs. */
const setUp = (over: Partial<FundSnapshot> = {}) => snapshot({ grant: heldGrant(), ...over })

const stuck = (n: number) => Array.from({ length: n }, () => ({}) as OwnedGrantTicket)

describe('deriveFunding, whether the account must buy ALGO first', () => {
  // Paying for the group must not leave the account under the level the
  // autoswap refills at (0.5 ALGO), or the chat tab spends the USDC reserve
  // on that refill a moment later.
  it.each([
    ['one below', 500_000n + NEW_GRANT_ALGO - 1n, true],
    ['at', 500_000n + NEW_GRANT_ALGO, false],
    ['one above', 500_000n + NEW_GRANT_ALGO + 1n, false],
  ])('with a balance %s what keeps it at the refill level, swap is %s', (_n, balance, swaps) => {
    const f = deriveFunding(snapshot({ main: main({ balance }) }), 250_000n, OPS)
    expect(f.algoFromMain).toBe(NEW_GRANT_ALGO)
    expect(f.swapAlgo > 0n).toBe(swaps)
  })

  it('sizes the swap as the refill would be: to 1 ALGO, with the group’s ALGO on top', () => {
    const f = deriveFunding(snapshot({ main: main({ balance: 1_000_000n }) }), 250_000n, OPS)
    expect(f.swapAlgo).toBe(NEW_GRANT_ALGO)
    const low = deriveFunding(snapshot({ main: main({ balance: 600_000n }) }), 250_000n, OPS)
    expect(low.swapAlgo).toBe(1_000_000n + NEW_GRANT_ALGO - 600_000n)
  })

  // A top-up from an account sitting just above the refill level must not
  // become a swap for a few thousand µALGO.
  it('never sizes a swap smaller than the refill itself', () => {
    const f = deriveFunding(setUp({ main: main({ balance: 501_000n }) }), 500_000n, OPS)
    expect(f.algoFromMain).toBe(3_000n)
    expect(f.swapAlgo).toBe(1_000_000n + 3_000n - 501_000n)
  })

  it('keeps an account with a high minimum balance above that minimum', () => {
    const heavy = main({ balance: 2_000_000n, minBalance: 1_500_000n })
    const f = deriveFunding(snapshot({ main: heavy }), 250_000n, OPS)
    expect(f.swapAlgo).toBe(1_500_000n + NEW_GRANT_ALGO - 2_000_000n)
  })

  it('asks for no swap when the grant lacks nothing', () => {
    const f = deriveFunding(setUp({ main: main({ balance: MAIN_MBR }) }), 250_000n, OPS)
    expect(f.plan.calls).toEqual([])
    expect(f.swapAlgo).toBe(0n)
  })

  it('counts a fee for each stuck request, and buys no ALGO for those alone', () => {
    const f = deriveFunding(snapshot({ stuck: stuck(2) }), 250_000n, OPS)
    expect(f.algoFromMain).toBe(NEW_GRANT_ALGO + 2_000n)
    expect(f.swapAlgo).toBe(NEW_GRANT_ALGO + 2_000n)
    const alone = setUp({ main: main({ balance: MAIN_MBR }), stuck: stuck(2) })
    expect(deriveFunding(alone, 250_000n, OPS)).toMatchObject({
      algoFromMain: 2_000n,
      swapAlgo: 0n,
    })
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

  it('prices a new grant: the setup swap, the allowance, and what is left to give', () => {
    const p = priceFunding(snapshot(), RATE, 250_000n, OPS)
    expect(p.swapAlgo).toBe(NEW_GRANT_ALGO)
    expect(p.swapUsdc).toBe(125_908n)
    expect(p.usdcFromMain).toBe(250_000n + 125_908n)
    // Room is left for a swap 5% dearer than the one shown.
    expect(p.maxTargetUsdc).toBe(1_000_000n - 132_203n)
    expect(p.swapAlgoBought).toBe(629_536n)
    expect(p.algoChange).toBe(629_536n - NEW_GRANT_ALGO)
    expect(p.refusal).toBeNull()
  })

  it('offers a maximum that Approve accepts and one more that it refuses', () => {
    const s = snapshot()
    const max = priceFunding(s, RATE, 0n, OPS).maxTargetUsdc
    expect(priceFunding(s, RATE, max, OPS).refusal).toBeNull()
    expect(priceFunding(s, RATE, max + 1n, OPS).refusal).toBe('over-max')
  })

  // The page works its maximum out before the user has touched the operators:
  // changing them adds a fee, which can be what makes a swap necessary.
  it('keeps the maximum fundable when the operators change too', () => {
    const s = setUp({ main: main({ balance: 503_500n }) })
    const max = priceFunding(s, RATE, 250_000n, null).maxTargetUsdc
    expect(priceFunding(s, RATE, 250_000n, OTHER_OPERATORS).maxTargetUsdc).toBe(max)
    const both = priceFunding(s, RATE, max, [4n])
    expect(both.swapUsdc).toBeGreaterThan(0n)
    expect(both.refusal).toBeNull()
  })

  it('prices no swap when the account holds the ALGO', () => {
    const p = priceFunding(snapshot({ main: main({ balance: 3_000_000n }) }), RATE, 250_000n, OPS)
    expect(p.swapUsdc).toBe(0n)
    expect(p.usdcFromMain).toBe(250_000n)
    expect(p.maxTargetUsdc).toBe(1_000_000n)
  })

  // What the page says leaves the account has an ALGO side too: the swap is
  // sized to the autoswap's target, not to the group.
  it.each([
    ['at the autoswap target', 1_000_000n, 611_200n, 629_536n - 611_200n],
    ['above it, short of the group', 1_100_000n, 511_200n, 526_536n - 611_200n],
    ['well under it', 600_000n, 1_011_200n, 1_041_536n - 611_200n],
  ])('with the account %s, reports the change in its own ALGO', (_n, balance, swapAlgo, change) => {
    const p = priceFunding(snapshot({ main: main({ balance }) }), RATE, 250_000n, OPS)
    expect(p.swapAlgo).toBe(swapAlgo)
    expect(p.swapAlgoBought).toBe(paddedSwapAlgo(swapAlgo))
    expect(p.algoChange).toBe(change)
  })

  it('reports the whole group and each refund’s fee as leaving when nothing is swapped', () => {
    const s = snapshot({ main: main({ balance: 3_000_000n }), stuck: stuck(1) })
    const p = priceFunding(s, RATE, 250_000n, OPS)
    expect(p.swapAlgoBought).toBe(0n)
    expect(p.algoChange).toBe(-NEW_GRANT_ALGO - 1_000n)
  })

  it('counts what the grant already holds toward the maximum', () => {
    const p = priceFunding(setUp({ main: main({ balance: 3_000_000n }) }), RATE, 250_000n, OPS)
    expect(p.maxTargetUsdc).toBe(250_000n + 1_000_000n)
    expect(p.usdcFromMain).toBe(0n)
  })

  it('says needs-algo off mainnet when the account is short', () => {
    expect(priceFunding(snapshot({ network: 'testnet' }), null, 250_000n, OPS).refusal).toBe(
      'needs-algo',
    )
  })

  it('says no-usdc for an account with nothing to give', () => {
    const s = snapshot({ main: main({ balance: 3_000_000n, usdc: null }) })
    expect(priceFunding(s, RATE, 250_000n, OPS).refusal).toBe('no-usdc')
  })

  it('refuses nothing for a grant that needs nothing, whatever the account holds', () => {
    const s = setUp({ main: main({ balance: MAIN_MBR, usdc: null }), network: 'testnet' })
    expect(priceFunding(s, null, 250_000n, OPS).refusal).toBeNull()
  })

  it('holds an approval to each figure it showed', () => {
    const p = priceFunding(snapshot({ stuck: stuck(1) }), RATE, 250_000n, OPS)
    expect(ceilingOf(p)).toEqual({
      algoFromMain: NEW_GRANT_ALGO + 1_000n,
      usdcToGrant: 250_000n,
      swapUsdc: p.swapUsdc,
    })
  })
})

// --- runFunding -------------------------------------------------------------

const SWAP_USDC = 152_255n
const CEILING: FundCeiling = {
  algoFromMain: NEW_GRANT_ALGO,
  usdcToGrant: 250_000n,
  swapUsdc: SWAP_USDC,
}
// What the page would have shown for another amount to a new grant.
const shownFor = (usdcToGrant: bigint): FundCeiling => ({ ...CEILING, usdcToGrant })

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
      return SWAP_USDC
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
    send: vi.fn(async (_plan: GrantFundingPlan, _snapshot: FundSnapshot, _note: Uint8Array) => {
      calls.push('send')
    }),
    refundStuck: vi.fn(async (_snapshot: FundSnapshot) => {
      calls.push('refund')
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

const run = (d: FundDeps, target = 250_000n, ceiling = CEILING, operators: bigint[] = OPS) =>
  runFunding(target, operators, ceiling, d)
const planSent = (d: ReturnType<typeof deps>['d'], call = 0) => vi.mocked(d.send).mock.calls[call]

// What the account holds once the swap has landed.
const AFTER_SWAP = snapshot({
  main: main({ balance: 1_000_000n + NEW_GRANT_ALGO, usdc: RESERVE + 1_000_000n - SWAP_USDC }),
})
const rich = main({ balance: 3_000_000n })

describe('runFunding, an account that holds the ALGO', () => {
  const s = snapshot({ main: rich })

  it('reads, then sends, and never asks the router', async () => {
    const { d, calls } = deps([s])
    const out = await run(d)
    // The plan it reports is the one it sent: the page says what went from it.
    expect(out).toEqual({ kind: 'funded', snapshot: s, plan: planSent(d)[0] })
    expect(calls).toEqual(['stage:checking', 'read', 'record', 'stage:funding', 'send', 'refund'])
    expect(d.quoteSwap).not.toHaveBeenCalled()
    expect(d.swap).not.toHaveBeenCalled()
  })

  it('sends the plan for the target and operators, built from the snapshot it read', async () => {
    const { d } = deps([s])
    await run(d, 250_000n, CEILING, [4n])
    const [plan, from] = planSent(d)
    expect(plan.usdcFromMain).toBe(250_000n)
    expect(plan.calls[0].args.at(-1)).toEqual([4n, 0n, 0n, 0n, 0n, 0n, 0n, 0n])
    expect(from).toBe(s)
  })

  it('signs nothing for a grant that needs nothing', async () => {
    const whole = setUp()
    const { d, calls } = deps([whole])
    expect(await run(d)).toEqual({ kind: 'nothing-to-send', snapshot: whole })
    expect(calls).toEqual(['stage:checking', 'read', 'record', 'refund'])
  })

  it('sends a change of operators alone, from an account that has no USDC to give', async () => {
    const { d } = deps([setUp({ main: main({ balance: 3_000_000n, usdc: null }) })])
    const shown = { algoFromMain: 1_000n, usdcToGrant: 0n, swapUsdc: 0n }
    expect(await run(d, 250_000n, shown, [4n])).toMatchObject({ kind: 'funded' })
    expect(planSent(d)[0].calls.map((c) => c.method)).toEqual(['updateGrant'])
  })

  it('refuses a target past what the account can spend, before signing', async () => {
    const { d } = deps([s])
    expect(await run(d, 1_000_001n, shownFor(1_000_001n))).toEqual({
      kind: 'refused',
      reason: 'over-max',
    })
    expect(await run(d, 1_000_000n, shownFor(1_000_000n))).toMatchObject({ kind: 'funded' })
    expect(d.send).toHaveBeenCalledTimes(1)
  })

  it('refuses an account with no USDC, before signing', async () => {
    const { d } = deps([snapshot({ main: main({ balance: 3_000_000n, usdc: null }) })])
    expect(await run(d)).toEqual({ kind: 'refused', reason: 'no-usdc' })
    expect(d.send).not.toHaveBeenCalled()
  })

  // The grant can be spent or closed between the page and the click. The user
  // approved what the page showed, not whatever the grant needs by now.
  it('refuses when the group needs more ALGO than the user was shown', async () => {
    const { d } = deps([s])
    const out = await run(d, 250_000n, { ...CEILING, algoFromMain: NEW_GRANT_ALGO - 1n })
    expect(out).toEqual({ kind: 'refused', reason: 'costs-more' })
    expect(d.send).not.toHaveBeenCalled()
  })
})

// The site can spend its grant after the page has read it and before the user
// clicks: the same target then needs far more USDC than the page showed.
describe('runFunding, a grant spent between the page and the click', () => {
  // The page read a grant holding $0.25 and showed a top-up of one base unit.
  const shown: FundCeiling = { algoFromMain: 3_000n, usdcToGrant: 1n, swapUsdc: 0n }
  const spent = heldGrant({ usdcBalance: 0n })

  it('sends what was shown when the grant is as the page read it', async () => {
    const { d } = deps([setUp({ main: rich })])
    expect(await run(d, 250_001n, shown)).toMatchObject({ kind: 'funded' })
    expect(planSent(d)[0].usdcFromMain).toBe(1n)
  })

  it('refuses, with nothing signed, when the same target now needs more USDC', async () => {
    const { d } = deps([setUp({ main: rich, grant: spent })])
    expect(await run(d, 250_001n, shown)).toEqual({ kind: 'refused', reason: 'costs-more' })
    expect(d.send).not.toHaveBeenCalled()
  })

  it('holds the USDC to exactly what was shown', async () => {
    const { d } = deps([setUp({ main: rich })])
    expect(await run(d, 250_002n, shown)).toMatchObject({ reason: 'costs-more' })
    expect(await run(d, 250_001n, shown)).toMatchObject({ kind: 'funded' })
    expect(d.send).toHaveBeenCalledTimes(1)
  })

  it('refuses when the grant is spent while the swap runs', async () => {
    const short = setUp({ main: main({ balance: 501_000n }) })
    const after = setUp({ main: main({ balance: 1_002_000n }), grant: spent })
    const { d } = deps([short, after])
    const out = await run(d, 250_001n, { ...shown, swapUsdc: SWAP_USDC })
    expect(d.swap).toHaveBeenCalledTimes(1)
    expect(out).toEqual({ kind: 'refused', reason: 'costs-more' })
    expect(d.send).not.toHaveBeenCalled()
  })

  it('refuses when the grant was switched off meanwhile, and would be made again', async () => {
    const { d } = deps([snapshot({ main: rich })])
    expect(await run(d, 250_001n, shown)).toEqual({ kind: 'refused', reason: 'costs-more' })
    expect(d.record).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
  })
})

describe('runFunding, an account short of ALGO on mainnet', () => {
  it('quotes, swaps, reads again, then sends', async () => {
    const { d, calls } = deps([snapshot(), AFTER_SWAP])
    const out = await run(d)
    expect(out).toEqual({ kind: 'funded', snapshot: AFTER_SWAP, plan: planSent(d)[0] })
    expect(calls).toEqual([
      'stage:checking',
      'read',
      `quote:${paddedSwapAlgo(NEW_GRANT_ALGO)}`,
      'record',
      'stage:swapping',
      `swap:${SWAP_USDC}:${NEW_GRANT_ALGO}`,
      'stage:checking',
      'read',
      'stage:funding',
      'send',
      'refund',
    ])
  })

  // The router's real quote must reach the ALGO needed, unpadded: the swap
  // dep refuses a quote under this before it signs.
  it('gives the swap the unpadded ALGO as its floor', async () => {
    const { d } = deps([snapshot(), AFTER_SWAP])
    await run(d)
    expect(d.swap).toHaveBeenCalledWith(SWAP_USDC, NEW_GRANT_ALGO, expect.any(Function))
  })

  it('refuses a swap more than 5% dearer than shown, before swapping', async () => {
    const { d } = deps([snapshot(), AFTER_SWAP], {
      quoteSwap: vi.fn(async () => (SWAP_USDC * 105n) / 100n + 1n),
    })
    expect(await run(d)).toEqual({ kind: 'refused', reason: 'costs-more' })
    expect(d.swap).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
  })

  it('refuses a swap the user was shown none of', async () => {
    const { d } = deps([snapshot(), AFTER_SWAP])
    const out = await run(d, 250_000n, { ...CEILING, swapUsdc: 0n })
    expect(out).toEqual({ kind: 'refused', reason: 'costs-more' })
    expect(d.swap).not.toHaveBeenCalled()
  })

  it('counts the swap against what the account can spend, before swapping', async () => {
    const { d } = deps([snapshot(), AFTER_SWAP])
    const max = 1_000_000n - SWAP_USDC
    expect(await run(d, max + 1n, shownFor(max + 1n))).toEqual({
      kind: 'refused',
      reason: 'over-max',
    })
    expect(d.swap).not.toHaveBeenCalled()
    expect(await run(d, max, shownFor(max))).toMatchObject({ kind: 'funded' })
    // At what it really costs, which may be a little over the price shown.
    const { d: dearer } = deps([snapshot(), AFTER_SWAP], {
      quoteSwap: vi.fn(async () => (SWAP_USDC * 103n) / 100n),
    })
    expect(await run(dearer, max, shownFor(max))).toEqual({ kind: 'refused', reason: 'over-max' })
    expect(dearer.swap).not.toHaveBeenCalled()
  })

  // The page's "Up to" must be an amount Approve takes, even when the real
  // quote comes back as dear as the ceiling allows.
  it('funds the maximum the page offers, with the swap at the top of its drift', async () => {
    const s = snapshot()
    const offered = priceFunding(s, 200_000n, 0n, OPS).maxTargetUsdc
    const price = priceFunding(s, 200_000n, offered, OPS)
    expect(price.refusal).toBeNull()
    const dear = swapCeilingUsdc(price.swapUsdc)
    const { d } = deps(
      [s, { ...AFTER_SWAP, main: { ...AFTER_SWAP.main, usdc: RESERVE + 1_000_000n - dear } }],
      { quoteSwap: vi.fn(async () => dear) },
    )
    expect(await run(d, offered, ceilingOf(price))).toMatchObject({ kind: 'funded' })
  })

  it('stops when the swap bought too little for the group to land', async () => {
    const thin = snapshot({ main: main({ balance: MAIN_MBR + NEW_GRANT_ALGO - 1n }) })
    const { d } = deps([snapshot(), thin])
    expect(await run(d)).toEqual({ kind: 'refused', reason: 'needs-algo' })
    expect(d.swap).toHaveBeenCalledTimes(1)
    expect(d.send).not.toHaveBeenCalled()
  })

  it('sends when the swap left the account exactly at its minimum after the group', async () => {
    const exact = snapshot({ main: main({ balance: MAIN_MBR + NEW_GRANT_ALGO }) })
    const { d } = deps([snapshot(), exact])
    expect(await run(d)).toMatchObject({ kind: 'funded' })
    expect(d.swap).toHaveBeenCalledTimes(1)
  })

  it('refuses when another account is loaded after the swap', async () => {
    const swapped = { ...AFTER_SWAP, main: { ...AFTER_SWAP.main, address: OTHER } }
    const { d } = deps([snapshot(), swapped])
    expect(await run(d)).toEqual({ kind: 'refused', reason: 'account-changed' })
    expect(d.send).not.toHaveBeenCalled()
  })

  it('holds the group read after the swap to the same ALGO ceiling', async () => {
    const { d } = deps([snapshot(), { ...AFTER_SWAP, minFee: 2_000n }])
    expect(await run(d)).toMatchObject({ reason: 'costs-more' })
    expect(d.send).not.toHaveBeenCalled()
  })

  it('checks the USDC again after the swap, against what is left', async () => {
    const drained = { ...AFTER_SWAP, main: { ...AFTER_SWAP.main, usdc: RESERVE + 249_999n } }
    const { d } = deps([snapshot(), drained])
    expect(await run(d)).toMatchObject({ reason: 'over-max' })
    expect(d.send).not.toHaveBeenCalled()
  })
})

describe('runFunding, an account short of ALGO off mainnet', () => {
  it.each(['testnet', 'localnet'] as const)(
    'returns needs-algo on %s and never calls the router',
    async (network) => {
      const { d, calls } = deps([snapshot({ network })])
      expect(await run(d)).toEqual({ kind: 'refused', reason: 'needs-algo' })
      expect(d.quoteSwap).not.toHaveBeenCalled()
      expect(d.swap).not.toHaveBeenCalled()
      expect(d.send).not.toHaveBeenCalled()
      expect(calls).toEqual(['stage:checking', 'read'])
    },
  )

  it('funds without the router when the account holds the ALGO', async () => {
    const { d } = deps([snapshot({ network: 'testnet', main: rich })])
    expect(await run(d)).toMatchObject({ kind: 'funded' })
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
    const err = await run(d).catch((e: unknown) => e)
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
    await run(d).catch(() => {})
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
    expect(await run(d)).toEqual({ kind: 'funded', snapshot: after, plan: planSent(d)[0] })
    expect(d.swap).toHaveBeenCalledTimes(1)
    expect(stagesOf(calls)).toEqual(['checking', 'swapping', 'confirming', 'checking', 'funding'])
    expect(planSent(d)[1]).toBe(after)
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
    expect(await run(d)).toEqual({ kind: 'funded', snapshot: caught, plan: planSent(d)[0] })
    expect(calls.filter((c) => c.startsWith('pause'))).toEqual([`pause:${SWAP_SETTLE_PAUSE_MS}`])
  })

  // The read the watch let through is checked like the read after any swap.
  it.each([
    ['needs-algo', snapshot({ main: main({ balance: MAIN_MBR + NEW_GRANT_ALGO - 1n }) })],
    ['account-changed', { ...AFTER_SWAP, main: { ...AFTER_SWAP.main, address: OTHER } }],
    ['costs-more', { ...AFTER_SWAP, minFee: 2_000n }],
    ['over-max', { ...AFTER_SWAP, main: { ...AFTER_SWAP.main, usdc: RESERVE + 249_999n } }],
  ])('still refuses as %s after a swap the watch confirmed', async (reason, after) => {
    const { d } = deps([snapshot(), after], {
      swap: lostAfterSigning(),
      watchSwap: verdict({ kind: 'confirmed', round: ROUND }),
    })
    expect(await run(d)).toEqual({ kind: 'refused', reason })
    expect(d.send).not.toHaveBeenCalled()
  })

  it('stops with SwapFailedError, the swap’s error its cause, when the watch says expired', async () => {
    const { d, calls } = deps([snapshot(), AFTER_SWAP], {
      swap: lostAfterSigning(),
      watchSwap: verdict({ kind: 'expired' }),
    })
    const err = await run(d).catch((e: unknown) => e)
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
    await expect(run(d)).rejects.toBe(LOST)
    expect(d.readSnapshot).toHaveBeenCalledTimes(1)
    expect(d.send).not.toHaveBeenCalled()
    expect(stagesOf(calls)).toEqual(['checking', 'swapping', 'confirming'])
  })

  it('pauses for nothing and watches nothing when the swap succeeds', async () => {
    const { d, calls } = deps([snapshot(), AFTER_SWAP])
    await run(d)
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
    expect(await run(d)).toEqual({ kind: 'funded', snapshot: AFTER_SWAP, plan: planSent(d)[0] })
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
    const err = await run(d).catch((e: unknown) => e)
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
    expect(await run(d)).toMatchObject({ kind: 'funded' })
  })

  it('does not read again when the session is another account’s', async () => {
    const final = new AccountChangedError()
    const readSnapshot = flaky(1, final)
    const { d } = deps([], { readSnapshot })
    await expect(run(d)).rejects.toBe(final)
    expect(readSnapshot).toHaveBeenCalledTimes(2)
    expect(d.pause).not.toHaveBeenCalled()
  })

  it('does not retry the first read, before anything has been bought', async () => {
    const readSnapshot = vi.fn(async () => Promise.reject(new Error('offline')))
    const { d } = deps([], { readSnapshot })
    await expect(run(d)).rejects.toThrow('offline')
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
    expect(await run(d)).toEqual({
      kind: 'funded',
      snapshot: at(SWAP_ROUND),
      plan: planSent(d)[0],
    })
    expect(d.readSnapshot).toHaveBeenCalledTimes(3)
    expect(calls.filter((c) => c.startsWith('pause'))).toEqual([`pause:${SWAP_SETTLE_PAUSE_MS}`])
    expect(planSent(d)[1]).toEqual(at(SWAP_ROUND))
  })

  it('takes a read past the round at once', async () => {
    const { d } = deps([snapshot(), at(SWAP_ROUND + 1n)], { swap: confirmedIn(SWAP_ROUND) })
    expect(await run(d)).toMatchObject({ kind: 'funded' })
    expect(d.pause).not.toHaveBeenCalled()
  })

  it('throws AfterSwapReadError, with no cause, when every read stays behind', async () => {
    const { d } = deps([snapshot(), at(SWAP_ROUND - 1n)], { swap: confirmedIn(SWAP_ROUND) })
    const err = await run(d).catch((e: unknown) => e)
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
    expect(await run(d)).toMatchObject({ kind: 'funded' })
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
    await expect(run(d)).rejects.toBe(final)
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
    await expect(run(d)).rejects.toThrow('algod down')
    expect(d.send).not.toHaveBeenCalled()
  })

  it('passes a failed send on, and refunds nothing', async () => {
    const { d } = deps([snapshot({ main: rich })], {
      send: vi.fn(async () => {
        throw new Error('rejected')
      }),
    })
    await expect(run(d)).rejects.toThrow('rejected')
    expect(d.send).toHaveBeenCalledTimes(1)
    expect(d.refundStuck).not.toHaveBeenCalled()
  })
})

// The contract numbers grants for every owner alike, so a group that makes
// one names a number that another owner's can take first. algod then refuses
// the whole group, and the next number is tried.
describe('runFunding, a new grant whose number was taken', () => {
  const refusal = () => new GroupRejectedError(400, 'invalid Box reference', ['TX'])
  const numbered = (id: string) => snapshot({ main: rich, grant: { id, agent: AGENT, held: null } })
  const refusing = (times: number, err: () => Error = refusal) => {
    let sent = 0
    return vi.fn(async (_p: GrantFundingPlan, _s: FundSnapshot, _n: Uint8Array) => {
      if (sent++ < times) throw err()
    })
  }

  it('reads the next number, records that grant, and sends once more', async () => {
    const { d, calls } = deps([numbered('12'), numbered('13')], { send: refusing(1) })
    expect(await run(d)).toMatchObject({ kind: 'funded', snapshot: { grant: { id: '13' } } })
    expect(d.send).toHaveBeenCalledTimes(2)
    expect(planSent(d, 1)[0].calls[1].args[0]).toBe(13n)
    // Each grant's own record, and its own note.
    expect(vi.mocked(d.record).mock.calls.map(([s]) => s.grant.id)).toEqual(['12', '13'])
    expect(planSent(d, 1)[2]).not.toEqual(planSent(d, 0)[2])
    expect(calls.filter((c) => c.startsWith('pause'))).toEqual([`pause:${CREATE_RETRY_PAUSE_MS}`])
  })

  it('gives up after three groups', async () => {
    const reads = ['12', '13', '14', '15'].map(numbered)
    const { d } = deps(reads, { send: refusing(9) })
    await expect(run(d)).rejects.toBeInstanceOf(GroupRejectedError)
    expect(d.send).toHaveBeenCalledTimes(3)
    expect(CREATE_ATTEMPTS).toBe(3)
  })

  it('does not send again when the number is still free, so was not why', async () => {
    const { d } = deps([numbered('12')], { send: refusing(1) })
    await expect(run(d)).rejects.toBeInstanceOf(GroupRejectedError)
    expect(d.send).toHaveBeenCalledTimes(1)
  })

  // One that may have landed, or could still, would be made twice.
  it.each([
    ['undecided', () => new GroupUndecidedError(['TX'], ROUND)],
    ['expired', () => new GroupExpiredError(['TX'], ROUND)],
  ])('does not send again when the first is %s', async (_name, err) => {
    const { d } = deps([numbered('12'), numbered('13')], { send: refusing(1, err) })
    await expect(run(d)).rejects.toThrow()
    expect(d.send).toHaveBeenCalledTimes(1)
  })

  it('does not send a refused top-up again', async () => {
    const { d } = deps([setUp({ main: rich })], { send: refusing(1) })
    const shown = { algoFromMain: 3_000n, usdcToGrant: 1n, swapUsdc: 0n }
    await expect(run(d, 250_001n, shown)).rejects.toBeInstanceOf(GroupRejectedError)
    expect(d.send).toHaveBeenCalledTimes(1)
  })

  // Another popup, or another device, connected the same site meanwhile.
  it('takes the site’s grant when one is there now, rather than make a second', async () => {
    const made = setUp({ main: rich })
    const { d } = deps([numbered('12'), made], { send: refusing(1) })
    expect(await run(d)).toEqual({ kind: 'nothing-to-send', snapshot: made })
    expect(d.send).toHaveBeenCalledTimes(1)
  })

  // The other device took the very number this one named.
  it('tops the site’s grant up when it was made under the number lost', async () => {
    const held = ownedGrant({ id: 12n, usdcBalance: 100_000n })
    const made = snapshot({ main: rich, grant: { id: '12', agent: AGENT, held } })
    const { d } = deps([numbered('12'), made], { send: refusing(1) })
    expect(await run(d)).toMatchObject({ kind: 'funded', snapshot: made })
    expect(planSent(d, 1)[0]).toMatchObject({ creates: false, usdcFromMain: 150_000n })
  })

  it('holds the later group to the same ceiling', async () => {
    const dearer = { ...numbered('13'), minFee: 2_000n }
    const { d } = deps([numbered('12'), dearer], { send: refusing(1) })
    expect(await run(d)).toEqual({ kind: 'refused', reason: 'costs-more' })
    expect(d.send).toHaveBeenCalledTimes(1)
  })

  it('checks the USDC again for the later group', async () => {
    const drained = { ...numbered('13'), main: { ...rich, usdc: RESERVE + 1n } }
    const { d } = deps([numbered('12'), drained], { send: refusing(1) })
    expect(await run(d)).toEqual({ kind: 'refused', reason: 'over-max' })
    expect(d.send).toHaveBeenCalledTimes(1)
  })

  // The refusal is what happened. Reported as the read's own failure, the user
  // would be told the payment may still go through.
  it('reports the refusal when the read after it fails', async () => {
    const readSnapshot = vi
      .fn<FundDeps['readSnapshot']>()
      .mockResolvedValueOnce(numbered('12'))
      .mockRejectedValue(new Error('offline'))
    const { d } = deps([], { readSnapshot, send: refusing(1) })
    await expect(run(d)).rejects.toBeInstanceOf(GroupRejectedError)
  })

  // From behind the swap, the account shows none of the ALGO it bought.
  it('holds that read to the swap’s round', async () => {
    const swapped = ROUND + 5n
    const at = (id: string, round: bigint) => ({
      ...AFTER_SWAP,
      main: { ...AFTER_SWAP.main, round },
      grant: { id, agent: AGENT, held: null },
    })
    const { d } = deps([snapshot(), at('12', swapped), at('13', swapped - 1n), at('13', swapped)], {
      send: refusing(1),
      swap: vi.fn(async () => ({ confirmedRound: swapped })),
    })
    expect(await run(d)).toMatchObject({ kind: 'funded', snapshot: at('13', swapped) })
    expect(d.swap).toHaveBeenCalledTimes(1)
  })
})

// Requests whose node never answered hold their price and one of the site's
// four slots, and the site's key has no ALGO to refund them with.
describe('runFunding, the site’s stuck requests', () => {
  const shown = (algoFromMain: bigint): FundCeiling => ({
    algoFromMain,
    usdcToGrant: 0n,
    swapUsdc: 0n,
  })

  it('refunds them after the group, from the snapshot it sent from', async () => {
    const s = snapshot({ main: rich, stuck: stuck(1) })
    const { d, calls } = deps([s])
    const ceiling = { ...CEILING, algoFromMain: NEW_GRANT_ALGO + 1_000n }
    expect(await run(d, 250_000n, ceiling)).toMatchObject({ kind: 'funded' })
    expect(d.refundStuck).toHaveBeenCalledExactlyOnceWith(s)
    expect(calls.indexOf('refund')).toBeGreaterThan(calls.indexOf('send'))
  })

  it('refunds them when there is nothing else to do', async () => {
    const s = setUp({ stuck: stuck(2) })
    const { d } = deps([s])
    expect(await run(d, 250_000n, shown(2_000n))).toMatchObject({ kind: 'nothing-to-send' })
    expect(d.refundStuck).toHaveBeenCalledExactlyOnceWith(s)
  })

  it('leaves them for later when they would cost more than was shown', async () => {
    const { d } = deps([setUp({ stuck: stuck(2) })])
    expect(await run(d, 250_000n, shown(1_999n))).toMatchObject({ kind: 'nothing-to-send' })
    expect(d.refundStuck).not.toHaveBeenCalled()
  })

  it('refunds nothing for an approval it refuses', async () => {
    const { d } = deps([snapshot({ main: rich, stuck: stuck(1) })])
    expect(await run(d)).toEqual({ kind: 'refused', reason: 'costs-more' })
    expect(d.refundStuck).not.toHaveBeenCalled()
  })
})

// A crash after a signature must not leave a grant that no list on the device
// can name, and nothing local may fail once a swap has been signed. So the
// grant is recorded, and the note sealed, before the first signature of any
// kind; a grant already on chain, before any refusal too.
describe('runFunding, the device’s record of the grant', () => {
  const noteOf = async (d: ReturnType<typeof deps>['d'], call = 0) =>
    (await vi.mocked(d.record).mock.results[call].value).note as Uint8Array
  const count = (calls: string[], name: string) => calls.filter((c) => c === name).length
  const topUp: FundCeiling = { algoFromMain: 3_000n, usdcToGrant: 1n, swapUsdc: 0n }

  it('records a grant it finds straight after the first read, and sends the note it sealed', async () => {
    const s = setUp({ main: rich })
    const { d, calls } = deps([s])
    expect(await run(d, 250_001n, topUp)).toMatchObject({ kind: 'funded' })
    expect(calls).toEqual(['stage:checking', 'read', 'record', 'stage:funding', 'send', 'refund'])
    expect(d.record).toHaveBeenCalledExactlyOnceWith(s)
    expect(planSent(d)[2]).toBe(await noteOf(d))
  })

  it('records a new grant before the swap, once, and sends that note', async () => {
    const first = snapshot()
    const { d, calls } = deps([first, AFTER_SWAP])
    expect(await run(d)).toMatchObject({ kind: 'funded' })
    expect(calls.indexOf('record')).toBe(calls.indexOf('stage:swapping') - 1)
    expect(d.record).toHaveBeenCalledExactlyOnceWith(first)
    expect(planSent(d)[2]).toBe(await noteOf(d))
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
    const out = await run(d).catch((e: unknown) => e)
    expect(count(calls, 'record')).toBe(1)
    expect(vi.mocked(d.record).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(d.swap).mock.invocationCallOrder[0],
    )
    if (funds) {
      expect(out).toMatchObject({ kind: 'funded' })
      expect(planSent(d)[2]).toBe(await noteOf(d))
    } else {
      expect(d.send).not.toHaveBeenCalled()
    }
  })

  // The number the first read named can be taken while the swap runs.
  it('records the grant again when its number changed during the swap', async () => {
    const after = { ...AFTER_SWAP, grant: { ...AFTER_SWAP.grant, id: '13' } }
    const { d } = deps([snapshot(), after])
    expect(await run(d)).toMatchObject({ kind: 'funded' })
    expect(vi.mocked(d.record).mock.calls.map(([s]) => s.grant.id)).toEqual(['12', '13'])
    expect(planSent(d)[2]).toBe(await noteOf(d, 1))
  })

  // The key is handed over next: the device must know the grant it is on.
  it('records a grant that needs nothing', async () => {
    const s = setUp()
    const { d } = deps([s])
    expect(await run(d)).toEqual({ kind: 'nothing-to-send', snapshot: s })
    expect(d.record).toHaveBeenCalledExactlyOnceWith(s)
  })

  // The grant may have been made on another device. A refusal here is this
  // device's chance to learn whose it is.
  it.each([
    ['costs-more', setUp({ main: rich, grant: heldGrant({ usdcBalance: 0n }) }), 250_001n, topUp],
    ['over-max', setUp({ main: rich }), 1_250_001n, { ...topUp, usdcToGrant: 1_000_001n }],
    ['no-usdc', setUp({ main: main({ balance: 3_000_000n, usdc: null }) }), 250_001n, topUp],
    [
      'needs-algo',
      setUp({ network: 'testnet', main: main({ balance: 501_000n }) }),
      250_001n,
      topUp,
    ],
  ] as const)('records an existing grant it refuses as %s', async (reason, s, target, ceiling) => {
    const { d, calls } = deps([s])
    expect(await run(d, target, ceiling)).toEqual({ kind: 'refused', reason })
    expect(d.record).toHaveBeenCalledExactlyOnceWith(s)
    expect(calls.indexOf('record')).toBe(calls.indexOf('read') + 1)
    expect(d.swap).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
  })

  // A first approval refused before anything is signed leaves no trace.
  const over = 1_000_000n - SWAP_USDC + 1n
  it.each([
    [
      'costs-more',
      snapshot({ main: rich }),
      250_000n,
      { ...CEILING, algoFromMain: NEW_GRANT_ALGO - 1n },
      {},
    ],
    ['needs-algo off mainnet', snapshot({ network: 'testnet' }), 250_000n, CEILING, {}],
    ['over-max', snapshot({ main: rich }), 1_000_001n, shownFor(1_000_001n), {}],
    ['over-max with the swap counted', snapshot(), over, shownFor(over), {}],
    [
      'costs-more for a swap quote over the ceiling',
      snapshot(),
      250_000n,
      CEILING,
      { quoteSwap: vi.fn(async () => swapCeilingUsdc(SWAP_USDC) + 1n) },
    ],
  ])('records nothing for a new grant refused as %s', async (_name, s, target, ceiling, more) => {
    const { d } = deps([s], more)
    expect(await run(d, target, ceiling)).toMatchObject({ kind: 'refused' })
    expect(d.record).not.toHaveBeenCalled()
    expect(d.swap).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
  })

  it.each([
    ['before the swap', [snapshot(), AFTER_SWAP], CEILING, 250_000n],
    ['before the send', [snapshot({ main: rich })], CEILING, 250_000n],
    ['for a grant already on chain', [setUp({ main: rich })], topUp, 250_001n],
  ])(
    'passes a failed record on, with nothing signed, %s',
    async (_name, snapshots, shown, target) => {
      const failure = new Error('disk full')
      const { d, calls } = deps(snapshots, { record: vi.fn(async () => Promise.reject(failure)) })
      await expect(run(d, target, shown)).rejects.toBe(failure)
      expect(d.record).toHaveBeenCalledTimes(1)
      expect(d.swap).not.toHaveBeenCalled()
      expect(d.send).not.toHaveBeenCalled()
      // The stage never claimed a swap or a send: their failure copy would say
      // something may have moved.
      expect(calls.filter((c) => c.startsWith('stage:'))).toEqual(['stage:checking'])
    },
  )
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
    const s = snapshot({ main: rich })
    const { d } = deps([s])
    expect(await readFundOffer(d)).toEqual({ snapshot: s, usdcPerAlgo: null })
    expect(d.quoteSwap).not.toHaveBeenCalled()
  })

  it('never asks off mainnet', async () => {
    const { d } = deps([snapshot({ network: 'testnet' })])
    expect((await readFundOffer(d)).usdcPerAlgo).toBeNull()
    expect(d.quoteSwap).not.toHaveBeenCalled()
  })

  // The group a page may end up sending both funds the grant and changes its
  // operators, four fees in all: with a balance only that one takes under the
  // refill level, the rate must be there to price it.
  it.each([
    [503_999n, true],
    [504_000n, false],
  ])('with a set-up grant and a balance of %s, asks: %s', async (balance, asks) => {
    const { d } = deps([setUp({ main: main({ balance }) })])
    expect((await readFundOffer(d)).usdcPerAlgo !== null).toBe(asks)
  })
})

// A Settings top-up's read is pinned to the row's grant (./fund-chain). Its
// refusal after a swap is a fact about the grant, not a node that is behind:
// reading again cannot make the row's grant fundable.
describe('runFunding, a pinned read that refuses after the swap', () => {
  it.each(['switched-off', 'network'] as const)(
    'stops at once for %s: one read after the swap, no pause, nothing sent',
    async (reason) => {
      const refusal = new PinnedGrantError(reason)
      let read = 0
      const readSnapshot = vi.fn(async () => {
        read += 1
        if (read === 1) return setUp({ main: main({ balance: 501_000n }) })
        throw refusal
      })
      const { d } = deps([], { readSnapshot })
      const shown = { algoFromMain: 3_000n, usdcToGrant: 50_000n, swapUsdc: SWAP_USDC }
      await expect(runFundingAdding(50_000n, shown, d)).rejects.toBe(refusal)
      expect(readSnapshot).toHaveBeenCalledTimes(2)
      expect(d.pause).not.toHaveBeenCalled()
      expect(d.swap).toHaveBeenCalledTimes(1)
      expect(d.send).not.toHaveBeenCalled()
    },
  )
})

// The app can spend between the dialog's read and the send. An amount to add
// must send that amount, not the gap to a target the dialog worked out from an
// older balance.
describe('runFundingAdding', () => {
  // A top-up's three fees: the payment, the transfer and the call.
  const shown = (usdcToGrant: bigint): FundCeiling => ({
    algoFromMain: 3_000n,
    usdcToGrant,
    swapUsdc: 0n,
  })
  const spentTo = (usdcBalance: bigint) => heldGrant({ usdcBalance })

  it('sends exactly the amount when the grant holds less at the read than was shown', async () => {
    // The dialog saw $0.25 in the grant; the app spent $0.15 of it since.
    const spent = setUp({ main: rich, grant: spentTo(100_000n) })
    const { d } = deps([spent])
    expect(await runFundingAdding(50_000n, shown(50_000n), d)).toMatchObject({ kind: 'funded' })
    expect(planSent(d)[0].usdcFromMain).toBe(50_000n)
    expect(planSent(d)[1]).toBe(spent)
    // The target the dialog would have computed sends more, and is refused.
    const { d: fixed } = deps([spent])
    expect(await run(fixed, 300_000n, shown(50_000n))).toEqual({
      kind: 'refused',
      reason: 'costs-more',
    })
  })

  it('leaves the grant’s operators alone', async () => {
    const { d } = deps([setUp({ main: rich, grant: heldGrant({ operators: [77n] }) })])
    expect(await runFundingAdding(50_000n, shown(50_000n), d)).toMatchObject({ kind: 'funded' })
    expect(planSent(d)[0].calls.map((c) => c.method)).toEqual(['fundGrant'])
  })

  it('takes the target from the read after a swap, and sends exactly the amount again', async () => {
    const short = setUp({ main: main({ balance: 501_000n }) })
    // Bought ALGO in the account; the app spent from the grant meanwhile.
    const after = setUp({
      main: main({ balance: 1_003_000n, usdc: RESERVE + 1_000_000n - SWAP_USDC }),
      grant: spentTo(100_000n),
    })
    const { d } = deps([short, after])
    const out = await runFundingAdding(50_000n, { ...shown(50_000n), swapUsdc: SWAP_USDC }, d)
    expect(out).toMatchObject({ kind: 'funded', snapshot: after })
    expect(d.swap).toHaveBeenCalledTimes(1)
    expect(planSent(d)[0].usdcFromMain).toBe(50_000n)
    expect(planSent(d)[1]).toBe(after)
  })

  it('refuses a plan dearer in ALGO than shown, with nothing swapped or sent', async () => {
    const s = setUp({ main: rich })
    const { d } = deps([s])
    expect(await runFundingAdding(50_000n, { ...shown(50_000n), algoFromMain: 2_999n }, d)).toEqual(
      { kind: 'refused', reason: 'costs-more' },
    )
    expect(d.quoteSwap).not.toHaveBeenCalled()
    expect(d.swap).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
  })

  it('refuses a swap dearer than shown, with nothing swapped or sent', async () => {
    const short = setUp({ main: main({ balance: 501_000n }) })
    const { d } = deps([short], { quoteSwap: vi.fn(async () => swapCeilingUsdc(SWAP_USDC) + 1n) })
    expect(await runFundingAdding(50_000n, { ...shown(50_000n), swapUsdc: SWAP_USDC }, d)).toEqual({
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
    expect(d.send).not.toHaveBeenCalled()
    expect(await runFundingAdding(1_000_000n, shown(1_000_000n), d)).toMatchObject({
      kind: 'funded',
    })
  })

  it('refuses any amount from an account with nothing it can spend, and signs nothing', async () => {
    const { d } = deps([setUp({ main: main({ balance: 3_000_000n, usdc: RESERVE }) })])
    expect(await runFundingAdding(1n, shown(1n), d)).toEqual({ kind: 'refused', reason: 'no-usdc' })
    expect(d.swap).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
  })
})
