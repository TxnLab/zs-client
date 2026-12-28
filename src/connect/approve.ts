/**
 * The approve / deny step of the `/connect` popup, kept out of the route so
 * its order is testable: a fresh UV assertion scoped to the session's own
 * passkey (or a sign-in this window just ran) comes before anything is signed
 * or any key is asked for; the grant is funded before its token is handed
 * over; and the one reply goes to the requested origin through `postToOpener`,
 * once.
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
import { NoGrantsError, newGrantToken } from '@txnlab/zerosignal'

import { type Network, resolveAlgodConfig, zsNetwork } from '../algorand/algod'
import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import type { Rail } from '../rail/rail'
import { ConnectStoreError } from './app-store'
import { ConnectWrongNetworkError } from './chain'
import {
  AccountChangedError,
  AfterSwapReadError,
  heldUsdc,
  QuoteFailedError,
  runFunding,
  SwapFailedError,
  type FundCeiling,
  type FundDeps,
  type FundRefusal,
  type FundStage,
} from './fund'
import type { GrantFundingPlan } from './grant-plan'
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

/** What this page's approvals set aside for the app: USDC, and the ALGO deposit. */
export interface SetAside {
  usdc: bigint
  algo: bigint
}

export type ApprovalState =
  | { kind: 'idle' }
  /** `step` of `of`: the progress shown, held here so a remount keeps it. */
  | { kind: 'working'; stage: ApprovalStage; step: number; of: number }
  /** `usdc` is what the app can spend once approved: the target, or more. */
  | { kind: 'done'; status: 'approved'; grantId: string; usdc: bigint }
  | {
      kind: 'done'
      status: 'denied'
      /** Whether the reply could be posted to the app's window. */
      told: boolean
      /**
       * What approvals on this page set aside before the user cancelled: a
       * group can land and its token's handover then fail. 'unknown' when a
       * group was sent and its fate is not known: it may still land.
       */
      sent: SetAside | 'unknown' | null
      /**
       * Something may have left the account that set nothing aside: USDC a swap
       * turned into the user's own ALGO, or the fee of a refund or of a group
       * that only changed the grant's operators.
       */
      spent: boolean
    }
  | { kind: 'error'; message: string }

/** Long enough to read the page and click; short enough to mean "just now". */
export const VERIFIED_HERE_MS = 2 * 60_000

let state: ApprovalState = { kind: 'idle' }
let verifiedHere: { address: string; at: number } | null = null
let sentThisPage: SetAside | null = null
let sendUndecidedThisPage = false
let spentThisPage = false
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
  spentThisPage = false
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
  /** The rail this passkey pays on. Connect's grants are Algorand's. */
  rail: Rail
  /** The USDC (base units) the app should be able to spend once approved. */
  targetUsdc: bigint
  /** The operators the grant may pay: the user's pick, never empty. */
  operators: readonly bigint[]
  /** What the user was shown this approval would cost. */
  ceiling: FundCeiling
  assertUserVerification: (allowCredentialId: string) => Promise<void>
  /** Holds off the other tabs' autoswap for the account (./op-lock). */
  withLock: <T>(fn: () => Promise<T>) => Promise<T>
  /**
   * The reads, the swap and the send (./fund-chain). Its snapshot carries the
   * site's grant, read from chain; a read that fails rejects, since a grant
   * taken for missing would be made twice.
   */
  fund: Omit<FundDeps, 'onStage'>
  connectGrantSeed: (
    origin: string,
    grantId: string,
  ) => Promise<{ seed: Uint8Array; publicKey: Uint8Array }>
}

/** Exported for the Settings top-up's test, which holds its copies equal. */
export const REFUSAL_COPY: Record<FundRefusal, string> = {
  'needs-algo': 'Your account needs more ALGO to set this app up. Add some, then try again.',
  'no-usdc': 'Add funds to your ZeroSignal account before connecting an app.',
  'over-max': 'That is more than your account can give this app. Lower the amount.',
  'costs-more': 'The cost has changed since this page loaded. Check it and approve again.',
  'account-changed': 'Your ZeroSignal account changed while connecting. Try again.',
}

/** Shared with the approval card, which can meet the same failure first. */
export const QUOTE_FAILED_COPY = 'Could not get a price for converting USDC to ALGO. Try again.'

/** Shared with the approval card, whose first read finds it. */
export const NO_GRANTS_COPY = 'Apps can’t connect on this network yet.'

type Handoff =
  | { kind: 'posted'; grantId: string; usdc: bigint }
  | { kind: 'refused'; reason: FundRefusal }
  | { kind: 'opener-closed'; funded: boolean }

