/**
 * Shared state for the first-run "Fund your account" onboarding flow.
 *
 * One provider owns the whole flow. The centered <OnboardingModal> is the
 * expanded state; collapsing it leaves only the composer's balance gate and its
 * "Add funds" peeking card (the single re-entry point back into the flow). The
 * provider lives under <SidebarProvider> in ChatViewLayout so the modal and the
 * composer gate share one source of truth.
 *
 * Visibility and completion:
 * - Nothing surfaces until the first balance read resolves, so the flow never
 *   flashes for an account that turns out to be funded.
 * - Funded before it was ever shown (e.g. a registration-leg funder already
 *   seeded USDC) → complete silently, never gate.
 * - Funded while visible → flip to the success state; completion is persisted
 *   immediately so navigating away doesn't resurrect it.
 *
 * Used outside a provider (tests that mount <Chat> directly) the hook returns
 * an inert value — the flow simply never shows and never gates.
 */
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'

import { useSession } from '../auth/session-provider'
import { getLastSeenAlgoUSDPrice } from '../funding/algo-price'
import { readAccountBalances, type AccountBalances } from '../funding/balances'
import { deriveBalanceSplit, deriveSpendableMicroUsdc } from '../funding/spendable'
import { AUTOSWAP_HIGH_TRIGGER_MICROALGOS } from '../funding/convert'
import { MIN_VIABLE_SETUP_MICROALGOS, DEPOSIT_LANE_MIN_MICROALGOS } from '../funding/funding-floor'
import {
  getAutoswapState,
  getForwardSwapCompletions,
  getSwapAvailability,
  requestAutoswapTick,
  subscribeAutoswap,
  subscribeForwardSwapCompletions,
  subscribeSwapAvailability,
  type AutoswapState,
  type SwapUnavailable,
} from '../funding/autoswap-bus'
import {
  resolveDepositSource,
  type DepositLane,
  type DepositSource,
} from '../funding/deposit-source'
import { requestComposerFocus } from '../chat/composer-focus-signal'
import { requestBalanceRefresh } from '../state/balance-refresh'
import { consumeOnboardingWelcome } from '../chat/onboarding-welcome-signal'
import { getTrialStatus, getTrialStatusServer, subscribeTrialStatus } from './trial-signal'
import {
  completeOnboarding,
  markOnboardingPending,
  ONBOARDING_STATUS_EVENT,
  readOnboardingStatus,
} from '../chat/onboarding-storage'

// Faster than the sidebar's 30s balance tick — the flow's whole job is to
// notice the user's first deposit promptly. Only runs while the flow is
// pending and unfunded.
const POLL_INTERVAL_MS = 5_000

/** Which lane/view the user has navigated to within "Add funds". The displayed
 * phase overlays this with `converting`/`funded` once funds move (see
 * `displayPhase`). */
export type OnboardingView = 'picker' | 'card' | 'crypto'

/** What the right pane actually renders this frame. */
export type OnboardingPhase =
  | OnboardingView
  | 'converting'
  | 'funded'
  // Sponsored free-trial: 'trial-setup' while the grant provisions the account,
  // 'trial-ready' once it's opted-in and can chat on free models.
  | 'trial-setup'
  | 'trial-ready'

/** How far along the 3-step rail the flow sits. Same shape as the recovery
 * rail's RailState: `done` leading steps complete, `active` is the current. */
export interface OnboardingRailState {
  active: number
  done: number
}

/** A self-deposit-lane account (not USDC-opted-in) holding ALGO below
 * {@link DEPOSIT_LANE_MIN_MICROALGOS}, where provisioning is deferred. The
 * shortfall and displayed amounts are derived at the view layer via
 * `formatDepositShortfall`; see the `shortDeposit` memo for why one ALGO figure
 * covers the whole band. */
export interface ShortDeposit {
  receivedMicroalgos: bigint
}

/** A deposit that provisioned the account and landed as dollars, but not enough
 * of them to clear the emergency reserve — so there is still nothing to spend.
 * The post-provisioning twin of {@link ShortDeposit}, stated in USD because past
 * the swap boundary there is no ALGO figure left to count toward. */
