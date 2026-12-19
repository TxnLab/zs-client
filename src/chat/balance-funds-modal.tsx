/**
 * "Balance & funds" — the recurring funding surface for an already-funded
 * account (Stage 2 of the funding redesign; replaces the old dense Deposit
 * modal). A calm single-column dialog in the same visual family as the Stage-1
 * onboarding flow: a balance hero on top, one add-money entry point front and
 * center, and Withdraw / Network rent demoted to quiet hairline tail rows
 * that push inline sub-screens.
 *
 * The shared deposit screens (lane cards, crypto / converting / success) are the
 * SAME components the onboarding flow renders (`src/funding/funding-screens`),
 * so the two surfaces stay pixel-identical. What's
 * unique here: the persistent chrome row (back / title / PRIVATE / compact
 * balance / ✕), the static balance hero, the Withdraw and Network-rent
 * sub-screens (logic ported from the retired funding-modal), and deposit
 * detection that drives the converting / success states and reopens the modal on
 * a deposit that lands after the user closed it. The count-up payoff is reserved
 * for the success screen (with a green +$delta badge) — the home hero is static.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ArrowUpFromLine, ChevronLeft, ChevronRight, Coins, CreditCard, X } from 'lucide-react'
import algosdk from 'algosdk'
import { useSelector, useStore } from 'react-redux'

import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'

import { useSession } from '../auth/session-provider'
import { hasUnifold, isStaticBuild } from '../lib/build-target'
import { explorerTxUrl, resolveAlgodConfig } from '../algorand/algod'
import {
  closeMbrDeposit,
  formatAlgo,
  formatUsdc,
  formatUsdcAmount,
  formatUsdcShortfall,
  readAccountBalances,
  readMbrPool,
  sendUsdcTo,
  withdrawMbrDeposit,
  type AccountBalances,
  type MbrPoolState,
} from '../funding/balances'
import { getLastSeenAlgoUSDPrice } from '../funding/algo-price'
import { deriveBalanceSplit } from '../funding/spendable'
import { AUTOSWAP_HIGH_TRIGGER_MICROALGOS } from '../funding/convert'
import {
  getAutoswapState,
  getForwardSwapCompletions,
  getSwapAvailability,
  subscribeAutoswap,
  subscribeForwardSwapCompletions,
  subscribeSwapAvailability,
  type AutoswapState,
} from '../funding/autoswap-bus'
import { requestBalanceRefresh } from '../state/balance-refresh'
import { restartZsClient } from '../stream/zs-client'
import { selectAnySettlementWindowOpen } from '../state/conversation/slice.ts'
import type { RootState } from '../state/store.ts'
import {
  ConvertingContent,
  CryptoLaneContent,
  FundedContent,
  LaneCard,
  PrivateBadge,
  SwapUnavailableNotice,
  USDC_BASE_UNITS_PER_DOLLAR,
} from '../funding/funding-screens'
import {
  resolveDepositSource,
  SUCCESS_NOTE,
  type DepositLane,
  type DepositSource,
} from '../funding/deposit-source'
import { assetForAccount } from '../funding/onramp/destination'
import { BodyPointerEventsGuard } from '../funding/onramp/body-pointer-events-guard'
import { UnifoldCard } from '../funding/onramp/unifold-card'

import type { Signer } from '../auth/sign-submit'

type DepositScreen = 'home' | 'crypto' | 'withdraw' | 'rent'

interface SuccessDetail {
  source: DepositSource
  fromDollars: number
  toDollars: number
}

const CRYPTO_INTRO =
  'Send ALGO or USDC from any wallet to this address. ALGO is converted to dollars automatically; USDC lands as-is.'

export function BalanceFundsModal({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const session = useSession()
  const address = session.address ?? null
  const network = useMemo(() => resolveAlgodConfig().network, [])
  const staticBuild = isStaticBuild()
  const isMainnet = network === 'mainnet'
  // Unifold's Algorand destination is mainnet-only. Static and non-mainnet
  // builds keep the direct Algorand address path as their sole funding entry.
  const showUnifoldEntry = !staticBuild && isMainnet
  const unifoldConfigured = hasUnifold()

  const [screen, setScreen] = useState<DepositScreen>('home')
  const [balances, setBalances] = useState<AccountBalances | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [fundingError, setFundingError] = useState<string | null>(null)
  const [launchUnifold, setLaunchUnifold] = useState(false)
  const [autoswap, setAutoswap] = useState<AutoswapState>(() => getAutoswapState())

  // Deposit-in-flight tracking. Held at the top level (this component is always
  // mounted; only the dialog body unmounts on close) so a deposit that lands
  // AFTER the user closes the modal still reopens it on the success screen.
  const [depositLane, setDepositLane] = useState<DepositLane | null>(null)
  const [landed, setLanded] = useState<SuccessDetail | null>(null)
  // USDC baseline captured when a deposit lane is entered; a rise above it means
  // the deposit arrived. Lazily seeded once a real balance is known so a
  // not-yet-loaded ($0) baseline can't false-trigger.
  const baselineRef = useRef<bigint | null>(null)
  // Set if an ALGO→USDC conversion actually COMPLETED while waiting — lets the
  // crypto lane tell an ALGO send (went through conversion) from a direct USDC
  // send (landed as-is) for the success copy. Keyed on completions rather than
  // the transient bus state, which also reads 'swapping' for an attempt that
  // then throws: that made a USDC rescue of a stalled deposit claim the ALGO had
  // been swapped. `completionBaselineRef` is the count when this lane was
  // entered, so only a conversion during THIS deposit counts.
  const sawConvertingRef = useRef(false)
  const completionBaselineRef = useRef<number | null>(null)

  // The invariant the whole deposit detector rests on: `balances` only ever
  // holds a read taken while NO on-chain settlement window is open. `open()`
  // debits the full `max_price` and `settle()` refunds the unused remainder, so
  // a mid-window read is short by the reserve — and the landing detector below
  // compares balances, which cannot tell that refund from a deposit. Enforced on
  // both edges: don't ISSUE a read while a window is open (the poll effect), and
  // don't APPLY one that resolves inside a window that opened while it was in
  // flight (`refresh`). This is the same suppression `useAccountBalance` and
  // `requestBalanceRefresh` already apply to the sidebar; this
  // surface was once missed.
  const settlementWindowOpen = useSelector(selectAnySettlementWindowOpen)
  // The resolve-time half reads the store directly rather than mirroring
  // `settlementWindowOpen` into a ref. The window opens as the escrow open
  // is submitted, so the on-chain debit can become readable around the moment
  // the action lands, and a read already in flight would otherwise carry it
  // into `balances`. A mirroring ref would answer that question from whenever
  // its effect last ran — correct today only because of hook declaration order —
  // where `getState()` is authoritative at the moment the read comes back. Same
  // call-time-`getState()` shape `requestBalanceRefresh` uses.
  const store = useStore<RootState>()

  const refresh = useCallback(async () => {
    if (!address) return
    setLoadError(null)
    try {
      const b = await readAccountBalances(address)
      if (selectAnySettlementWindowOpen(store.getState())) return
      setBalances(b)
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Failed to read balances')
    }
  }, [address, store])

  // Poll balances while the modal is open (4s, promptly reflecting a deposit) or
  // while a deposit is pending after close (8s, just to catch the landing and
  // reopen). Idle otherwise — the sidebar keeps its own 30s tick. Idle too while
  // a settlement window is open: `balances` then holds its pre-turn value until
  // the last window closes, at which point this effect re-runs and reads the
  // true net-of-refund figure in one update.
  const pending = depositLane !== null && landed === null
  const shouldPoll = open || pending
  const pollMs = open ? 4_000 : 8_000
  useEffect(() => {
    if (!shouldPoll || !address || settlementWindowOpen) return
    void refresh()
    const id = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return
      void refresh()
    }, pollMs)
    return () => window.clearInterval(id)
  }, [shouldPoll, pollMs, address, refresh, settlementWindowOpen])

  useEffect(() => subscribeAutoswap(setAutoswap), [])

  // Seed the baseline once a real balance is known for the active lane.
  useEffect(() => {
    if (depositLane && balances && baselineRef.current === null) {
      baselineRef.current = balances.usdcBaseUnits
    }
  }, [depositLane, balances])

  // Can the swap run at all right now? Read above the landing detector, which
  // needs it to tell "USDC arrived" from "USDC arrived while ALGO is stuck".
  const swapAvailability = useSyncExternalStore(
    subscribeSwapAvailability,
    getSwapAvailability,
    getSwapAvailability,
  )

  // Latch that a conversion completed (ALGO send), not a bare USDC arrival.
  const forwardCompletions = useSyncExternalStore(
    subscribeForwardSwapCompletions,
    getForwardSwapCompletions,
    getForwardSwapCompletions,
  )
  useEffect(() => {
    if (
      depositLane &&
      completionBaselineRef.current !== null &&
      forwardCompletions > completionBaselineRef.current
    ) {
      sawConvertingRef.current = true
    }
  }, [depositLane, forwardCompletions])

  // Detect the deposit landing: USDC rose above the captured baseline. Move to
  // the success screen; if the modal was closed, reopen it.
  //
  // A turn-end `settle()` refund also raises USDC, and nothing here can tell the
  // two apart. What keeps that from firing is the settlement-window invariant
  // above: with the baseline taken from a no-window read, a post-refund balance
  // is always BELOW it (short by the actual charge). Pinned by the "refund is
  // not a deposit" tests rather than asserted here.
  useEffect(() => {
    if (!depositLane || landed || baselineRef.current === null || !balances) return
    if (balances.usdcBaseUnits <= baselineRef.current) return
    setLanded({
      source: resolveDepositSource({
        lane: depositLane,
        sawConverting: sawConvertingRef.current,
        // USDC landed while an earlier ALGO deposit is still stuck unconverted —
        // the note has to account for the ALGO the user can still see.
        algoPending:
          swapAvailability.kind === 'unavailable' &&
          swapAvailability.reason === 'stalled' &&
          swapAvailability.direction === 'algo-to-usdc',
      }),
      fromDollars: Number(baselineRef.current) / USDC_BASE_UNITS_PER_DOLLAR,
      toDollars: Number(balances.usdcBaseUnits) / USDC_BASE_UNITS_PER_DOLLAR,
    })
    if (!open) onOpenChange(true)
  }, [depositLane, landed, balances, open, onOpenChange])

  // Reset to home on a fresh manual open (not a reopen-to-success).
  const prevOpenRef = useRef(open)
  useEffect(() => {
    const wasOpen = prevOpenRef.current
    prevOpenRef.current = open
    if (open && !wasOpen && !landed) setScreen('home')
  }, [open, landed])

  // Deposit landed but not yet swapped to USDC (ALGO sitting above the sweep
  // trigger, or the sweep actively running) → show "Converting". Applies to
  // every build target: the static build converts too, calling the Haystack
  // Router straight from the browser (src/funding/router-client.ts).
  //
  // Unless the swap can't run — this is derived from balance, not from swap
  // success, so it would otherwise assert progress that may never happen. The
  // two unavailable arms diverge here, exactly as they do in onboarding:
  // `router-rejected` suppresses the screen outright (the crypto lane's status
  // line carries the explanation), while a STALL keeps the screen and
  // transitions it in place, since it is still being retried. `addressRevealed`
  // is the user taking the exit that screen offers — needed because `phaseKey`
  // resolves `converting` before `screen`, so navigating alone is a no-op.
  const onSwapPath =
    depositLane !== null &&
    landed === null &&
    ((autoswap.kind === 'swapping' && autoswap.direction === 'algo-to-usdc') ||
      (balances !== null && balances.algoMicroalgos > AUTOSWAP_HIGH_TRIGGER_MICROALGOS))
  const swapUnavailable =
    onSwapPath && swapAvailability.kind === 'unavailable' ? swapAvailability : null
  const swapStalled =
    swapUnavailable !== null &&
    swapUnavailable.reason === 'stalled' &&
    swapUnavailable.direction === 'algo-to-usdc'
  const [addressRevealed, setAddressRevealed] = useState(false)
  useEffect(() => {
    if (!swapStalled) setAddressRevealed(false)
  }, [swapStalled])
  const converting = onSwapPath && (swapUnavailable === null || (swapStalled && !addressRevealed))

  const clearDeposit = () => {
    setDepositLane(null)
    baselineRef.current = null
    sawConvertingRef.current = false
    completionBaselineRef.current = null
    setAddressRevealed(false)
  }

  const startDeposit = (lane: DepositLane) => {
    setDepositLane(lane)
    baselineRef.current = balances ? balances.usdcBaseUnits : null
    sawConvertingRef.current = false
    completionBaselineRef.current = getForwardSwapCompletions()
    setAddressRevealed(false)
  }

  const goHome = () => {
    setScreen('home')
    setLaunchUnifold(false)
    clearDeposit()
  }

  const handleOpenChange = (next: boolean) => {
    if (next) {
      onOpenChange(true)
      return
    }
    // Closing. If the success screen was showing, the user has seen it — clear
    // it so the next open lands on home, and refresh the sidebar balance.
    if (landed) {
      setLanded(null)
      clearDeposit()
      requestBalanceRefresh()
    }
    // A pending (un-landed) deposit keeps its lane + baseline so the poll can
    // reopen the modal when it arrives.
    onOpenChange(false)
  }

  const onDone = () => {
    setLanded(null)
    clearDeposit()
    setScreen('home')
    requestBalanceRefresh()
    void refresh()
  }

  // ── Chrome derivation ──
  const phaseKey = landed ? 'success' : converting ? 'converting' : screen
  const isCentered = landed !== null || converting
  const showBack = !isCentered && screen !== 'home'
  const title = isCentered ? 'Balance & funds' : CHROME_TITLES[screen]
  const showPrivateTag = !isCentered && screen === 'crypto'
  // Compact balance on sub-screens so it stays visible while stepping through a
  // deposit — but not on home (the hero is right below), the centered
  // converting/success states, or Network rent (that screen is ALGO-denominated;
  // a dollar figure is noise).
  const showCompactBalance =
    !isCentered && screen !== 'home' && screen !== 'rent' && balances !== null

  const back = goHome

  // Compact balance + close for the recurring modal's sub-screens.
  const compactBalanceNode =
    balances !== null ? (
      <span className="flex items-baseline gap-1.5">
        <span className="font-mono text-[9px] tracking-[0.2em] text-muted-foreground uppercase">
          Balance
        </span>
        <span className="font-mono text-[13.5px] font-semibold tabular-nums">
          ${formatUsdc(balances.usdcBaseUnits, 2)}
        </span>
      </span>
    ) : null
  const closeButton = <CloseButton onClick={() => handleOpenChange(false)} />

  return (
    <>
      {/* Closed — not merely covered — while Unifold owns the screen. Its modal
          is portaled to `<body>`, outside this Radix content, and the SDK
          bundles its OWN copy of Radix (see ../funding/onramp/body-pointer-events),
          so our focus scope never learns to pause for theirs: it would drag focus
          back out of every field the user clicks. `open` (our state) is untouched,
          so the deposit-landed effect still reopens onto the success screen. */}
      <Dialog open={open && !launchUnifold} onOpenChange={handleOpenChange}>
        <DialogContent
          showCloseButton={false}
          data-testid="balance-funds-dialog"
          className="block w-full max-w-[min(calc(100%-2rem),540px)] overflow-hidden rounded-[18px] p-0 shadow-2xl sm:max-w-[min(calc(100%-2rem),540px)]"
        >
          {/* Inside the content on purpose — this rides the portalled subtree's
              unmount, which is the only thing that goes away when the dialog
              closes. See ../funding/onramp/body-pointer-events. */}
          <BodyPointerEventsGuard />
          <DialogTitle className="sr-only">Balance & funds</DialogTitle>
          <DialogDescription className="sr-only">
            View your balance, add money, withdraw, or manage network rent.
          </DialogDescription>

          <div className="flex flex-col px-5 py-6 sm:px-6.5">
            {/* Chrome row: back / title / PRIVATE / compact balance / close. */}
            <div className="flex min-h-8.5 items-center gap-2.5">
              {showBack ? (
                <button
                  type="button"
                  onClick={back}
                  aria-label="Back"
                  className="-ml-1.5 grid size-7 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:outline-none"
                >
                  <ChevronLeft className="size-5" />
                </button>
              ) : null}
              <h2 className="font-heading text-lg font-bold tracking-tight">{title}</h2>
              {showPrivateTag ? <PrivateBadge className="-translate-y-px" /> : null}
              <span className="flex-1" />
              {showCompactBalance ? <span className="mr-1">{compactBalanceNode}</span> : null}
              {closeButton}
            </div>

            {/* Fixed min-height so the centered dialog never re-centers between screens. */}
            <div className="mt-2.5 flex min-h-84.5 flex-col">
              {!address ? (
                <p className="text-sm text-muted-foreground">Loading your account…</p>
              ) : (
                <div key={phaseKey} className="rx-phase-rise flex flex-1 flex-col">
                  {landed ? (
                    <FundedContent
                      dollars={landed.toDollars}
                      fromDollars={landed.fromDollars}
                      deltaDollars={landed.toDollars - landed.fromDollars}
                      title="Deposit complete"
                      note={SUCCESS_NOTE[landed.source]}
                      actionLabel="Done"
                      onAction={onDone}
                      actionClassName="px-7"
                      balanceTestId="balance-funds-added-balance"
                    />
                  ) : converting ? (
                    <ConvertingContent
                      stalled={swapStalled}
                      onShowAddress={() => {
                        setAddressRevealed(true)
                        setScreen('crypto')
                      }}
                    />
                  ) : screen === 'home' ? (
                    <HomeScreen
                      balances={balances}
                      loadError={loadError}
                      fundingError={fundingError}
                      showUnifoldEntry={showUnifoldEntry}
                      unifoldConfigured={unifoldConfigured}
                      onAddMoney={() => {
                        setFundingError(null)
                        startDeposit('card')
                        setLaunchUnifold(true)
                      }}
                      onCrypto={() => {
                        setScreen('crypto')
                        startDeposit('crypto')
                      }}
                      onWithdraw={() => {
                        setScreen('withdraw')
                        clearDeposit()
                      }}
                      onRent={() => {
                        setScreen('rent')
                        clearDeposit()
                      }}
                    />
                  ) : screen === 'crypto' ? (
                    <CryptoLaneContent
                      address={address}
                      intro={CRYPTO_INTRO}
                      status={
                        swapUnavailable ? (
                          <SwapUnavailableNotice availability={swapUnavailable} />
                        ) : undefined
                      }
                    />
                  ) : screen === 'withdraw' ? (
                    <WithdrawScreen
                      address={address}
                      signer={session}
                      balances={balances}
                      onRefresh={refresh}
                    />
                  ) : (
                    <RentScreen address={address} signer={session} />
                  )}
                </div>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Outside the Dialog on purpose: it has to outlive the modal closing
          above, and nothing about it is visible — `hideTrigger` renders no
          button, the SDK's own modal is the entire UI. */}
      {launchUnifold && address ? (
        <UnifoldCard
          address={address}
          asset={assetForAccount(balances?.usdcOptedIn)}
          autoOpen
          hideTrigger
          onCancel={clearDeposit}
          onFinished={() => setLaunchUnifold(false)}
          onError={(message) => {
            setFundingError(message)
            clearDeposit()
          }}
        />
      ) : null}
    </>
  )
}

