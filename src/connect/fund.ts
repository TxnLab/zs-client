/**
 * Funding an origin's card when the user approves: what the approval will
 * cost, and the order its checks and its two on-chain steps run in.
 *
 * The app holds the card's key. Between two approvals it can withdraw the
 * card's pool, close its opt-ins and spend its float, and the next approval
 * then pays for that setup again. So what leaves the user's account is worked
 * out from chain at approval time, shown before the click, and refused if it
 * has grown since.
 *
 * The device's record of the card is written, and the group's note sealed,
 * before anything is signed, the setup swap included. A crash after a
 * signature must not leave a funded card that no list on this device shows,
 * and the record's own failures (deriving its keys, sealing, IndexedDB) all
 * come before a swap is signed, when stopping still costs nothing.
 *
 * No I/O here: the reads, the record, the swap and the send arrive as
 * `FundDeps` (./fund-chain).
 */
import type { PayerDeposit } from '@txnlab/zerosignal'

import type { Network } from '../algorand/algod'
import { AUTOSWAP_LOW_TRIGGER_MICROALGOS, AUTOSWAP_TARGET_MICROALGOS } from '../funding/convert'
import { checkUsdcOut, maxTargetUsdc } from './allowance'
import { cardFundable, type CardClass } from './card-state'
import type { AccountSnapshot } from './chain'
import { planCardFunding, type CardFundingPlan } from './fund-plan'
import { GenerationWalkError } from './generation'
import type { SwapRef, SwapVerdict } from './swap-watch'

/** Everything a fund is planned from, read together. */
export interface FundSnapshot {
  network: Network
  generation: number
  main: AccountSnapshot
  card: AccountSnapshot
  cardClass: CardClass
  /** The card's prepaid pool in the escrow app. */
  deposit: PayerDeposit
  ticketMbr: bigint
  quotaDue: bigint
  minFee: bigint
  algoUsdPrice: number | null
}

