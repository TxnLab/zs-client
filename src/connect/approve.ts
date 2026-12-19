/**
 * The approve / deny step of the `/connect` popup, kept out of the route so
 * its order is testable: a fresh UV assertion scoped to the session's own
 * passkey (or a sign-in this window just ran) comes before anything is signed
 * or any key is asked for; the card is funded before its key is handed over;
 * and the one reply goes to the requested origin through `postToOpener`, once.
 *
 * Its state is module-level, not component state: the route can remount
 * under it (the HydrationGate unmounts the outlet while the codec derives),
 * and a remounted page must neither offer Approve again for a request
 * already in flight or answered, nor post a second reply.
 *
 * One passkey prompt per connect: a user who had to sign in or unlock in this
 * popup has just verified with the session's own passkey, so Approve does not
 * ask again. Only a ceremony this window ran counts, recorded by the page that
 * ran it; an unlock in another tab reaches this popup through the shared
 * worker too, and proves nobody is at this window. The record is bound to the
 * account it unlocked, expires, and is spent by the first Approve.
 */
import algosdk from 'algosdk'

import type { Network } from '../algorand/algod'
import type { Rail } from '../rail/rail'
import { ConnectStoreError } from './app-store'
import { ConnectWrongNetworkError } from './chain'
import {
  AccountChangedError,
  AfterSwapReadError,
  QuoteFailedError,
  runFunding,
  SwapFailedError,
  type FundCeiling,
  type FundDeps,
  type FundRefusal,
  type FundStage,
} from './fund'
import type { CardFundingPlan } from './fund-plan'
import { GenerationWalkError } from './generation'
import { progressStep } from './progress'
import {
  approvedReply,
  deniedReply,
  openerPresent,
  postToOpener,
  type ConnectRequest,
} from './handoff'
import { ConnectLockError } from './op-lock'
import { connectOriginAllowed, connectOriginPolicy } from './origin-policy'
import { GroupExpiredError, GroupNotSentError, GroupRejectedError } from './send-group'

export type ApprovalStage = 'verifying' | FundStage | 'handing-over'

/** What this page's approvals put in the card: USDC, and ALGO paid to it. */
export interface SentToCard {
  usdc: bigint
  algo: bigint
}

export type ApprovalState =
  | { kind: 'idle' }
  /** `step` of `of`: the progress shown, held here so a remount keeps it. */
  | { kind: 'working'; stage: ApprovalStage; step: number; of: number }
  /** `usdc` is what the card holds once approved: the target, or more. */
  | { kind: 'done'; status: 'approved'; address: string; usdc: bigint }
  | {
      kind: 'done'
      status: 'denied'
      /** Whether the reply could be posted to the app's window. */
      told: boolean
      /**
       * What approvals on this page put in the card before the user
       * cancelled: a group can land and its key's handover then fail.
       * 'unknown' when a group was sent and its fate is not known: it may
       * still land.
       */
      sent: SentToCard | 'unknown' | null
      /** A swap on this page may have turned some of the user's USDC into ALGO. */
      converted: boolean
    }
  | { kind: 'error'; message: string }

/** Long enough to read the card and click; short enough to mean "just now". */
export const VERIFIED_HERE_MS = 2 * 60_000

let state: ApprovalState = { kind: 'idle' }
let verifiedHere: { address: string; at: number } | null = null
let sentThisPage: SentToCard | null = null
let sendUndecidedThisPage = false
let convertedThisPage = false
const listeners = new Set<() => void>()

function setState(next: ApprovalState) {
  state = next
  for (const l of listeners) l()
}

export function getApprovalState(): ApprovalState {
  return state
}

