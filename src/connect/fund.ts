/**
 * Funding a grant when the user approves a site, tops a grant up or makes one
 * for an agent of their own: what it will cost, and the order its checks and
 * its on-chain steps run in.
 *
 * The site can spend from its grant at any time, and its tickets come and go.
 * So what leaves the user's account is worked out from chain at approval time,
 * shown before the click, and refused if it has grown since.
 *
 * The device's record of the grant is written, and the group's note sealed,
 * before anything is signed, the setup swap included. A crash after a
 * signature must not leave a grant no list on this device can name, and the
 * record's own failures (deriving its keys, sealing, IndexedDB) all come
 * before a swap is signed, when stopping still costs nothing.
 *
 * No I/O here: the reads, the record, the swap and the send arrive as
 * `FundDeps` (./fund-chain).
 */
import type { OwnedGrantTicket } from '@txnlab/zerosignal'

import type { Network } from '../algorand/algod'
import { AUTOSWAP_LOW_TRIGGER_MICROALGOS, AUTOSWAP_TARGET_MICROALGOS } from '../funding/convert'
import { checkUsdcOut, maxTargetUsdc } from './allowance'
import type { AccountSnapshot } from './chain'
import {
  type GrantFundingPlan,
  type GrantSetup,
  type SiteGrant,
  planGrantFunding,
} from './grant-plan'
import { GroupRejectedError } from './send-group'
import type { SwapRef, SwapVerdict } from './swap-watch'

/** Everything a fund is planned from, read together. */
export interface FundSnapshot {
  network: Network
  main: AccountSnapshot
  grant: SiteGrant
  /** How the grant is made or kept; absent for a site's. */
  setup?: GrantSetup
  /** The lease the group carries: a site's is one for all of its (./grant-key). */
  lease: Uint8Array
  ticketMbr: bigint
  minFee: bigint
  algoUsdPrice: number | null
  /**
   * The grant's open tickets no node answered, past their deadline. The site's
   * key holds nothing to refund them with, and each keeps its price and one of
   * the site's four slots until someone does, so an approval does.
   */
  stuck: readonly OwnedGrantTicket[]
}

/** USDC the site's grant holds free of open tickets. */
export function heldUsdc(s: Pick<FundSnapshot, 'grant'>): bigint {
  return s.grant.held?.usdcBalance ?? 0n
}

export interface Funding {
  plan: GrantFundingPlan
  /** ALGO that leaves the account in all: the group's, and a fee for each refund. */
  algoFromMain: bigint
  /** ALGO a swap must buy before the group can be sent; 0 when none is needed. */
  swapAlgo: bigint
}

/**
 * The group for `targetUsdc`, and whether the user's account must buy ALGO
 * first.
 *
 * It must when paying for the group would leave it under the level the
 * autoswap refills at. The chat tab would otherwise run that refill a moment
 * later, out of the USDC reserve the allowance bound has just kept back. The
 * swap is sized as that refill is: to the autoswap's target, with this
 * group's ALGO on top.
 */
export function deriveFunding(
  s: FundSnapshot,
  targetUsdc: bigint,
  operators: readonly bigint[] | null,
): Funding {
  const plan = planGrantFunding({
    grant: s.grant,
    ...(s.setup !== undefined && { setup: s.setup }),
    operators,
    ticketMbr: s.ticketMbr,
    minFee: s.minFee,
    targetUsdc,
  })
  const algoFromMain = plan.algoFromMain + BigInt(s.stuck.length) * s.minFee
  // Refunds alone are worth no swap: they are tried, and may wait.
  if (plan.calls.length === 0) return { plan, algoFromMain, swapAlgo: 0n }
  const floor =
    s.main.minBalance > AUTOSWAP_LOW_TRIGGER_MICROALGOS
      ? s.main.minBalance
      : AUTOSWAP_LOW_TRIGGER_MICROALGOS
  if (s.main.balance - algoFromMain >= floor) return { plan, algoFromMain, swapAlgo: 0n }
  const want =
    (floor > AUTOSWAP_TARGET_MICROALGOS ? floor : AUTOSWAP_TARGET_MICROALGOS) + algoFromMain
  return { plan, algoFromMain, swapAlgo: want - s.main.balance }
}