/** Exported for the Settings top-up's test, which holds its copies equal. */
export function failureCopy(err: unknown, stage: ApprovalStage): string {
  if (err instanceof ConnectLockError) {
    return err.reason === 'busy'
      ? 'ZeroSignal is busy with your account in another tab. Try again in a moment.'
      : 'This browser can’t connect apps: it is missing a feature ZeroSignal needs to do it safely.'
  }
  if (err instanceof NoGrantsError) return NO_GRANTS_COPY
  if (err instanceof AccountChangedError) return REFUSAL_COPY['account-changed']
  // Safe to promise at any stage: runFunding records before it sends the group.
  // Not "nothing was sent": a create that lost its number records again, and a
  // conversion may have run before it.
  if (err instanceof ConnectStoreError) {
    return 'Could not save this app on this device, so nothing was set aside for it. Try again.'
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
    return 'Your USDC was converted to ALGO, but ZeroSignal could not read your account afterwards, so nothing was set aside for the app. Check the amounts and try again.'
  }
  // Asked for before any swap is signed or any group sent.
  if (err instanceof QuoteFailedError) return QUOTE_FAILED_COPY
  // Thrown only by the grant group's send, and each means the group cannot
  // land: never signed, refused outright, or every round it was valid for
  // read without it. Not "nothing left your account": a conversion may
  // already have run in this approval.
  if (
    err instanceof GroupNotSentError ||
    err instanceof GroupRejectedError ||
    err instanceof GroupExpiredError
  ) {
    return 'The payment did not go through, so nothing was set aside for the app. Check the amounts and try again.'
  }
  // None of these promises that a retry sends nothing: the page reads the
  // chain again, and what it then shows is what a retry may send.
  switch (stage) {
    case 'swapping':
    case 'confirming':
      // "Confirm", not "convert": a swap the watch could not decide can land
      // after this is shown, and the page's next read is what says whether it
      // did.
      return 'Could not confirm the conversion of USDC to ALGO. Nothing was set aside for the app. Wait a minute, then check the amounts and try again.'
    case 'funding':
      // Undecided, or unknown: the group may still land. A minute: the lease
      // keeps a second group out until the first has expired, and by then the
      // chain says whether the first one landed.
      return 'Could not confirm the payment. Wait a minute, then check the amounts and try again.'
    case 'handing-over':
      return 'The money is set aside, but the app’s key could not be created. Check the amounts and approve again.'
    default:
      return 'Could not read what this app already has. Try again.'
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
  // Before any money moves: a funded grant whose token has nowhere to go helps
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
      const funded = await runFunding(args.targetUsdc, args.operators, args.ceiling, {
        ...args.fund,
        onStage: enter,
      })
      if (funded.kind === 'refused') return funded
      // Kept before anything else can fail: from here the money is in the
      // grant whether or not its token reaches the app.
      if (funded.kind === 'funded') noteSent(funded.plan)
      // Refunding one costs the account a fee and sets nothing aside.
      if (funded.snapshot.stuck.length > 0) spentThisPage = true
      const { id, agent } = funded.snapshot.grant

      enter('handing-over')
      const { seed } = await args.connectGrantSeed(args.request.origin, id)
      let made: ReturnType<typeof newGrantToken>
      try {
        made = newGrantToken(zsNetwork(resolveAlgodConfig(), resolveEscrowAppId()), id, seed)
      } finally {
        seed.fill(0)
      }
      // The worker derives from whichever account is loaded when it is asked,
      // and another tab can sign in as a different one meanwhile. That
      // account's key is on no grant of this one's.
      if (made.agent !== agent) return { kind: 'refused', reason: 'account-changed' }
      if (!postToOpener(args.request, approvedReply(args.request, made.token))) {
        return { kind: 'opener-closed', funded: funded.kind === 'funded' }
      }
      // The group only ever raises the balance to the target, and a grant the
      // user topped up can already hold more.
      const held = heldUsdc(funded.snapshot)
      const usdc = held > args.targetUsdc ? held : args.targetUsdc
      return { kind: 'posted', grantId: id, usdc }
    })
  } catch (err) {
    // Only a swap error that proves it never landed rules a conversion out.
    if (swapStarted && !(err instanceof SwapFailedError)) spentThisPage = true
    // The group was handed to the network and these are the only errors that
    // prove it can never land; anything else, and it may yet. The record that
    // failed is a retry's, made once its first group had been refused.
    if (
      stage === 'funding' &&
      !(
        err instanceof ConnectStoreError ||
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
  if (swapStarted) spentThisPage = true

  switch (handoff.kind) {
    case 'posted':
      setState({
        kind: 'done',
        status: 'approved',
        grantId: handoff.grantId,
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
          ? 'The app’s window closed before it got its key. The money is set aside: connect from the app again to hand the key over.'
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
    spent: spentThisPage,
  })
}

// Not the fee, which goes to the network and does not come back.
function noteSent(plan: GrantFundingPlan): void {
  if (plan.usdcFromMain === 0n && plan.deposit === 0n) {
    spentThisPage = true
    return
  }
  const before = sentThisPage ?? { usdc: 0n, algo: 0n }
  sentThisPage = { usdc: before.usdc + plan.usdcFromMain, algo: before.algo + plan.deposit }
}