export function subscribeApproval(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function resetApprovalForTests(): void {
  state = { kind: 'idle' }
  verifiedHere = null
  sentThisPage = null
  sendUndecidedThisPage = false
  convertedThisPage = false
}

/**
 * This window just signed in or unlocked as `address` with a passkey. Ignored
 * once Approve has been pressed: a sign-in resolves only after its funding
 * leg, which can land after an Approve whose prompt the user cancelled, and
 * the retry must then prompt again.
 */
export function markVerifiedHere(address: string): void {
  if (state.kind !== 'idle') return
  verifiedHere = { address, at: Date.now() }
}

function takeVerifiedHere(address: string): boolean {
  const v = verifiedHere
  verifiedHere = null
  if (v === null || v.address !== address) return false
  const age = Date.now() - v.at
  // A clock stepped backwards would make any record look fresh.
  return age >= 0 && age <= VERIFIED_HERE_MS
}

function settled(): boolean {
  return state.kind === 'working' || state.kind === 'done'
}

export interface ApproveArgs {
  request: ConnectRequest
  /** The unlocked session's passkey (hex); the UV assertion is scoped to it. */
  credentialId: string | null
  /** The unlocked session's account, matched against a sign-in in this window. */
  accountAddress: string
  network: Network
  /** The rail this passkey pays on. A card is an Algorand account. */
  rail: Rail
  /** The USDC (base units) the card should hold once approved. */
  targetUsdc: bigint
  /** What the user was shown this approval would cost. */
  ceiling: FundCeiling
  assertUserVerification: (allowCredentialId: string) => Promise<void>
  /** Holds off the other tabs' autoswap for the account (./op-lock). */
  withLock: <T>(fn: () => Promise<T>) => Promise<T>
  /**
   * The reads, the swap and the send (./fund-chain). Its snapshot carries the
   * origin's live generation and card, read from chain; a read that fails
   * rejects, since a guessed generation could be a revoked one.
   */
  fund: Omit<FundDeps, 'onStage'>
  connectSeed: (
    origin: string,
    generation: number,
  ) => Promise<{ seed: Uint8Array; publicKey: Uint8Array }>
}

/** Exported for the Settings top-up's test, which holds its copies equal. */
export const REFUSAL_COPY: Record<FundRefusal, string> = {
  'card-killed':
    'This app’s key has been switched off, so it can’t be given anything. Finish switching it off in Settings → App accounts.',
  'card-foreign':
    'This app’s account is under a key ZeroSignal did not issue, so it can’t be given anything.',
  'needs-algo': 'Your account needs more ALGO to set this app up. Add some, then try again.',
  'no-usdc': 'Add funds to your ZeroSignal account before connecting an app.',
  'over-max': 'That is more than your account can give this app. Lower the amount.',
  'costs-more': 'The cost has changed since this page loaded. Check it and approve again.',
  'account-changed': 'Your ZeroSignal account changed while connecting. Try again.',
}

/** Shared with the approval card, which can meet the same failure first. */
export const QUOTE_FAILED_COPY = 'Could not get a price for converting USDC to ALGO. Try again.'

type Handoff =
  | { kind: 'posted'; address: string; usdc: bigint }
  | { kind: 'refused'; reason: FundRefusal }
  | { kind: 'opener-closed'; funded: boolean }

/** Exported for the Settings top-up's test, which holds its copies equal. */
export function failureCopy(err: unknown, stage: ApprovalStage): string {
  if (err instanceof ConnectLockError) {
    return err.reason === 'busy'
      ? 'ZeroSignal is busy with your account in another tab. Try again in a moment.'
      : 'This browser can’t connect apps: it is missing a feature ZeroSignal needs to do it safely.'
  }
  if (err instanceof GenerationWalkError) {
    return 'This app has been revoked too many times to connect again.'
  }
  if (err instanceof AccountChangedError) return REFUSAL_COPY['account-changed']
  // Safe to promise at any stage: runFunding records before it signs anything.
  if (err instanceof ConnectStoreError) {
    return 'Could not save this app on this device, so nothing was sent. Try again.'
  }
  if (err instanceof ConnectWrongNetworkError) {
    return 'Your Algorand node setting points at another network. Change it in Settings, then try again.'
  }
  // Only thrown when the swap's window has passed without it, or it was never
  // signed: it cannot land later, so this may say nothing left.
  if (err instanceof SwapFailedError) {
    return 'The conversion of USDC to ALGO did not go through, so nothing left your account. Try again.'
  }
  if (err instanceof AfterSwapReadError) {
    return 'Your USDC was converted to ALGO, but ZeroSignal could not read your account afterwards, so nothing was sent to the app. Check the amounts and try again.'
  }
  // Asked for before any swap is signed or any group sent.
  if (err instanceof QuoteFailedError) return QUOTE_FAILED_COPY
  // Thrown only by the fund group's send, and each means the group cannot
  // land: never signed, refused outright, or every round it was valid for
  // read without it. Not "nothing left your account": a conversion may
  // already have run in this approval.
  if (
    err instanceof GroupNotSentError ||
    err instanceof GroupRejectedError ||
    err instanceof GroupExpiredError
  ) {
    return 'The payment to the app did not go through, so nothing was sent to the app. Check the amounts and try again.'
  }
  // None of these promises that a retry sends nothing: the page reads the
  // chain again, and what it then shows is what a retry may send.
  switch (stage) {
    case 'swapping':
    case 'confirming':
      // "Confirm", not "convert": a swap the watch could not decide can land
      // after this is shown, and the page's next read is what says whether it
      // did.
      return 'Could not confirm the conversion of USDC to ALGO. Nothing was sent to the app. Wait a minute, then check the amounts and try again.'
    case 'funding':
      // Undecided, or unknown: the group may still land. A minute: the lease
      // keeps a second group out until the first has expired, and by then the
      // chain says whether the first one landed.
      return 'Could not confirm the payment to the app. Wait a minute, then check the amounts and try again.'
    case 'handing-over':
      return 'The app’s account is funded, but its key could not be created. Check the amounts and approve again.'
    default:
      return 'Could not check this app’s key. Try again.'
  }
}

export async function approve(args: ApproveArgs): Promise<void> {
  if (settled()) return
  // The page refuses a disallowed origin before it offers Approve; this is
  // the same check where the key is handed out, so no path to this function
  // can skip it.
  if (!connectOriginAllowed(args.request.origin, connectOriginPolicy(), args.network)) {
    setState({ kind: 'error', message: 'This app is not one that can connect to ZeroSignal yet.' })
    return
  }
  if (!args.credentialId) {
    setState({ kind: 'error', message: 'Sign in to ZeroSignal again, then retry.' })
    return
  }
  if (args.rail !== 'algorand') {
    setState({
      kind: 'error',
      message:
        'This passkey pays on Solana. Apps can only connect to an account that pays on Algorand.',
    })
    return
  }
  // Before any money moves: a funded card whose key has nowhere to go helps
  // nobody.
  if (!openerPresent()) {
    setState({ kind: 'error', message: 'The app’s window has closed. Go back and try again.' })
    return
  }
  // The bar counts a swap's step only when the user was shown one.
  const swaps = args.ceiling.swapUsdc > 0n
  let reached = 0
  const show = (stage: ApprovalStage) => {
    const { step, of } = progressStep(stage, swaps, reached)
    reached = step
    setState({ kind: 'working', stage, step, of })
  }
  show('verifying')
  if (!takeVerifiedHere(args.accountAddress)) {
    try {
      await args.assertUserVerification(args.credentialId)
    } catch {
      setState({ kind: 'error', message: 'Verification is needed to connect an app.' })
      return
    }
  }

  // Cast, not inferred: both are assigned in a callback, which narrowing
  // cannot see.
  let stage = 'checking' as ApprovalStage
  let swapStarted = false as boolean
  const enter = (next: ApprovalStage) => {
    stage = next
    if (next === 'swapping') swapStarted = true
    show(next)
  }
  let handoff: Handoff
  try {
    handoff = await args.withLock(async (): Promise<Handoff> => {
      const funded = await runFunding(args.targetUsdc, args.ceiling, {
        ...args.fund,
        onStage: enter,
      })
      if (funded.kind === 'refused') return funded
      // Kept before anything else can fail: from here the money is in the
      // card whether or not its key reaches the app.
      if (funded.kind === 'funded') noteSent(funded.plan)
      const { generation, card } = funded.snapshot

      enter('handing-over')
      const { seed, publicKey } = await args.connectSeed(args.request.origin, generation)
      const address = algosdk.encodeAddress(publicKey)
      // The worker derives from whichever account is loaded when it is asked,
      // and another tab can sign in as a different one meanwhile. This
      // generation was read as live, and this card funded, for the first
      // account only.
      if (address !== card.address) {
        seed.fill(0)
        return { kind: 'refused', reason: 'account-changed' }
      }
      const reply = approvedReply({
        request: args.request,
        network: args.network,
        generation,
        address,
        seed,
      })
      if (!postToOpener(args.request, reply)) {
        return { kind: 'opener-closed', funded: funded.kind === 'funded' }
      }
      // The group only ever raises the card to the target, and a card the app
      // has added to can already hold more: a group that only refills its
      // deposit leaves that USDC where it is.
      const held = funded.snapshot.card.usdc ?? 0n
      const usdc = held > args.targetUsdc ? held : args.targetUsdc
      return { kind: 'posted', address, usdc }
    })
  } catch (err) {
    // Only a swap error that proves it never landed rules a conversion out.
    if (swapStarted && !(err instanceof SwapFailedError)) convertedThisPage = true
    // The group was handed to the network and these are the only errors that
    // prove it can never land; anything else, and it may yet.
    if (
      stage === 'funding' &&
      !(
        err instanceof GroupNotSentError ||
        err instanceof GroupRejectedError ||
        err instanceof GroupExpiredError
      )
    ) {
      sendUndecidedThisPage = true
    }
    setState({ kind: 'error', message: failureCopy(err, stage) })
    return
  }
  // Past the swap without a throw: it landed, whatever was decided after it.
  if (swapStarted) convertedThisPage = true

  switch (handoff.kind) {
    case 'posted':
      setState({
        kind: 'done',
        status: 'approved',
        address: handoff.address,
        usdc: handoff.usdc,
      })
      return
    case 'refused':
      setState({ kind: 'error', message: REFUSAL_COPY[handoff.reason] })
      return
    case 'opener-closed':
      setState({
        kind: 'error',
        message: handoff.funded
          ? 'The app’s window closed before it got its key. Its account is funded: connect from the app again to hand the key over.'
          : 'The app’s window has closed. Go back and try again.',
      })
      return
  }
}

export function deny(request: ConnectRequest): void {
  if (settled()) return
  const told = postToOpener(request, deniedReply(request))
  setState({
    kind: 'done',
    status: 'denied',
    told,
    // What is known to have landed outranks what only may have.
    sent: sentThisPage ?? (sendUndecidedThisPage ? 'unknown' : null),
    converted: convertedThisPage,
  })
}

// Only the legs that pay the card count: the group's fee goes to the network,
// not to the app.
function noteSent(plan: CardFundingPlan): void {
  let algo = 0n
  for (const leg of plan.legs) if (leg.kind === 'pay-card') algo += leg.amount
  const before = sentThisPage ?? { usdc: 0n, algo: 0n }
  sentThisPage = { usdc: before.usdc + plan.usdcFromMain, algo: before.algo + algo }
}