// The quote is a rate from a small probe, scaled up. Asking for this much more
// than is needed covers the swap's own fees and a real quote a little worse
// than the probe's.
const SWAP_PAD_BPS = 300n
const BPS = 10_000n

/** The ALGO to ask the router for, to be sure of `swapAlgo`. Rounded up. */
export function paddedSwapAlgo(swapAlgo: bigint): bigint {
  return (swapAlgo * (BPS + SWAP_PAD_BPS) + BPS - 1n) / BPS
}

/** USDC for `algo` at `usdcPerAlgo` (µUSDC per whole ALGO). Rounded up. */
export function usdcForAlgo(algo: bigint, usdcPerAlgo: bigint): bigint {
  return (algo * usdcPerAlgo + 999_999n) / 1_000_000n
}

// How much dearer than shown a swap may be at approval before it is refused.
const SWAP_DRIFT_BPS = 500n

/**
 * What the user was shown before approving: the most this approval may take
 * from their account, each figure on its own. All three can grow between the
 * page's read and the click. The USDC to the grant is the one a site can push
 * furthest: spending the grant just before the click would turn a top-up of a
 * cent into one of the whole target.
 */
export interface FundCeiling {
  algoFromMain: bigint
  usdcToGrant: bigint
  swapUsdc: bigint
}

/**
 * The most a swap shown at `shown` USDC may cost at approval: the largest
 * amount swapWithinCeiling accepts, so rounded down.
 */
export function swapCeilingUsdc(shown: bigint): bigint {
  return (shown * (BPS + SWAP_DRIFT_BPS)) / BPS
}

export function swapWithinCeiling(usdcIn: bigint, shown: bigint): boolean {
  return usdcIn * BPS <= shown * (BPS + SWAP_DRIFT_BPS)
}

function withinCeiling(f: Funding, ceiling: FundCeiling): boolean {
  return f.algoFromMain <= ceiling.algoFromMain && f.plan.usdcFromMain <= ceiling.usdcToGrant
}

/** What an approval for `targetUsdc` would do, for the page to show. */
export interface FundingPrice extends Funding {
  /** USDC the swap is expected to spend; 0 with no swap. */
  swapUsdc: bigint
  /** ALGO the swap is expected to buy; 0 with no swap. */
  swapAlgoBought: bigint
  /** USDC that leaves the account in all: to the grant, and into the swap. */
  usdcFromMain: bigint
  /**
   * The change in the account's own ALGO: what the swap buys less what the
   * approval takes. Negative when the account ends with less ALGO, positive
   * when the swap also tops its own float up.
   */
  algoChange: bigint
  /** The highest target this account can fund. */
  maxTargetUsdc: bigint
  /** Why Approve would refuse, when the snapshot already says it would. */
  refusal: SnapshotRefusal | null
}

/** The ceiling an approval at this price is held to: what the page showed. */
export function ceilingOf(price: FundingPrice): FundCeiling {
  return {
    algoFromMain: price.algoFromMain,
    usdcToGrant: price.plan.usdcFromMain,
    swapUsdc: price.swapUsdc,
  }
}

/**
 * Operators no grant names, since no operator has this id: with them the plan
 * is the dearest one, which also changes the list. What a page prices by until
 * the user has picked any.
 */
export const OTHER_OPERATORS: readonly bigint[] = [0xffff_ffff_ffff_ffffn]

/**
 * Prices an approval from a snapshot. `usdcPerAlgo` is the router's rate, or
 * null when it was not asked (off mainnet, where there is no swap to price).
 * `operators` null leaves the grant's as they are.
 */