export function CloseButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Close"
      className="grid size-7.5 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:outline-none"
    >
      <X className="size-4.25" />
    </button>
  )
}

const CHROME_TITLES: Record<DepositScreen, string> = {
  home: 'Balance & funds',
  crypto: 'Send ALGO or USDC',
  withdraw: 'Withdraw',
  rent: 'Network rent',
}

// ── Home ─────────────────────────────────────────────────────────────────────

function HomeScreen({
  balances,
  loadError,
  fundingError,
  showUnifoldEntry,
  unifoldConfigured,
  onAddMoney,
  onCrypto,
  onWithdraw,
  onRent,
}: {
  balances: AccountBalances | null
  loadError: string | null
  fundingError: string | null
  showUnifoldEntry: boolean
  unifoldConfigured: boolean
  onAddMoney: () => void
  onCrypto: () => void
  onWithdraw: () => void
  onRent: () => void
}) {
  // Static balance — no count-up here. The satisfying odometer/count-up payoff
  // is reserved for the success screen when the user actually adds funds; an
  // animation on every open would cheapen it.
  const cents = balances?.usdcOptedIn ? Number(balances.usdcBaseUnits / 10_000n) : 0

  // This screen is the canonical home of the reserve explanation. The hero keeps
  // showing RAW; the block below reconciles it against the spendable figure the
  // sidebar and every gate read, so "where did my deposit go" has an answer in
  // the one place the user goes to look at their money.
  const raw = balances?.usdcOptedIn ? balances.usdcBaseUnits : 0n
  // One derivation, shared with the onboarding celebration (funding/spendable),
  // so the two surfaces can't disagree about the same balance. `reserved` is
  // `min(raw, reserve)`, so the three figures always reconcile against the hero:
  // a $0.07 account reads "−$0.07", never "−$0.10" against a $0.07 balance.
  const { reserved, spendable, shortfall } = deriveBalanceSplit(raw, getLastSeenAlgoUSDPrice())

  return (
    <div className="flex flex-1 flex-col">
      {/* Balance hero */}
      <div className="flex flex-col gap-1">
        <span className="font-mono text-[10.5px] tracking-[0.2em] text-muted-foreground uppercase">
          Balance
        </span>
        <div className="relative font-heading text-[30px] leading-none font-bold tracking-tight tabular-nums">
          <span className={cn(!balances && 'invisible')}>${formatCentsWithCommas(cents)}</span>
          {!balances ? (
            <span
              aria-hidden
              className="absolute top-1/2 left-0 h-6 w-24 -translate-y-1/2 animate-pulse rounded bg-muted-foreground/15"
            />
          ) : null}
        </div>
        {loadError ? <p className="text-xs text-destructive wrap-break-word">{loadError}</p> : null}
      </div>

      {/* Reserve disclosure — for payers only. Suppressed while the balance is
          unknown (the hero keeps its placeholder) AND at $0: a free-trial user
          has nothing reserved and has never paid a fee, so naming the carve-out
          there teaches a concept they don't need at the exact moment the funding
          flow should be simplest. The reserve appears the moment there is a
          balance to reserve from. */}
      {balances && raw > 0n ? (
        <>
          <div
            className="mt-4 flex flex-col rounded-[14px] border border-border bg-[color-mix(in_srgb,var(--muted)_45%,transparent)] px-3 py-0.5 sm:px-3.5"
            data-testid="reserve-breakdown"
          >
            <BreakdownRow label="Balance" value={formatUsdcAmount(raw)} rule="soft" />
            <BreakdownRow
              label="Network fee reserve"
              // U+2212 MINUS SIGN, not a hyphen — this is arithmetic.
              value={`−${formatUsdcAmount(reserved)}`}
              rule="strong"
            />
            <BreakdownRow label="Spendable" value={formatUsdcAmount(spendable)} total />
          </div>
          <p className="mt-2 text-[11.5px] leading-normal text-muted-foreground">
            Kept aside so your account can always cover transaction fees.
            {spendable === 0n ? (
              // Name the SHORTFALL, not the reserve constant — "add $0.03" is
              // actionable where "the reserve is $0.10" is not. Rounded up, so
              // sending exactly what it asks for always clears the reserve.
              <> Add {formatUsdcShortfall(shortfall)} to start spending again.</>
            ) : null}
          </p>
        </>
      ) : null}

      {/* Add money */}
      <span className="mt-6 font-mono text-[10.5px] tracking-[0.2em] text-muted-foreground uppercase">
        Add money
      </span>
      <div className="mt-3 flex flex-col gap-3">
        {showUnifoldEntry ? (
          <LaneCard
            icon={CreditCard}
            title="Pay with card or crypto"
            sub="Card, Apple Pay, Google Pay, Cash App — or crypto from other chains and exchanges. Via an independent third party."
            disabled={!unifoldConfigured}
            onClick={onAddMoney}
          />
        ) : null}
        {/* Naming the assets in the title is deliberate: an ALGO-holder must
            not click the card lane's broader "crypto", which dead-ends for
            Algorand-native sends. */}
        <LaneCard
          icon={Coins}
          iconAccent
          title="Send ALGO or USDC"
          badge={<PrivateBadge className="-translate-y-px" />}
          accent
          sub="Straight from any Algorand wallet. No third party."
          onClick={onCrypto}
        />
        {fundingError ? (
          <p className="text-xs text-destructive wrap-break-word">{fundingError}</p>
        ) : null}
      </div>

      {/* Quiet tail: Withdraw / Network rent */}
      <div className="mt-auto pt-4.5">
        <div className="border-t border-border">
          <TailRow label="Withdraw" onClick={onWithdraw} />
          <TailRow label="Network rent" onClick={onRent} last />
        </div>
      </div>
    </div>
  )
}

