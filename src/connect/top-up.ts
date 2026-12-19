/**
 * Settings → App accounts' Top up: adding USDC to a connected app's card
 * without the `/connect` popup, through the popup's funding engine (./fund).
 *
 * The order, with every dep injected and no state of its own; the run's
 * progress lives in ./top-up-store. What it leaves out of the popup's
 * approval (./approve) is deliberate: no passkey prompt and no key handed
 * out. A top-up sends a shown, capped amount to a card the user already
 * chose to fund. So this file reaches neither ./approve nor ./handoff, and
 * nothing here can ask the worker for a card's key.
 *
 * Its deps are pinned to the row's card (./fund-chain's `pin`): the popup's
 * read moves on to whatever generation is live, and a top-up must never fund
 * the next one, or the row's twin on another network.
 */
import type { Network } from '../algorand/algod'
import type { Rail } from '../rail/rail'
import {
  PinnedCardError,
  runFundingAdding,
  SwapFailedError,
  type FundCeiling,
  type FundDeps,
  type FundOutcome,
  type FundRefusal,
  type FundStage,
  type PinRefusal,
} from './fund'
import { connectOriginAllowed, type ConnectOriginPolicy } from './origin-policy'

export type TopUpRefusal =
  | FundRefusal
  | PinRefusal
  /** The origin is off the build's list: it keeps what it has, and gets no more. */
  | 'origin-not-allowed'
  /** The passkey pays on Solana, and a card is an Algorand account. */
  | 'not-algorand'
  /** No session credential, whose list the card is recorded under. */
  | 'no-credential'

export type TopUpOutcome =
  /** `usdc` is what the group sent to the card: the amount added. */
  | { kind: 'added'; usdc: bigint; converted: boolean }
  | { kind: 'refused'; reason: TopUpRefusal; converted: boolean }

export interface RunTopUpArgs {
  /** The row's origin, canonical as the device's list keeps it. */
  origin: string
  /** The row's network, which the origin list is judged for. */
  network: Network
  rail: Rail
  credentialId: string | null
  /** USDC (base units) to add to what the card holds when the group is built. */
  addUsdc: bigint
  /** What the dialog showed this would cost. */
  ceiling: FundCeiling
  policy: ConnectOriginPolicy
  /** Holds off the other tabs' autoswap and Connect runs for the account (./op-lock). */
  withLock: <T>(fn: () => Promise<T>) => Promise<T>
  /** Pinned to the row's card (./top-up-store's topUpFundDeps). */
  fund: Omit<FundDeps, 'onStage'>
  onStage?(stage: FundStage): void
}

/**
 * Whether a run that threw may have turned some of the user's USDC into ALGO.
 * Only a swap error that proves it never landed rules that out.
 */
export function convertedBeforeThrow(swapStarted: boolean, err: unknown): boolean {
  return swapStarted && !(err instanceof SwapFailedError)
}

/**
 * Adds `addUsdc` to the row's card. Refusals come back as an outcome; any
 * other throw passes through, after `onStage` has said how far it got.
 */
export async function runTopUp(args: RunTopUpArgs): Promise<TopUpOutcome> {
  if (args.addUsdc <= 0n) throw new RangeError('a top-up adds a positive amount')
  // Every check before the lock and before any read: a refused top-up must
  // not even hold off another tab's autoswap.
  if (!connectOriginAllowed(args.origin, args.policy, args.network)) {
    return { kind: 'refused', reason: 'origin-not-allowed', converted: false }
  }
  if (args.rail !== 'algorand') {
    return { kind: 'refused', reason: 'not-algorand', converted: false }
  }
  if (!args.credentialId) return { kind: 'refused', reason: 'no-credential', converted: false }

  // Cast, not inferred: assigned in a callback, which narrowing cannot see.
  let swapStarted = false as boolean
  const enter = (stage: FundStage) => {
    if (stage === 'swapping') swapStarted = true
    args.onStage?.(stage)
  }
  let funded: FundOutcome
  try {
    funded = await args.withLock(() =>
      runFundingAdding(args.addUsdc, args.ceiling, { ...args.fund, onStage: enter }),
    )
  } catch (err) {
    // Thrown by a read before anything was sent, and after a swap only by the
    // read once that swap had landed: final, as a refusal is.
    if (err instanceof PinnedCardError) {
      return { kind: 'refused', reason: err.reason, converted: swapStarted }
    }
    throw err
  }
  // Past the swap without a throw: it landed, whatever was decided after it.
  const converted = swapStarted
  switch (funded.kind) {
    case 'funded':
      return { kind: 'added', usdc: funded.plan.usdcFromMain, converted }
    // A positive amount always plans a USDC leg; kept for the type.
    case 'nothing-to-send':
      return { kind: 'added', usdc: 0n, converted }
    case 'refused':
      return { kind: 'refused', reason: funded.reason, converted }
  }
}