export interface ReserveShortfall {
  receivedMicroUsdc: bigint
  /** `reserve − received`. Display ceil-rounds it to the next cent so following
   *  the instruction actually crosses the reserve. */
  shortfallMicroUsdc: bigint
}

// The account's ALGO alone puts it on the swap path: either it clears the
// deposit lane's floor (setup + sweep will run), or it's already opted in and
// sits above the sweep trigger — the settling window where the opt-in MBR +
// pool deposit have spent the balance back below the floor but the sweep
// hasn't fired yet. Below the floor and not opted in, ensureSessionFunded
// reports 'needs-funding' and the watcher has nothing to do — that band is
// the shortDeposit state, NOT converting.
//
// This must mirror the deferral in ensureSessionFunded exactly: below
// DEPOSIT_LANE_MIN a deposit is going nowhere, and "Converting to dollars"
// over a balance that will never convert would be a lie.
function onSwapPath(b: AccountBalances): boolean {
  return (
    b.algoMicroalgos >= DEPOSIT_LANE_MIN_MICROALGOS ||
    (b.usdcOptedIn && b.algoMicroalgos > AUTOSWAP_HIGH_TRIGGER_MICROALGOS)
  )
}

export interface OnboardingContextValue {
  /** Should any onboarding surface render at all (modal / pill / bar)? */
  active: boolean
  /** Modal open (expanded) vs collapsed to just the composer gate + card. */
  expanded: boolean
  /** The right-pane phase to render. */
  phase: OnboardingPhase
  /** The user-navigable lane view (ignores converting/funded overlay). */
  view: OnboardingView
  /** The flow's advance condition: SPENDABLE > 0, not "dollars landed". */
  funded: boolean
  converting: boolean
  /** The converting screen is showing its STALLED state: the deposit landed,
   * the forward swap keeps failing, and we're still retrying. A sub-state of
   * `converting`, not a replacement for it — the screen transitions in place. */
  convertingStalled: boolean
  /** Deposit landed but below the provisioning floor — setup can't run yet.
   * Null when nothing has landed, while converting, or once funded. */
  shortDeposit: ShortDeposit | null
  /** Provisioned and holding dollars, but all of them are fee reserve — nothing
   * spendable yet. The other shortfall step 2 owns. Null otherwise. */
  reserveShortfall: ReserveShortfall | null
  /** ALGO has landed on the swap path but conversion is off — what `converting`
   * would have been, had the swap been able to run. Null whenever the swap is
   * available (the overwhelmingly common case). */
  swapUnavailable: SwapUnavailable | null
  /** Where the deposit that funded the account came from — drives the success
   * screen's note, so it can't assert a swap that never ran. */
  depositSource: DepositSource
  address: string | null
  balances: AccountBalances | null
  cardLaneEnabled: boolean
  /** Render the card lane at all. False in the static build, where the Coinbase
   * onramp's server function doesn't exist (distinct from `cardLaneEnabled`,
   * which keeps the lane visible but disabled). */
  showCardLane: boolean
  railState: OnboardingRailState
  /** Block the composer: the account isn't funded yet (USDC balance is $0).
   * Balance-driven, NOT tied to skip/minimize — there's no point letting an
   * unfunded account send (the turn can't be paid for), so collapsing the flow
   * must not ungate it; only funds landing does. */
  fundingRequired: boolean
  /** True for the whole first session of a freshly-created account (the welcome
   * latch). Independent of funded state; drives the first-run welcome greeting. */
  firstRun: boolean
  selectLane: (lane: 'card' | 'crypto') => void
  /** Leave the stalled converting screen for the crypto lane's deposit address.
   * Distinct from `selectLane('crypto')`: the converting phase outranks `view`,
   * so navigating alone would leave the user on the same screen. */
  showDepositAddress: () => void
  back: () => void
  minimize: () => void
  restore: () => void
  startChatting: () => void
  /** Dev-only: replay onboarding from scratch for this credential (no reload).
   *  Wired to the in-chat "Reset onboarding" dev control. */
  devResetOnboarding: () => void
}