export function priceFunding(
  s: FundSnapshot,
  usdcPerAlgo: bigint | null,
  targetUsdc: bigint,
  operators: readonly bigint[] | null,
): FundingPrice {
  const funding = deriveFunding(s, targetUsdc, operators)
  const price = (swapAlgo: bigint) =>
    swapAlgo > 0n && usdcPerAlgo !== null ? usdcForAlgo(paddedSwapAlgo(swapAlgo), usdcPerAlgo) : 0n
  const swapUsdc = price(funding.swapAlgo)
  const held = heldUsdc(s)
  // The maximum, and the page's own over-max refusal, allow for the dearest
  // approval the ceilings would still let through: a group that sends USDC,
  // and a swap at the top of its drift. A target the page offers must not be
  // refused at Approve for a fee or a tick in the rate.
  const max = maxTargetUsdc({
    mainUsdc: s.main.usdc,
    heldUsdc: held,
    swapUsdc: swapCeilingUsdc(price(deriveFunding(s, held + 1n, OTHER_OPERATORS).swapAlgo)),
    algoUsdPrice: s.algoUsdPrice,
  })
  const swapAlgoBought = swapUsdc > 0n ? paddedSwapAlgo(funding.swapAlgo) : 0n
  return {
    ...funding,
    swapUsdc,
    swapAlgoBought,
    usdcFromMain: funding.plan.usdcFromMain + swapUsdc,
    algoChange: swapAlgoBought - funding.algoFromMain,
    maxTargetUsdc: max,
    refusal: refusalFromSnapshot(s, funding, swapCeilingUsdc(swapUsdc)),
  }
}

export type FundRefusal =
  /** The account is short of ALGO and this network has no swap to buy it. */
  | 'needs-algo'
  | 'no-usdc'
  | 'over-max'
  /** The approval would cost more than the user was shown. */
  | 'costs-more'
  /** Another account since the first read. */
  | 'account-changed'

/** The refusals one read can show; the other two take a second read to see. */
export type SnapshotRefusal = Exclude<FundRefusal, 'costs-more' | 'account-changed'>

/**
 * The session's account is not the one this approval was opened for: another
 * tab signed in as someone else. Thrown by the read (./fund-chain), whose keys
 * would otherwise be another account's.
 */
export class AccountChangedError extends Error {
  constructor() {
    super('the session account changed')
    this.name = 'AccountChangedError'
  }
}

/** What a snapshot alone says Approve would refuse, for the page to show early. */
function refusalFromSnapshot(
  s: FundSnapshot,
  f: Funding,
  swapUsdc: bigint,
): SnapshotRefusal | null {
  if (f.plan.calls.length === 0) return null
  if (f.swapAlgo > 0n && s.network !== 'mainnet') return 'needs-algo'
  const verdict = checkUsdcOut({
    mainUsdc: s.main.usdc,
    usdcToGrant: f.plan.usdcFromMain,
    swapUsdc,
    algoUsdPrice: s.algoUsdPrice,
  })
  return verdict === 'ok' ? null : verdict
}

export type FundStage = 'checking' | 'swapping' | 'confirming' | 'funding'

/**
 * The setup swap did not land and never can: it failed before it was signed,
 * or every round it was valid for has passed without it. Nothing left the
 * user's account. The swap's own error is the cause.
 */
export class SwapFailedError extends Error {
  constructor(cause: unknown) {
    super('the swap did not land', { cause })
    this.name = 'SwapFailedError'
  }
}

/**
 * The router could not price the conversion of USDC to ALGO. Thrown by the
 * quote dep (./fund-chain) before anything is signed: a quote is asked for
 * only while an approval is priced, and at Approve ahead of the swap.
 */
export class QuoteFailedError extends Error {
  constructor(cause: unknown) {
    super('the router could not price the conversion', { cause })
    this.name = 'QuoteFailedError'
  }
}

/**
 * The setup swap landed, but the account could not be read at or past the
 * round it landed in, so nothing was sent to the grant. The cause is the last
 * read that failed, when one did.
 */
export class AfterSwapReadError extends Error {
  constructor(cause?: unknown) {
    super(
      'the account could not be read after the swap',
      cause === undefined ? undefined : { cause },
    )
    this.name = 'AfterSwapReadError'
  }
}