/**
 * One line of the reserve breakdown. Values are mono + tabular so the three
 * amounts stack into a column that reads as a sum; the total's slightly stronger
 * rule above it is what sets it apart from the two operands.
 */
function BreakdownRow({
  label,
  value,
  rule,
  total,
}: {
  label: string
  value: string
  rule?: 'soft' | 'strong'
  total?: boolean
}) {
  return (
    <div
      className={cn(
        'flex justify-between gap-3',
        total ? 'items-baseline pt-2.5 pb-2.75' : 'items-center py-2.25',
        rule === 'soft' && 'border-b border-b-(--zs-line-2)',
        rule === 'strong' && 'border-b border-b-(--zs-line)',
      )}
    >
      <span
        className={cn(
          'text-[13px] leading-tight',
          total ? 'font-medium text-foreground' : 'text-muted-foreground',
        )}
      >
        {label}
      </span>
      <span
        className={cn(
          'font-mono tabular-nums',
          total
            ? 'text-[15px] font-semibold text-foreground'
            : 'text-[13px] text-[color-mix(in_srgb,var(--foreground)_78%,transparent)]',
        )}
      >
        {value}
      </span>
    </div>
  )
}

function TailRow({ label, onClick, last }: { label: string; onClick: () => void; last?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'flex w-full items-center justify-between gap-2.5 py-3 text-left text-[13.5px] text-muted-foreground transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:outline-none',
        !last && 'border-b border-border',
        last && 'pb-1',
      )}
    >
      <span>{label}</span>
      <ChevronRight className="size-4" aria-hidden />
    </button>
  )
}