export interface Funding {
  plan: CardFundingPlan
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
export function deriveFunding(s: FundSnapshot, targetUsdc: bigint): Funding {
  const plan = planCardFunding({
    card: s.card,
    deposit: s.deposit,
    ticketMbr: s.ticketMbr,
    quotaDue: s.quotaDue,
    minFee: s.minFee,
    targetUsdc,
  })
  if (plan.algoFromMain === 0n) return { plan, swapAlgo: 0n }
  const floor =
    s.main.minBalance > AUTOSWAP_LOW_TRIGGER_MICROALGOS
      ? s.main.minBalance
      : AUTOSWAP_LOW_TRIGGER_MICROALGOS
  if (s.main.balance - plan.algoFromMain >= floor) return { plan, swapAlgo: 0n }
  const want =
    (floor > AUTOSWAP_TARGET_MICROALGOS ? floor : AUTOSWAP_TARGET_MICROALGOS) + plan.algoFromMain
  return { plan, swapAlgo: want - s.main.balance }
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
 * page's read and the click. The USDC to the card is the one an app can push
 * furthest: it holds the card's key, and emptying the card just before the
 * click would turn a top-up of a cent into one of the whole target.
 */
export interface FundCeiling {
  algoFromMain: bigint
  usdcToCard: bigint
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

function planWithinCeiling(plan: CardFundingPlan, ceiling: FundCeiling): boolean {
  return plan.algoFromMain <= ceiling.algoFromMain && plan.usdcFromMain <= ceiling.usdcToCard
}

/** What an approval for `targetUsdc` would do, for the page to show. */
export interface FundingPrice extends Funding {
  /** USDC the swap is expected to spend; 0 with no swap. */
  swapUsdc: bigint
  /** ALGO the swap is expected to buy; 0 with no swap. */
  swapAlgoBought: bigint
  /** USDC that leaves the account in all: to the card, and into the swap. */
  usdcFromMain: bigint
  /**
   * The change in the account's own ALGO: what the swap buys less what the
   * group takes. Negative when the account ends with less ALGO, positive when
   * the swap also tops its own float up.
   */
  algoChange: bigint
  /** The highest target this account can fund. */
  maxTargetUsdc: bigint
  /** Why Approve would refuse, when the snapshot already says it would. */
  refusal: SnapshotRefusal | null
}

/**
 * Prices an approval from a snapshot. `usdcPerAlgo` is the router's rate, or
 * null when it was not asked (off mainnet, where there is no swap to price).
 */
export function priceFunding(
  s: FundSnapshot,
  usdcPerAlgo: bigint | null,
  targetUsdc: bigint,
): FundingPrice {
  const funding = deriveFunding(s, targetUsdc)
  const price = (swapAlgo: bigint) =>
    swapAlgo > 0n && usdcPerAlgo !== null ? usdcForAlgo(paddedSwapAlgo(swapAlgo), usdcPerAlgo) : 0n
  const swapUsdc = price(funding.swapAlgo)
  const held = s.card.usdc ?? 0n
  // The maximum, and the page's own over-max refusal, allow for the dearest
  // approval the ceilings would still let through: a group that sends USDC,
  // and a swap at the top of its drift. A target the page offers must not be
  // refused at Approve for a fee or a tick in the rate.
  const max = maxTargetUsdc({
    mainUsdc: s.main.usdc,
    cardUsdc: held,
    swapUsdc: swapCeilingUsdc(price(deriveFunding(s, held + 1n).swapAlgo)),
    algoUsdPrice: s.algoUsdPrice,
  })
  const swapAlgoBought = swapUsdc > 0n ? paddedSwapAlgo(funding.swapAlgo) : 0n
  return {
    ...funding,
    swapUsdc,
    swapAlgoBought,
    usdcFromMain: funding.plan.usdcFromMain + swapUsdc,
    algoChange: swapAlgoBought - funding.plan.algoFromMain,
    maxTargetUsdc: max,
    refusal: refusalFromSnapshot(s, funding, swapCeilingUsdc(swapUsdc)),
  }
}

export type FundRefusal =
  /** The card is rekeyed to the user's own account: revoked in all but record. */
  | 'card-killed'
  /** The card is rekeyed to a key that is neither the app's nor the user's. */
  | 'card-foreign'
  /** The account is short of ALGO and this network has no swap to buy it. */
  | 'needs-algo'
  | 'no-usdc'
  | 'over-max'
  /** The approval would cost more than the user was shown. */
  | 'costs-more'
  /** Another account, or another card, since the first read. */
  | 'account-changed'

/** The refusals one read can show; the other two take a second read to see. */
export type SnapshotRefusal = Exclude<FundRefusal, 'costs-more' | 'account-changed'>

/**
 * The session's account is not the one this approval was opened for: another
 * tab signed in as someone else. Thrown by the read (./fund-chain), which
 * would otherwise walk another account's tombstones as this account's.
 */
export class AccountChangedError extends Error {
  constructor() {
    super('the session account changed')
    this.name = 'AccountChangedError'
  }
}

function cardRefusal(cardClass: CardClass): 'card-killed' | 'card-foreign' | null {
  if (cardClass === 'killed') return 'card-killed'
  return cardFundable(cardClass) ? null : 'card-foreign'
}

/** What a snapshot alone says Approve would refuse, for the page to show early. */
function refusalFromSnapshot(
  s: FundSnapshot,
  f: Funding,
  swapUsdc: bigint,
): SnapshotRefusal | null {
  const card = cardRefusal(s.cardClass)
  if (card !== null) return card
  if (f.plan.legs.length === 0) return null
  if (f.swapAlgo > 0n && s.network !== 'mainnet') return 'needs-algo'
  const verdict = checkUsdcOut({
    mainUsdc: s.main.usdc,
    usdcToCard: f.plan.usdcFromMain,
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
 * round it landed in, so nothing was sent to the card. The cause is the last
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
   * Record the snapshot's card on this device and seal the note its group
   * carries. Resolves only once the record is durable.
   */
  record(snapshot: FundSnapshot): Promise<{ note: Uint8Array }>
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
   * group cannot be sent for a card this device has not recorded.
   */
  send(plan: CardFundingPlan, snapshot: FundSnapshot, note: Uint8Array): Promise<void>
  /** Wait this long. Only between the reads after a swap. */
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
 * Why a read held to one card (./fund-chain's `pin`) refused what it found.
 * A Settings top-up is for the row's card on the row's network, and no other:
 * the popup's walk would move on to whatever generation is live now.
 */
export type PinRefusal =
  /** The algod setting serves another network than the row's. */
  | 'network'
  /** A later generation is live: the row's has been switched off. */
  | 'switched-off'
  /** The live card is not the row's, and no switch-off explains it. */
  | 'other-card'
  /** The row's card is rekeyed to the user's own account. */
  | 'held'
  /** The row's card is rekeyed to a key that is neither the app's nor the user's. */
  | 'foreign'
  /** The app closed the row's card. */
  | 'closed'

export class PinnedCardError extends Error {
  readonly reason: PinRefusal
  constructor(reason: PinRefusal) {
    super(`not the pinned card: ${reason}`)
    this.name = 'PinnedCardError'
    this.reason = reason
  }
}

/** A failed read that reading again cannot change. */
function readIsFinal(err: unknown): boolean {
  return (
    err instanceof AccountChangedError ||
    err instanceof GenerationWalkError ||
    err instanceof PinnedCardError
  )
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
  const dearest = deriveFunding(snapshot, (snapshot.card.usdc ?? 0n) + 1n)
  const swaps =
    cardFundable(snapshot.cardClass) && dearest.swapAlgo > 0n && snapshot.network === 'mainnet'
  return { snapshot, usdcPerAlgo: swaps ? await deps.quoteSwap(ONE_ALGO) : null }
}

export type FundOutcome =
  /** `plan` is the group that was sent, for the page to say what went. */
  | { kind: 'funded'; snapshot: FundSnapshot; plan: CardFundingPlan }
  /** The card already had everything; nothing was signed. */
  | { kind: 'nothing-to-send'; snapshot: FundSnapshot }
  | { kind: 'refused'; reason: FundRefusal }

const refused = (reason: FundRefusal): FundOutcome => ({ kind: 'refused', reason })

/**
 * Brings the card to `targetUsdc`. Nothing is signed until every check has
 * passed on a fresh read; a throw from a dep passes through.
 *
 * A card already on chain is recorded straight after the first read, before
 * any refusal: it may hold money from an earlier approval, perhaps on another
 * device, and a reconnect or a refused approval is this device's chance to
 * learn of it. An empty card is recorded only once it is about to be signed
 * for, so an approval refused at its checks writes nothing. Once per call:
 * after a swap, the unchanged card address pins the same card, origin and
 * generation the record was made for.
 *
 * So a device that cannot write its list cannot approve at all, a reconnect
 * that sends nothing included, and such a failure is reported ahead of a
 * card's own refusal: handing out a key for a card this device cannot list is
 * what the record exists to prevent.
 */
export function runFunding(
  targetUsdc: bigint,
  ceiling: FundCeiling,
  deps: FundDeps,
): Promise<FundOutcome> {
  return fund(() => targetUsdc, ceiling, deps)
}

/**
 * Adds `addUsdc` to the card: runFunding, with the target taken from each
 * read it plans from, the one after a swap included. The app holds the card's
 * key and can spend from it between the dialog's read and the send; a fixed
 * target would then send more than the user typed, or be refused for it.
 */
export function runFundingAdding(
  addUsdc: bigint,
  ceiling: FundCeiling,
  deps: FundDeps,
): Promise<FundOutcome> {
  return fund((s) => (s.card.usdc ?? 0n) + addUsdc, ceiling, deps)
}

async function fund(
  targetOf: (s: FundSnapshot) => bigint,
  ceiling: FundCeiling,
  deps: FundDeps,
): Promise<FundOutcome> {
  deps.onStage?.('checking')
  let s = await deps.readSnapshot()
  let f = deriveFunding(s, targetOf(s))

  let note: Uint8Array | null = null
  const recorded = async (snapshot: FundSnapshot): Promise<Uint8Array> => {
    if (note === null) note = (await deps.record(snapshot)).note
    return note
  }
  if (s.cardClass !== 'empty') await recorded(s)

  const card = cardRefusal(s.cardClass)
  if (card !== null) return refused(card)
  if (f.plan.legs.length === 0) return { kind: 'nothing-to-send', snapshot: s }
  if (!planWithinCeiling(f.plan, ceiling)) return refused('costs-more')

  if (f.swapAlgo > 0n) {
    // Off mainnet the router's quote and swap are stand-ins that move nothing.
    if (s.network !== 'mainnet') return refused('needs-algo')
    const usdcIn = await deps.quoteSwap(paddedSwapAlgo(f.swapAlgo))
    if (!swapWithinCeiling(usdcIn, ceiling.swapUsdc)) return refused('costs-more')
    const verdict = checkUsdcOut({
      mainUsdc: s.main.usdc,
      usdcToCard: f.plan.usdcFromMain,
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
      const verdict = await deps.watchSwap(signed, s.network)
      if (verdict.kind === 'expired') throw new SwapFailedError(err)
      // Undecided: it may still land, so nothing here may say it did not.
      if (verdict.kind === 'unknown') throw err
      confirmedRound = verdict.round
    }

    // The swap moved the account's balances, and time has passed: plan again
    // from what is there now.
    deps.onStage?.('checking')
    const before = s
    s = await readAfterSwap(deps, confirmedRound)
    if (s.main.address !== before.main.address || s.card.address !== before.card.address) {
      return refused('account-changed')
    }
    const cardNow = cardRefusal(s.cardClass)
    if (cardNow !== null) return refused(cardNow)
    f = deriveFunding(s, targetOf(s))
    if (f.plan.legs.length === 0) return { kind: 'nothing-to-send', snapshot: s }
    if (!planWithinCeiling(f.plan, ceiling)) return refused('costs-more')
    // One swap per approval. If it bought too little for the group to land at
    // all, stop here: the ALGO it did buy stays in the account.
    if (s.main.balance - f.plan.algoFromMain < s.main.minBalance) return refused('needs-algo')
  }

  const verdict = checkUsdcOut({
    mainUsdc: s.main.usdc,
    usdcToCard: f.plan.usdcFromMain,
    swapUsdc: 0n,
    algoUsdPrice: s.algoUsdPrice,
  })
  if (verdict !== 'ok') return refused(verdict)

  // After a swap this is the note sealed before it, not a second record: the
  // address check above holds `s` to the card that note was sealed for.
  const sealed = await recorded(s)
  deps.onStage?.('funding')
  await deps.send(f.plan, s, sealed)
  return { kind: 'funded', snapshot: s, plan: f.plan }
}