export interface FundDeps {
  readSnapshot(): Promise<FundSnapshot>
  /** USDC the router wants for `algo` µALGO. Only ever called on mainnet. */
  quoteSwap(algo: bigint): Promise<bigint>
  /**
   * Record the snapshot's grant on this device and seal the note its group
   * carries, if it carries one. Resolves only once the record is durable.
   */
  record(snapshot: FundSnapshot): Promise<{ note: Uint8Array | null }>
  /**
   * Swap `usdcIn` for ALGO; must fail, before signing, on a quote under
   * `minAlgo`. Calls `onSigned` once the swap is signed and before it is
   * sent, so a throw after that can be followed up by `watchSwap`. Resolves
   * with the round the swap confirmed in.
   */
  swap(
    usdcIn: bigint,
    minAlgo: bigint,
    onSigned: (ref: SwapRef) => void,
  ): Promise<{ confirmedRound: bigint }>
  /** Whether a signed swap landed, read from `network`'s blocks (./swap-watch). */
  watchSwap(ref: SwapRef, network: Network): Promise<SwapVerdict>
  /**
   * Send the group and wait for it to confirm. The note is `record`'s, so a
   * group cannot be sent for a grant this device has not recorded.
   */
  send(plan: GrantFundingPlan, snapshot: FundSnapshot, note: Uint8Array | null): Promise<void>
  /** Refund the snapshot's stuck tickets. Never throws: one left can wait for the next. */
  refundStuck(snapshot: FundSnapshot): Promise<void>
  /** Wait this long. Only between reads. */
  pause(ms: number): Promise<void>
  onStage?(stage: FundStage): void
}

/**
 * After a swap, how many more times, and how far apart, the account is read
 * before giving up on a read that has caught up with it. The swap's round is
 * already final, so this waits only on a node that is behind (the public
 * algod is load-balanced) or a connection coming back.
 */
export const SWAP_SETTLE_READS = 4
export const SWAP_SETTLE_PAUSE_MS = 3_000

/**
 * How many times a group that makes a grant is sent, and how long before the
 * chain is read again for the next. It names the number the contract gives out
 * next, and is refused whole when another owner's grant takes that first.
 */
export const CREATE_ATTEMPTS = 3
export const CREATE_RETRY_PAUSE_MS = 3_000

/** Why a read held to one grant (./fund-chain's `pin`) refused what it found. */
export type PinRefusal =
  /** The algod setting serves another network than the row's. */
  | 'network'
  /** The site can no longer spend from the row's grant, or it is gone. */
  | 'switched-off'

export class PinnedGrantError extends Error {
  readonly reason: PinRefusal
  constructor(reason: PinRefusal) {
    super(`not the pinned grant: ${reason}`)
    this.name = 'PinnedGrantError'
    this.reason = reason
  }
}

/** A failed read that reading again cannot change. */
function readIsFinal(err: unknown): boolean {
  return err instanceof AccountChangedError || err instanceof PinnedGrantError
}

/**
 * The read after a swap that landed in `minRound`. One from an earlier round
 * shows the account without the bought ALGO: planned from it, the group could
 * be refused as short of ALGO, or priced against USDC the swap already spent.
 * Giving up releases the lock with the bought ALGO in the account, for the
 * chat tab to sell back, so a read that fails or is behind is tried again.
 */
async function readAfterSwap(
  deps: Pick<FundDeps, 'readSnapshot' | 'pause'>,
  minRound: bigint,
): Promise<FundSnapshot> {
  let lastError: unknown
  for (let retry = 0; ; retry++) {
    try {
      const s = await deps.readSnapshot()
      if (s.main.round >= minRound) return s
    } catch (err) {
      if (readIsFinal(err)) throw err
      lastError = err
    }
    if (retry === SWAP_SETTLE_READS) throw new AfterSwapReadError(lastError)
    await deps.pause(SWAP_SETTLE_PAUSE_MS)
  }
}

/** What the page needs to price an approval: one read, and the router's rate. */
export interface FundOffer {
  snapshot: FundSnapshot
  /** µUSDC per whole ALGO; null when no swap could be needed, or none exists. */
  usdcPerAlgo: bigint | null
}

const ONE_ALGO = 1_000_000n