// ── Withdraw (USDC → any Algorand address) ───────────────────────────────────

function WithdrawScreen({
  address,
  signer,
  balances,
  onRefresh,
}: {
  address: string
  signer: Signer
  balances: AccountBalances | null
  // Returns nothing on purpose: `refresh` discards a read that resolves while a
  // settlement window is open, so a returned balance would sometimes be the
  // caller's own stale one. Note the consequence here — a withdrawal that
  // confirms mid-window leaves this screen on the pre-send figure until the last
  // window closes and the poll resumes. Untested: this file has no
  // WithdrawScreen coverage at all.
  onRefresh: () => Promise<void>
}) {
  const [recipient, setRecipient] = useState('')
  const [amount, setAmount] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastTxid, setLastTxid] = useState<string | null>(null)

  const balanceBaseUnits = balances?.usdcBaseUnits ?? 0n
  const balanceDollars = formatUsdc(balanceBaseUnits, 2)

  const trimmedRecipient = recipient.trim()
  const recipientValid = trimmedRecipient.length > 0 && algosdk.isValidAddress(trimmedRecipient)

  const numericAmount = Number.parseFloat(amount)
  const amountValid = Number.isFinite(numericAmount) && numericAmount > 0
  // USDC has 6 decimals on Algorand.
  const amountBaseUnits = amountValid ? BigInt(Math.round(numericAmount * 1_000_000)) : 0n
  const amountWithinBalance = amountBaseUnits > 0n && amountBaseUnits <= balanceBaseUnits

  const canSend = !sending && recipientValid && amountValid && amountWithinBalance

  const setMax = () => {
    if (balanceBaseUnits === 0n) return
    setAmount(formatUsdc(balanceBaseUnits, 6))
  }

  const send = useCallback(async () => {
    if (!canSend) return
    setError(null)
    setLastTxid(null)
    setSending(true)
    try {
      const result = await sendUsdcTo(signer, address, trimmedRecipient, amountBaseUnits)
      setLastTxid(result.txid)
      setAmount('')
      await onRefresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Send failed')
    } finally {
      setSending(false)
    }
  }, [canSend, signer, address, trimmedRecipient, amountBaseUnits, onRefresh])

  const inlineError =
    error ??
    (recipient && !recipientValid
      ? 'Invalid Algorand address'
      : amount && !amountValid
        ? 'Enter a valid amount'
        : amount && amountValid && !amountWithinBalance
          ? 'Amount exceeds balance'
          : null)

  return (
    <div className="flex flex-col gap-4">
      <p className="-mt-1 text-sm leading-snug text-muted-foreground">
        Send dollars from your balance to any Algorand address, as USDC.
      </p>

      <div className="flex flex-col gap-2">
        <Label htmlFor="withdraw-recipient" className="text-xs">
          Recipient address
        </Label>
        <Input
          id="withdraw-recipient"
          type="text"
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
          placeholder="58-character Algorand address"
          value={recipient}
          onChange={(e) => setRecipient(e.target.value)}
          disabled={sending}
          className="rounded-full font-mono text-xs"
        />
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <Label htmlFor="withdraw-amount" className="text-xs">
            Amount
          </Label>
          <button
            type="button"
            onClick={setMax}
            disabled={sending || balanceBaseUnits === 0n}
            className="font-mono text-[10.5px] tracking-widest text-muted-foreground uppercase hover:text-foreground disabled:opacity-50"
          >
            Max ${balanceDollars}
          </button>
        </div>
        <div className="flex items-stretch gap-2.5">
          <div className="relative flex-1">
            <span className="pointer-events-none absolute inset-y-0 left-4 flex items-center text-sm text-muted-foreground">
              $
            </span>
            <Input
              id="withdraw-amount"
              type="text"
              inputMode="decimal"
              placeholder="0.00"
              value={amount}
              onChange={(e) => {
                const v = e.target.value
                if (v === '' || /^\d*\.?\d*$/.test(v)) setAmount(v)
              }}
              disabled={sending}
              className="rounded-full pl-7"
            />
          </div>
          <Button
            type="button"
            className="rounded-full"
            onClick={() => void send()}
            disabled={!canSend}
          >
            <ArrowUpFromLine data-icon="inline-start" />
            {sending ? 'Sending…' : 'Send'}
          </Button>
        </div>
      </div>

      {inlineError ? (
        <p className="text-xs text-destructive wrap-break-word">{inlineError}</p>
      ) : null}
      {lastTxid ? (
        <p className="text-xs text-muted-foreground wrap-break-word">
          Sent. txid:{' '}
          <a
            href={explorerTxUrl(lastTxid)}
            target="_blank"
            rel="noopener noreferrer"
            className="font-mono text-foreground underline-offset-2 hover:underline"
          >
            {lastTxid}
          </a>
        </p>
      ) : null}
    </div>
  )
}