const INERT: OnboardingContextValue = {
  active: false,
  expanded: false,
  phase: 'picker',
  view: 'picker',
  funded: false,
  converting: false,
  convertingStalled: false,
  shortDeposit: null,
  reserveShortfall: null,
  swapUnavailable: null,
  depositSource: 'usdc',
  address: null,
  balances: null,
  cardLaneEnabled: true,
  showCardLane: true,
  railState: { active: 1, done: 1 },
  fundingRequired: false,
  firstRun: false,
  selectLane: () => {},
  showDepositAddress: () => {},
  back: () => {},
  minimize: () => {},
  restore: () => {},
  startChatting: () => {},
  devResetOnboarding: () => {},
}

const OnboardingContext = createContext<OnboardingContextValue>(INERT)

export function useOnboarding(): OnboardingContextValue {
  return useContext(OnboardingContext)
}

export function OnboardingProvider({
  children,
  cardLaneEnabled = true,
  showCardLane = true,
  inert = false,
}: {
  children: ReactNode
  /** When false the card lane stays visible but disabled ("Coming soon"). */
  cardLaneEnabled?: boolean
  /** When false the card lane isn't rendered at all — the lane is absent from
   * this BUILD, not temporarily off. The caller passes `!isStaticBuild()`
   * (mirroring src/chat/balance-funds-modal.tsx): a build-target fact, unlike
   * the runtime swap latch below. */
  showCardLane?: boolean
  /**
   * No funding flow, for a passkey that pays on Solana: every step of this one
   * (the USDC opt-in, the MBR pool, the swap, the trial) is Algorand's. A prop rather than a second provider, so a rail
   * change doesn't remount the chat beneath it; the balance polls stop with
   * the address.
   */
  inert?: boolean
}) {
  const session = useSession()
  const credentialId = session.credentialId
  const address = inert ? null : session.address

  const [status, setStatus] = useState(() => readOnboardingStatus(credentialId))
  // Re-read on credentialId change AND whenever the flag is written. The
  // "Create new identity" flow writes 'pending' for a credential whose
  // publicKey is set partway through coldStart, which can mount this provider
  // just before the write lands; ONBOARDING_STATUS_EVENT covers same-tab
  // writers and `storage` covers another tab.
  useEffect(() => {
    const reread = () => setStatus(readOnboardingStatus(credentialId))
    reread()
    window.addEventListener(ONBOARDING_STATUS_EVENT, reread)
    window.addEventListener('storage', reread)
    return () => {
      window.removeEventListener(ONBOARDING_STATUS_EVENT, reread)
      window.removeEventListener('storage', reread)
    }
  }, [credentialId])

  // Card-first: the modal stays closed by default — the resting state is the
  // composer's "Add funds" peeking card. Genuine new accounts auto-open it once
  // as a welcome (see the auto-open effect below); everyone else reaches it by
  // clicking the card. No persisted open/closed state to track.
  const [expanded, setExpanded] = useState(false)
  const autoOpenedRef = useRef(false)
  // Consumed once, when credentialId resolves: true only for an account that
  // was JUST created this session (the "Create new identity" flow set the latch
  // before coldStart). Drives the single welcome auto-open below. False for
  // returning users and migrated/$0 accounts — they stay card-first.
  const [welcomeRequested, setWelcomeRequested] = useState(false)
  useEffect(() => {
    if (consumeOnboardingWelcome(credentialId)) setWelcomeRequested(true)
  }, [credentialId])
  // Flips true on the first zero-balance read — i.e. the flow has been shown.
  // Gates the celebrate-vs-silent completion split and the composer gate.
  const [revealed, setRevealed] = useState(false)
  const [balances, setBalances] = useState<AccountBalances | null>(null)
  const [view, setView] = useState<OnboardingView>('picker')
  // Which lane the user entered, kept after they leave it — see `depositSource`.
  const [depositLane, setDepositLane] = useState<DepositLane | null>(null)
  const completedRef = useRef(false)

  const [autoswap, setAutoswap] = useState<AutoswapState>(() => getAutoswapState())
  useEffect(() => subscribeAutoswap(setAutoswap), [])

  // Can the swap run at all right now? Latched off by a router rejection —
  // session-scoped and one-way, so a reload is the retry (see autoswap-bus).
  const availability = useSyncExternalStore(
    subscribeSwapAvailability,
    getSwapAvailability,
    getSwapAvailability,
  )

  // The flow advances on SPENDABLE, not on funds landing. A deposit entirely
  // consumed by the emergency reserve leaves nothing to spend, so celebrating it
  // would advertise a success the chip contradicts one click later — and the
  // incoherence it papered over was sharp: a 0.5 ALGO depositor was told to send
  // more while a 3 ALGO depositor (netting ~$0.07, also unspendable) got a
  // success screen. Step 2 now owns every shortfall.
  const spendableMicroUsdc = deriveSpendableMicroUsdc(
    balances?.usdcBaseUnits ?? 0n,
    getLastSeenAlgoUSDPrice(),
  )
  const funded = spendableMicroUsdc > 0n
  // Dollars ARRIVED, whatever their spendable fraction. Deliberately NOT the
  // advance condition — it is what un-gates the composer, since an account
  // holding USDC is provisioned and can open free tickets. The flow declines to
  // celebrate; it does not decline to function.
  const hasLandedUsdc = balances !== null && balances.usdcBaseUnits > 0n

  // Latches "this account needed the flow", which is what makes the difference
  // between celebrating and completing silently. Keyed on spendable rather than
  // a raw zero: a sub-reserve balance needs the flow just as much as an empty
  // one, and keying on raw stranded it — status stayed 'pending' while
  // `revealed` never flipped, so on reload the account had no surface at all.
  useEffect(() => {
    if (balances !== null && spendableMicroUsdc === 0n) setRevealed(true)
  }, [balances, spendableMicroUsdc])

  // Persist completion + celebrate the moment funds land — for both a fresh
  // 'pending' create and an unmarked account (status null) we observed at $0
  // (a migrated TestNet→MainNet account). Funded before the flow was ever
  // shown (revealed false — e.g. an established/returning account, or one a
  // registration funder pre-seeded) → complete silently, in
  // memory as well as in storage, since there is no celebration to protect;
  // otherwise pop the success screen and leave in-memory `status` at 'pending'
  // so the flow survives to render it (see the `inFlow` note below). Writing
  // 'done' here is also what stops an already-funded unmarked account from ever
  // re-reading or engaging.
  useEffect(() => {
    if (!funded || status === 'done' || completedRef.current) return
    completedRef.current = true
    completeOnboarding(credentialId)
    if (!revealed) setStatus('done')
    else setExpanded(true)
  }, [funded, revealed, status, credentialId])

  // Poll while unfunded and not yet done — covers a fresh 'pending' create and
  // an unmarked account (status null) whose $0 balance we still need to read.
  // Only runs on the visible tab.
  const pollingActive = status !== 'done' && !funded
  useEffect(() => {
    if (!pollingActive || !address) return
    let cancelled = false
    const refresh = async () => {
      try {
        const b = await readAccountBalances(address)
        if (cancelled) return
        setBalances(b)
        // A deposit landed and the watcher has something to do — nudge it now
        // instead of waiting up to 30s for its next tick. Its `inFlight` guard
        // makes a redundant kick a safe no-op.
        //
        // TWO cases, against DIFFERENT floors:
        //   - on the swap path (>= the deposit lane's minimum, or already opted
        //     in with sweepable surplus) → phase 2 can sweep ALGO into USDC.
        //   - could provision on the TRIAL lane's floor (>= MIN_VIABLE, not yet
        //     opted in) → phase 1's self-opt-in poller is what makes the account
        //     usable, and it is the ONLY thing that will.
        //
        // The second arm stays at MIN_VIABLE even though the deposit lane now
        // defers past it: it exists for a trial account whose own provisioning
        // call failed, where this kick is the recovery. For a deposit-lane
        // account below the deferral threshold the kick is a cheap no-op —
        // ensureSessionFunded reports 'needs-funding' and nothing is spent — so
        // the loose arm costs a wasted read, while tightening it would cost the
        // trial its retry.
        const canProvision = !b.usdcOptedIn && b.algoMicroalgos >= MIN_VIABLE_SETUP_MICROALGOS
        if (b.usdcBaseUnits === 0n && (onSwapPath(b) || canProvision)) {
          requestAutoswapTick()
        }
      } catch {
        // Transient read failure — keep the last value; next tick retries.
      }
    }
    void refresh()
    const id = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return
      void refresh()
    }, POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      window.clearInterval(id)
    }
  }, [pollingActive, address])

  // Flip "Converting…" → "You're funded" the instant the sweep confirms, rather
  // than waiting up to 5s for the next poll tick. The watcher drives the
  // autoswap bus; when it leaves the algo-to-usdc swapping state the USDC has
  // confirmed on-chain (convertAlgoToUsdc awaits confirmation before resolving),
  // so an immediate read here reflects the funded balance. Still read-through —
  // we never show funded without an on-chain balance confirming it.
  const prevAutoswapRef = useRef(autoswap)
  useEffect(() => {
    const prev = prevAutoswapRef.current
    prevAutoswapRef.current = autoswap
    const wasSweeping = prev.kind === 'swapping' && prev.direction === 'algo-to-usdc'
    const stillSweeping = autoswap.kind === 'swapping' && autoswap.direction === 'algo-to-usdc'
    if (!wasSweeping || stillSweeping || !address || funded) return
    let cancelled = false
    void (async () => {
      try {
        const b = await readAccountBalances(address)
        if (!cancelled) setBalances(b)
      } catch {
        // Transient read failure — the periodic poll will pick it up.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [autoswap, address, funded])

  // On the way to dollars: either the autoswap sweep is actively converting, or
  // the balance alone means setup + sweep will run (see onSwapPath). A deposit
  // below the opt-in floor is NOT on this path — nothing can happen until the
  // user tops up (that's shortDeposit below). Applies to every build target: the
  // static build converts too, calling the Haystack Router straight from the
  // browser (src/funding/router-client.ts).
  const onSwapPathNow =
    !funded &&
    ((autoswap.kind === 'swapping' && autoswap.direction === 'algo-to-usdc') ||
      (balances !== null && onSwapPath(balances)))

  // ...but "on the path" only means "converting" while the swap can actually
  // run. This is derived from BALANCE, not from swap success, so on its own
  // "Converting to dollars" asserts progress that may never happen —
  // indefinitely. The availability state supplies the missing failure evidence.
  // Keyed on the RUNTIME state, not isStaticBuild(): the static build swaps like
  // any other, and the stall variant fires on every build.
  const swapUnavailable = onSwapPathNow && availability.kind === 'unavailable' ? availability : null
  // The forward path only. A stalled reverse (USDC→ALGO) refill is journaled but
  // has no user-facing surface in this change.
  const swapStalled =
    swapUnavailable !== null &&
    swapUnavailable.reason === 'stalled' &&
    swapUnavailable.direction === 'algo-to-usdc'

  // The two unavailable arms are surfaced differently, and the difference is
  // finality. `router-rejected` cannot resolve itself, so the converting screen
  // is suppressed outright and the crypto lane carries the explanation. A stall
  // IS still being retried, so the screen stays and transitions in place to say
  // so — until the user takes the offered exit to the deposit address, which is
  // what `addressRevealed` records. Without that flag the exit would be a no-op:
  // `phase` resolves `converting` before `view`.
  const [addressRevealed, setAddressRevealed] = useState(false)
  useEffect(() => {
    if (!swapStalled) setAddressRevealed(false)
  }, [swapStalled])

  const converting =
    onSwapPathNow && (swapUnavailable === null || (swapStalled && !addressRevealed))
  const convertingStalled = converting && swapStalled

  // Latch that a conversion ACTUALLY COMPLETED before funds landed, so the
  // success screen doesn't tell a direct USDC depositor "Your ALGO was swapped
  // to USDC". Must be a latch: by the time `funded` flips the sweep
  // is long over, so an instantaneous read at landing time always says no.
  //
  // Keyed on completed conversions, NOT on `onSwapPathNow`. The balance path
  // stays true throughout a swap that keeps failing, so a user who rescued a
  // stalled deposit by sending USDC was told their ALGO had been swapped — false,
  // and it hid that the ALGO was still sitting there unconverted.
  const forwardCompletions = useSyncExternalStore(
    subscribeForwardSwapCompletions,
    getForwardSwapCompletions,
    getForwardSwapCompletions,
  )
  const sawConvertingRef = useRef(false)
  useEffect(() => {
    if (forwardCompletions > 0) sawConvertingRef.current = true
  }, [forwardCompletions])

  // Deposit landed short of the deposit lane's minimum: tell the user how much
  // more to add instead of watching silently (or, worse, showing a "Converting"
  // that can never complete).
  //
  // The band runs the full 0 → DEPOSIT_LANE_MIN range, and that is only honest
  // because provisioning is DEFERRED to the same number. Nothing has been spent
  // and nothing has been swapped anywhere below it, so `algoMicroalgos` IS the
  // cumulative total the message counts toward — no deposit history, no
  // ALGO-consumed-by-setup correction, one sentence for the whole band.
  //
  // !usdcOptedIn keeps two things out: the settling window (opt-in done, balance
  // spent below the floor, sweep pending) and any account that took the trial
  // lane, which provisions at the much lower grant floor by design. Applies to
  // every build target — the static build takes ALGO deposits the same way.
  //
  // Gated on onSwapPathNow rather than `converting` so suppressing the latter
  // can never widen this band: a deposit that IS on the swap path stays out of
  // the shortfall message whether or not the swap can run.
  const shortDeposit = useMemo<ShortDeposit | null>(() => {
    if (funded || onSwapPathNow) return null
    if (balances === null || balances.usdcOptedIn) return null
    const algo = balances.algoMicroalgos
    if (algo <= 0n || algo >= DEPOSIT_LANE_MIN_MICROALGOS) return null
    return { receivedMicroalgos: algo }
  }, [funded, onSwapPathNow, balances])

  // The RARE catch-all: provisioned, dollars arrived, and all of them are fee
  // reserve. Deferred provisioning is what makes this rare — the deposit lane
  // can't reach it, because it doesn't swap until a balance that clears both
  // the setup cost and the reserve. Exactly two side doors remain, and both are
  // real:
  //
  //   1. The trial escape hatch. "Try it free" stays offered to a partial
  //      depositor, and its already_provisioned path provisions at whatever the
  //      account holds — 3 ALGO becomes ~$0.07.
  //   2. A price crash between the deposit and the swap. A static ALGO
  //      threshold cannot promise a USD outcome;
  //
  // Stated in USD because past the swap boundary the ALGO figure is spent and
  // gone — there is nothing left to count toward without deposit history, which
  // is precisely the bookkeeping the deferral removes everywhere else. Disjoint
  // from `shortDeposit` by construction: that one requires `!usdcOptedIn`, this
  // one requires USDC. `onSwapPathNow` keeps a top-up already in flight on the
  // Converting screen instead of asking for money that is on its way.
  const reserveShortfall = useMemo<ReserveShortfall | null>(() => {
    if (funded || onSwapPathNow || balances === null) return null
    const raw = balances.usdcBaseUnits
    if (raw <= 0n) return null
    return {
      receivedMicroUsdc: raw,
      shortfallMicroUsdc: deriveBalanceSplit(raw, getLastSeenAlgoUSDPrice()).shortfall,
    }
  }, [funded, onSwapPathNow, balances])

  // A short deposit — or a deposit that can't convert — just landed while the
  // user sat on the picker or the card lane. Bring the crypto lane into view:
  // it carries both messages, next to the address they act on (top up / send
  // USDC). Fires only on the null → non-null transition, so the user can still
  // navigate away afterwards. Without this, a swap-unavailable notice that
  // replaces the "Converting" screen would have nowhere to show.
  //
  // A STALL is excluded: it doesn't replace the converting screen, it transitions
  // it in place, and the user reaches the lane by pressing the button there. The
  // yank is a `router-rejected` behaviour only.
  // `reserveShortfall` joins for the same reason: the swap finished, the flow
  // isn't advancing, and the only thing that resolves it is another deposit to
  // the address this lane shows.
  const needsCryptoLane =
    shortDeposit !== null || reserveShortfall !== null || (swapUnavailable !== null && !swapStalled)
  const prevNeedsRef = useRef(false)
  useEffect(() => {
    const was = prevNeedsRef.current
    prevNeedsRef.current = needsCryptoLane
    if (!was && needsCryptoLane) {
      setView((v) => (v === 'picker' || v === 'card' ? 'crypto' : v))
      // The yank happens BECAUSE a crypto deposit needs attention, so it also
      // re-points the success copy at the lane the user is being moved into.
      setDepositLane((l) => (l === null || l === 'card' ? 'crypto' : l))
    }
  }, [needsCryptoLane])

  // In the flow once we've read a balance for an account that isn't already
  // done — covers both a fresh 'pending' create AND an unmarked account at $0
  // (a migrated TestNet→MainNet account). Gating off the balance read rather
  // than a provenance flag is what lets a migrated account engage
  // without ever being written 'pending', keeping it distinguishable from a
  // fresh create for the auto-open below. Stays true through the funded success
  // celebration — the ONE window where memory and storage intentionally
  // disagree, since completeOnboarding() persists 'done' without notifying so
  // the screen isn't yanked mid-celebration — until "Start chatting" catches
  // memory up. So `active` must NOT depend on `!funded`.
  //
  // `status` is the SOLE notion of "the flow is closed". A second flag drifted
  // from it once and left the composer nagging "Setup isn't finished" with a
  // dead CTA. One notion makes `fundingRequired` a strict SUBSET of `active`:
  // whenever the nudge renders, the route back is live by construction.
  const inFlow = revealed && status !== 'done'
  const active = inFlow
  // Balance-driven gate: no dollars at all ⇒ gated, regardless of minimize/skip
  // — only funds landing ungates. Minimizing touches `expanded` alone, so an
  // unfunded account that collapses the flow stays gated.
  //
  // RAW-keyed on purpose, unlike the flow's own advance condition. A sub-reserve
  // account is provisioned and can open free tickets, so gating it would break
  // free-model chat behind a modal it can't satisfy yet. It stays `inFlow`
  // instead — un-gated, but still carrying the "Finish setup" nudge until the
  // top-up lands. That nag is deliberate funnel pressure, not a bug.
  const fundingRequired = inFlow && !hasLandedUsdc

  // Auto-open the welcome modal exactly ONCE, ever: only when the account was
  // just created this session (welcomeRequested) and we've confirmed it's an
  // unfunded 'pending' account. Everything after — refresh, minimize, a later
  // return while still unfunded — stays card-first, since the latch is consumed
  // and gone on reload. Migrated/$0 accounts never set the latch, so they're
  // never popped either.
  useEffect(() => {
    if (welcomeRequested && status === 'pending' && revealed && !funded && !autoOpenedRef.current) {
      autoOpenedRef.current = true
      setExpanded(true)
    }
  }, [welcomeRequested, status, revealed, funded])

  // Sponsored free-trial screens, keyed on the trial flow ACTUALLY running (the
  // module store set by useSponsorTrial), NOT a balance heuristic — otherwise a
  // normal manual deposit would be mistaken for the trial. 'granting'/
  // 'provisioning' → a "setting up" screen; 'ready' → "you're all set". Checked
  // BEFORE funded/converting/view so the trial gets its own screen instead of the
  // generic "add funds" picker (which reads as "you can't chat yet" — the
  // opposite of the truth). completeOnboarding already persisted 'done' to
  // storage; this in-memory success screen just needs the user to click through.
  const trialStatus = useSyncExternalStore(
    subscribeTrialStatus,
    getTrialStatus,
    getTrialStatusServer,
  )
  const trialSetup = trialStatus.kind === 'granting' || trialStatus.kind === 'provisioning'
  const trialReady = trialStatus.kind === 'ready'

  const phase: OnboardingPhase = trialReady
    ? 'trial-ready'
    : trialSetup
      ? 'trial-setup'
      : funded
        ? 'funded'
        : converting
          ? 'converting'
          : view
  const railState: OnboardingRailState =
    funded || trialReady ? { active: 2, done: 2 } : { active: 1, done: 1 }

  // What the funded success screen should claim about the deposit. The lane the
  // user ENTERED identifies the card path; inside the single
  // crypto lane only the swap latch separates an ALGO send from a direct USDC
  // one. Landing on `funded` having entered no lane (`depositLane` still null —
  // e.g. USDC arrived while the user was still choosing) resolves to 'usdc',
  // the conservative default.
  //
  // Latched rather than read off `view`, which the card lane no longer holds:
  // its screen is Unifold's own modal, and dismissing that returns to the
  // picker. A view-derived lane would relabel a completed card purchase as a
  // crypto send the moment the SDK closed.
  //
  // `algoPending` reads the RAW availability rather than the gated
  // `swapUnavailable` above: by the time this matters the account is `funded`,
  // which forces `onSwapPathNow` — and with it the gated value — to null.
  const depositSource = resolveDepositSource({
    lane: depositLane,
    sawConverting: sawConvertingRef.current,
    algoPending:
      availability.kind === 'unavailable' &&
      availability.reason === 'stalled' &&
      availability.direction === 'algo-to-usdc',
  })

  const value = useMemo<OnboardingContextValue>(
    () => ({
      active,
      expanded: active && expanded,
      phase,
      view,
      funded,
      converting,
      convertingStalled,
      shortDeposit,
      reserveShortfall,
      swapUnavailable,
      depositSource,
      address,
      balances,
      cardLaneEnabled,
      showCardLane,
      railState,
      fundingRequired,
      firstRun: welcomeRequested,
      selectLane: (lane) => {
        setDepositLane(lane)
        setView(lane)
      },
      showDepositAddress: () => {
        setAddressRevealed(true)
        setView('crypto')
      },
      back: () => setView('picker'),
      minimize: () => setExpanded(false),
      restore: () => setExpanded(true),
      startChatting: () => {
        requestComposerFocus()
        // Persist completion here too (idempotent, no-notify): the funded path
        // already wrote 'done', but the trial-ready success screen can appear
        // (opt-in observed) before the trial flow's own completeOnboarding runs,
        // so dismissing must guarantee 'done' sticks and onboarding won't re-open
        // next session.
        completeOnboarding(credentialId)
        // The onboarding flow polls balances into local state; the sidebar
        // reads a separate `['balance']` query cache still holding the stale
        // pre-funding read. Invalidate it so the profile menu shows the funded
        // balance immediately instead of $0.00 until the next 30s poll.
        requestBalanceRefresh()
        // Catch in-memory `status` up to the storage write above. This is what
        // ends the celebration window — and skipping it is what used to strand
        // a trial account (raw $0 USDC by design, so `fundingRequired` stayed
        // true) under a "Setup isn't finished" nudge for the rest of the
        // session. Reachable only from the funded and trial-ready screens, so
        // this always marks a genuine completion; every early exit (Minimize /
        // Skip for now / backdrop while unfunded) goes to minimize() instead.
        setStatus('done')
      },
      devResetOnboarding: () => {
        if (credentialId == null) return
        // Replay onboarding from scratch, no reload / re-auth: restore the
        // 'pending' flag in storage AND in memory, re-arm the welcome auto-open,
        // and clear the auto-open latch so the modal (and the "Try it free"
        // card) re-appears now. Clearing localStorage alone wouldn't — the
        // in-memory 'done' that "Start chatting" set stays stuck until a fresh
        // provider mount. On-chain opt-in state is untouched, so the trial card
        // still only shows when the account isn't already USDC-opted-in.
        markOnboardingPending(credentialId)
        setStatus('pending')
        setWelcomeRequested(true)
        setRevealed(true)
        autoOpenedRef.current = false
        setExpanded(true)
      },
    }),
    [
      active,
      expanded,
      phase,
      view,
      funded,
      converting,
      convertingStalled,
      shortDeposit,
      reserveShortfall,
      swapUnavailable,
      depositSource,
      address,
      balances,
      cardLaneEnabled,
      showCardLane,
      railState,
      fundingRequired,
      welcomeRequested,
      credentialId,
    ],
  )

  return (
    <OnboardingContext.Provider value={inert ? INERT : value}>
      {children}
    </OnboardingContext.Provider>
  )
}