/**
 * Reads what an approval would start from. The router is asked for its rate
 * only when a group that sends USDC (the dearest one) would need a swap, and
 * never off mainnet.
 *
 * It is not handed `record`: this read runs before the user has approved
 * anything, and an app the user only looked at must not join the device's list.
 */
export async function readFundOffer(
  deps: Pick<FundDeps, 'readSnapshot' | 'quoteSwap'>,
): Promise<FundOffer> {
  const snapshot = await deps.readSnapshot()
  const dearest = deriveFunding(snapshot, heldUsdc(snapshot) + 1n, OTHER_OPERATORS)
  const swaps = dearest.swapAlgo > 0n && snapshot.network === 'mainnet'
  return { snapshot, usdcPerAlgo: swaps ? await deps.quoteSwap(ONE_ALGO) : null }
}

export type FundOutcome =
  /** `plan` is the group that was sent, for the page to say what went. */
  | { kind: 'funded'; snapshot: FundSnapshot; plan: GrantFundingPlan }
  /** The grant already had everything; no group was signed. */
  | { kind: 'nothing-to-send'; snapshot: FundSnapshot }
  | { kind: 'refused'; reason: FundRefusal }

const refused = (reason: FundRefusal): FundOutcome => ({ kind: 'refused', reason })

/**
 * Brings the site's grant to `targetUsdc`, paying `operators`, and makes it if
 * the site has none. Nothing is signed until every check has passed on a fresh
 * read; a throw from a dep passes through.
 *
 * A grant already on chain is recorded straight after the first read, before
 * any refusal: it may have been made on another device, and a reconnect or a
 * refused approval is this device's chance to learn its site's name. A new one
 * is recorded only once it is about to be signed for, so an approval refused
 * at its checks writes nothing.
 *
 * So a device that cannot write its list cannot approve at all, a reconnect
 * that sends nothing included: handing out a key for a grant this device can
 * then only show by number is what the record exists to prevent.
 */
export function runFunding(
  targetUsdc: bigint,
  operators: readonly bigint[],
  ceiling: FundCeiling,
  deps: FundDeps,
): Promise<FundOutcome> {
  return fund(() => targetUsdc, operators, ceiling, deps)
}

/**
 * Adds `addUsdc` to the grant and leaves its operators alone: runFunding, with
 * the target taken from each read it plans from, the one after a swap
 * included. The site can spend between the dialog's read and the send; a fixed
 * target would then send more than the user typed, or be refused for it.
 */
export function runFundingAdding(
  addUsdc: bigint,
  ceiling: FundCeiling,
  deps: FundDeps,
): Promise<FundOutcome> {
  return fund((s) => heldUsdc(s) + addUsdc, null, ceiling, deps)
}