// ── Network rent (prepaid ticket-MBR pool) ───────────────────────────────────

function RentScreen({ address, signer }: { address: string; signer: Signer }) {
  const [pool, setPool] = useState<MbrPoolState | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [amount, setAmount] = useState('')
  const [busy, setBusy] = useState<'withdraw' | 'close' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [lastTxid, setLastTxid] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoadError(null)
    try {
      const p = await readMbrPool(address)
      setPool(p)
      return p
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Failed to read MBR pool')
      return null
    }
  }, [address])

  useEffect(() => {
    void refresh()
    const id = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return
      void refresh()
    }, 4_000)
    return () => window.clearInterval(id)
  }, [refresh])

  const deposited = pool?.depositedMicroalgos ?? 0n
  const available = pool?.availableMicroalgos ?? 0n
  const openTickets = pool?.openTickets ?? 0n
  const ticketMbr = pool?.ticketMbrMicroalgos ?? 0n
  const slots = ticketMbr > 0n ? deposited / ticketMbr : 0n

  const numericAmount = Number.parseFloat(amount)
  const amountValid = Number.isFinite(numericAmount) && numericAmount > 0
  const amountMicroalgos = amountValid ? BigInt(Math.round(numericAmount * 1_000_000)) : 0n
  const amountWithinAvailable = amountMicroalgos > 0n && amountMicroalgos <= available
  const canWithdraw = busy === null && amountValid && amountWithinAvailable
  const canClose = busy === null && pool !== null && deposited > 0n && openTickets === 0n

  const setMax = () => {
    if (available === 0n) return
    setAmount(formatAlgo(available, 6))
  }

  const withdraw = useCallback(async () => {
    if (!canWithdraw) return
    setError(null)
    setLastTxid(null)
    setBusy('withdraw')
    try {
      const txid = await withdrawMbrDeposit(signer, address, amountMicroalgos)
      setLastTxid(txid)
      setAmount('')
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Withdraw failed')
    } finally {
      setBusy(null)
    }
  }, [canWithdraw, signer, address, amountMicroalgos, refresh])

  const close = useCallback(async () => {
    if (!canClose) return
    setError(null)
    setLastTxid(null)
    setBusy('close')
    try {
      const txid = await closeMbrDeposit(signer, address)
      // Once the SDK's wallet has seen the MBR deposit it skips the opt-in read
      // before each reserve, so after the close every node would refuse the
      // next one. A fresh Client reads it again. Not on a failed close: a
      // restart ends the watches of a turn in flight, and the SDK rechecks the
      // deposit on the first refusal if a failed close landed after all.
      restartZsClient()
      setLastTxid(txid)
      setAmount('')
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Close failed')
    } finally {
      setBusy(null)
    }
  }, [canClose, signer, address, refresh])

  const inlineError =
    error ??
    loadError ??
    (amount && !amountValid
      ? 'Enter a valid amount'
      : amount && amountValid && !amountWithinAvailable
        ? 'Amount exceeds available'
        : null)

  return (
    <div className="flex flex-col gap-4">
      <p className="-mt-1 text-sm leading-snug text-muted-foreground">
        A one-time ALGO deposit backs the on-chain rent for your in-flight messages, so each message
        carries no extra fee. It is fully recoverable.
      </p>

      <dl className="grid grid-cols-3 gap-4 rounded-2xl border border-border bg-muted/50 px-4 py-3.5">
        <RentStat label="Deposited" value={formatAlgo(deposited, 4)} />
        <RentStat label="In use" value={`${openTickets.toString()} / ${slots.toString()}`} />
        <RentStat label="Available" value={formatAlgo(available, 4)} />
      </dl>

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <Label htmlFor="rent-withdraw-amount" className="text-xs">
            Withdraw (ALGO)
          </Label>
          <button
            type="button"
            onClick={setMax}
            disabled={busy !== null || available === 0n}
            className="font-mono text-[10.5px] tracking-widest text-muted-foreground uppercase hover:text-foreground disabled:opacity-50"
          >
            Max {formatAlgo(available, 4)}
          </button>
        </div>
        <div className="flex items-stretch gap-2.5">
          <Input
            id="rent-withdraw-amount"
            type="text"
            inputMode="decimal"
            placeholder="0.0000"
            value={amount}
            onChange={(e) => {
              const v = e.target.value
              if (v === '' || /^\d*\.?\d*$/.test(v)) setAmount(v)
            }}
            disabled={busy !== null}
            className="flex-1 rounded-full"
          />
          <Button
            type="button"
            variant="outline"
            className="rounded-full"
            onClick={() => void withdraw()}
            disabled={!canWithdraw}
          >
            {busy === 'withdraw' ? 'Withdrawing…' : 'Withdraw'}
          </Button>
        </div>
      </div>

      <Button
        type="button"
        variant="outline"
        onClick={() => void close()}
        disabled={!canClose}
        className="w-full rounded-full"
      >
        {busy === 'close' ? 'Closing…' : 'Close pool & refund all'}
      </Button>
      {pool !== null && openTickets > 0n ? (
        <p className="text-[11px] text-muted-foreground">
          Closing is available once no messages are in flight.
        </p>
      ) : null}

      {inlineError ? (
        <p className="text-xs text-destructive wrap-break-word">{inlineError}</p>
      ) : null}
      {lastTxid ? (
        <p className="text-xs text-muted-foreground wrap-break-word">
          Done. txid:{' '}
          <a
            href={explorerTxUrl(lastTxid)}
            target="_blank"
            rel="noopener noreferrer"
            className="font-mono text-foreground underline-offset-2 hover:underline"
          >
            {lastTxid}
          </a>
        </p>
      ) : null}
    </div>
  )
}

function RentStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="font-mono text-[9.5px] tracking-[0.14em] text-muted-foreground uppercase">
        {label}
      </dt>
      <dd className="font-mono text-[13.5px] font-semibold tabular-nums text-foreground">
        {value}
      </dd>
    </div>
  )
}

function formatCentsWithCommas(cents: number): string {
  const safe = Math.max(0, Math.round(cents))
  const whole = Math.floor(safe / 100)
  const frac = safe % 100
  const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${wholeStr}.${frac.toString().padStart(2, '0')}`
}