async function fund(
  targetOf: (s: FundSnapshot) => bigint,
  operators: readonly bigint[] | null,
  ceiling: FundCeiling,
  deps: FundDeps,
): Promise<FundOutcome> {
  deps.onStage?.('checking')
  let s = await deps.readSnapshot()
  let f = deriveFunding(s, targetOf(s), operators)

  let sealed: { grantId: string; note: Uint8Array | null } | null = null
  // Once per grant: only a create that lost its number changes which.
  const recorded = async (snapshot: FundSnapshot): Promise<Uint8Array | null> => {
    if (sealed?.grantId !== snapshot.grant.id) {
      sealed = { grantId: snapshot.grant.id, note: (await deps.record(snapshot)).note }
    }
    return sealed.note
  }
  const nothingToSend = async (snapshot: FundSnapshot): Promise<FundOutcome> => {
    // The app can leave another request stuck between the page's read and this
    // one. Its refund waits, rather than cost more than was shown.
    if (f.algoFromMain <= ceiling.algoFromMain) await deps.refundStuck(snapshot)
    return { kind: 'nothing-to-send', snapshot }
  }
  // Plans again from a later read. Null when the group can go.
  const replan = async (next: FundSnapshot): Promise<FundOutcome | null> => {
    s = next
    f = deriveFunding(s, targetOf(s), operators)
    if (f.plan.calls.length === 0) return nothingToSend(s)
    if (!withinCeiling(f, ceiling)) return refused('costs-more')
    // One swap per approval. If it bought too little for the group to land at
    // all, stop here: the ALGO it did buy stays in the account.
    if (s.main.balance - f.algoFromMain < s.main.minBalance) return refused('needs-algo')
    return null
  }
  if (s.grant.held !== null) await recorded(s)

  if (f.plan.calls.length === 0) return nothingToSend(s)
  if (!withinCeiling(f, ceiling)) return refused('costs-more')

  let swapRound: bigint | null = null
  if (f.swapAlgo > 0n) {
    // Off mainnet the router's quote and swap are stand-ins that move nothing.
    if (s.network !== 'mainnet') return refused('needs-algo')
    const usdcIn = await deps.quoteSwap(paddedSwapAlgo(f.swapAlgo))
    if (!swapWithinCeiling(usdcIn, ceiling.swapUsdc)) return refused('costs-more')
    const verdict = checkUsdcOut({
      mainUsdc: s.main.usdc,
      usdcToGrant: f.plan.usdcFromMain,
      swapUsdc: usdcIn,
      algoUsdPrice: s.algoUsdPrice,
    })
    if (verdict !== 'ok') return refused(verdict)

    // Before the stage moves on: a record that fails has signed nothing, and
    // the swapping stage's copy would say a conversion may have run.
    await recorded(s)
    deps.onStage?.('swapping')
    // Cast, not inferred: assigned in a callback, which narrowing cannot see.
    let signed = null as SwapRef | null
    let confirmedRound: bigint
    try {
      ;({ confirmedRound } = await deps.swap(usdcIn, f.swapAlgo, (ref) => {
        signed = ref
      }))
    } catch (err) {
      // Nothing signed, so nothing sent: there is nothing to wait for.
      if (signed === null) throw new SwapFailedError(err)
      // Signed, and perhaps sent: the router's wait for it can fail by itself.
      // Giving up here would release the lock with any ALGO it bought in the
      // account, for the chat tab to sell back. So the lock is held until the
      // swap's own window says whether it landed.
      deps.onStage?.('confirming')
      const landed = await deps.watchSwap(signed, s.network)
      if (landed.kind === 'expired') throw new SwapFailedError(err)
      // Undecided: it may still land, so nothing here may say it did not.
      if (landed.kind === 'unknown') throw err
      confirmedRound = landed.round
    }

    // The swap moved the account's balances, and time has passed: plan again
    // from what is there now.
    deps.onStage?.('checking')
    const before = s.main.address
    swapRound = confirmedRound
    const next = await readAfterSwap(deps, confirmedRound)
    if (next.main.address !== before) return refused('account-changed')
    const stop = await replan(next)
    if (stop !== null) return stop
  }

  for (let attempt = 1; ; attempt++) {
    const verdict = checkUsdcOut({
      mainUsdc: s.main.usdc,
      usdcToGrant: f.plan.usdcFromMain,
      swapUsdc: 0n,
      algoUsdPrice: s.algoUsdPrice,
    })
    if (verdict !== 'ok') return refused(verdict)
    const note = await recorded(s)
    deps.onStage?.('funding')
    try {
      await deps.send(f.plan, s, note)
      break
    } catch (err) {
      // Refused outright, so nothing of it landed or can.
      if (!f.plan.creates || !(err instanceof GroupRejectedError)) throw err
      if (attempt === CREATE_ATTEMPTS) throw err
      const lost = s.grant.id
      await deps.pause(CREATE_RETRY_PAUSE_MS)
      let next: FundSnapshot
      try {
        next = await (swapRound === null ? deps.readSnapshot() : readAfterSwap(deps, swapRound))
      } catch {
        // The refusal is what happened: the read's own failure would say the
        // group may still land.
        throw err
      }
      // The number is still free, so that is not why.
      if (next.grant.held === null && next.grant.id === lost) throw err
      const stop = await replan(next)
      if (stop !== null) return stop
    }
  }
  await deps.refundStuck(s)
  return { kind: 'funded', snapshot: s, plan: f.plan }
}
