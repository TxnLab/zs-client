/**
 * Right-pane content for each phase of the onboarding "Fund your account" flow:
 * the lane picker, the two funding lanes (card / crypto), and the
 * converting / funded states. Presentation is the design-system grammar
 * from /recover; the funding LOGIC is reused from src/funding/* (Unifold
 * onramp, balance-driven success).
 *
 * The screen bodies themselves (lane cards, card / crypto / converting / funded)
 * are the shared, context-free components in src/funding/funding-screens — the
 * same ones the recurring "Balance & funds" modal composes, so the two surfaces
 * stay pixel-identical. This file supplies the onboarding-specific wrapping:
 * the back-chevron headers and the context wiring.
 */
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  Coins,
  CreditCard,
  Info,
  Sparkles,
} from 'lucide-react'

import { Button } from '@/components/ui/button'
import { getLastSeenAlgoUSDPrice } from '../funding/algo-price'
import {
  formatAlgo,
  formatDepositShortfall,
  formatUsdcAmount,
  formatUsdcShortfall,
} from '../funding/balances'
import { SUCCESS_NOTE } from '../funding/deposit-source'
import { DEPOSIT_LANE_MIN_MICROALGOS } from '../funding/funding-floor'
import { deriveBalanceSplit } from '../funding/spendable'
import {
  ConvertingContent,
  CryptoLaneContent,
  FundedContent,
  LaneCard,
  PrivacyNote,
  PrivateBadge,
  StepHeading,
  SuccessGlowMark,
  SwapUnavailableNotice,
  USDC_BASE_UNITS_PER_DOLLAR,
} from '../funding/funding-screens'
import { FreeTrialCard } from './free-trial-card'
import { OnboardingSpinner } from './onboarding-spinner'
import { useOnboarding } from './onboarding-context'
import { sponsorTrialOffered } from './use-sponsor-trial'

// Displayed deposit minimum ("5"). SOFT funnel guidance, not the enforced
// floor: deposits are permissionless, so nothing here can bounce a smaller
// send, and fund-what-it-can provisions any account clearing the much lower
// MIN_VIABLE_SETUP. The number is sized so the post-swap USDC clears the
// emergency reserve — a deposit at the old 3 netted ~$0.07, below the reserve,
// which is how the flow's own recommended path landed users at $0.00 spendable.
// Every miss below it is caught by the celebration's sub-reserve variant.
const MIN_ALGO_DISPLAY = formatAlgo(DEPOSIT_LANE_MIN_MICROALGOS)

function BackHeader({
  title,
  onBack,
  badge,
  icon: Icon,
}: {
  title: string
  onBack: () => void
  badge?: React.ReactNode
  icon?: typeof Coins
}) {
  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        onClick={onBack}
        aria-label="Back"
        className="-ml-1.5 grid size-7 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:outline-none"
      >
        <ChevronLeft className="size-5" />
      </button>
      {Icon ? <Icon className="size-[18px] text-(--zs-accent)" aria-hidden /> : null}
      <StepHeading>{title}</StepHeading>
      {badge}
    </div>
  )
}

// ── Picker ──────────────────────────────────────────────────────────────────

function PickerStep() {
  const { selectLane, cardLaneEnabled, showCardLane, balances } = useOnboarding()
  // Offer the sponsored free trial to any un-provisioned mainnet account (not
  // yet opted into USDC) — a brand-new one, or a returning passkey that never
  // funded. Once provisioned the trial completes onboarding, so this only shows
  // while the account still can't pay for its own setup.
  const showTrial = sponsorTrialOffered(balances)
  // With the card lane gone (static build) and no trial on offer, there is one
  // lane and nothing to choose between — the sub-line drops rather than asking
  // for a decision the screen doesn't present. The heading still carries the
  // instruction on its own.
  const sub = showTrial
    ? 'Try it free, or add your own funds.'
    : showCardLane
      ? 'Choose how you’d like to add money.'
      : null
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1.5">
        <StepHeading>{showTrial ? 'Get started' : 'Add funds to start chatting'}</StepHeading>
        {sub ? <p className="text-sm leading-snug text-muted-foreground">{sub}</p> : null}
      </div>
      {showTrial ? <FreeTrialCard /> : null}
      <div className="flex flex-col gap-3">
        {showCardLane ? (
          <LaneCard
            icon={CreditCard}
            title="Pay with card or crypto"
            sub="Card, Apple Pay, Google Pay, Cash App — or crypto from other chains and exchanges. Via an independent third party."
            disabled={!cardLaneEnabled}
            comingSoon={!cardLaneEnabled}
            onClick={() => selectLane('card')}
          />
        ) : null}
        <LaneCard
          icon={Coins}
          iconAccent
          // ALGO-only here, unlike the balance modal's dual-asset title: this
          // account is brand new and not opted into USDC, so an asset transfer
          // to it would bounce, and the opt-in it needs first costs ALGO
          // (MIN_VIABLE_SETUP_MICROALGOS, src/funding/funding-floor.ts). Naming the
          // asset still does the disambiguating work the title was for: an
          // ALGO-holder must not click the card lane's broader "crypto", which
          // dead-ends for Algorand-native sends.
          title="Send ALGO"
          // Nudge up 1px: items-center against the larger 15px title centers
          // the badge to the text line box, which makes it sit visually low.
          badge={<PrivateBadge className="-translate-y-px" />}
          accent
          sub="Straight from any Algorand wallet — nothing personal ever leaves your device."
          onClick={() => selectLane('crypto')}
        />
      </div>
      {/* Carried over from the retired card-amount screen: the card lane now
          opens Unifold on the click above, so this is the app's last word
          before a third party takes the screen. */}
      {showCardLane ? <PrivacyNote /> : null}
    </div>
  )
}

// ── Crypto lane (ALGO deposit address) ───────────────────────────────────────

// Shared shell for step 2's two shortfall lines. Replaces the "Watching…" line,
// keeping its icon+line grammar but recolored to carry the shortfall. A STATIC
// amber alert glyph, not a recolored spinner (we don't tint spinners elsewhere,
// and this is a your-move state, not a system-working one). The "Received…"
// clause is caution amber; the amount still needed is foreground so it reads at
// a glance; everything else stays muted. Still watched: a top-up resolves it in
// place. One shell for both so the pre- and post-provisioning asks can't drift
// apart visually — they are the same state in different currencies.
function ShortfallStatus({ testId, children }: { testId: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2.5 text-[13px] text-muted-foreground">
      <AlertCircle
        className="mt-px size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
        aria-hidden
      />
      <span data-testid={testId}>{children}</span>
    </div>
  )
}

function CryptoLaneStep() {
  const { back, address, shortDeposit, reserveShortfall, swapUnavailable } = useOnboarding()
  const parts = shortDeposit
    ? formatDepositShortfall(shortDeposit.receivedMicroalgos, DEPOSIT_LANE_MIN_MICROALGOS)
    : null
  return (
    <div className="flex flex-col gap-5">
      <BackHeader title="Send ALGO" onBack={back} icon={Coins} badge={<PrivateBadge />} />
      <CryptoLaneContent
        address={address}
        qrDescription="Scan this QR code to send ALGO to your account."
        intro={
          // The minimum rides below the instruction, not in it: leading with
          // "at least 5 ALGO" anchors deposits at the stated number, which is a
          // guidance floor rather than a suggested amount. Accent icon + muted
          // small text is the established callout grammar (see the Lock privacy
          // footer) — noticeable in a scan without shouting.
          <>
            Send ALGO from any wallet to this Algorand address. It arrives in your balance as
            dollars, automatically.
            <span className="mt-2.5 flex items-center gap-1.5 text-xs">
              <Info className="size-3.5 shrink-0 text-(--zs-accent)" aria-hidden />
              Minimum: {MIN_ALGO_DISPLAY} ALGO
            </span>
          </>
        }
        status={
          // Three replacements for the "Watching…" line, mutually exclusive by
          // balance band: a sub-minimum deposit is never on the swap path, and
          // the two shortfalls sit on opposite sides of the provisioning
          // boundary (one requires !usdcOptedIn, the other requires USDC). The
          // swap notice is checked first regardless: it describes a system state
          // the user can't fix by topping up, and it's the one that replaces a
          // suppressed screen.
          swapUnavailable ? (
            <SwapUnavailableNotice availability={swapUnavailable} />
          ) : parts ? (
            <ShortfallStatus testId="onboarding-short-deposit">
              <span className="text-amber-700 dark:text-amber-300">
                Received {parts.received} ALGO.
              </span>{' '}
              Send <span className="text-foreground">{parts.remaining}</span> more to reach the{' '}
              <span className="text-foreground">{parts.minimum} ALGO</span> minimum.
            </ShortfallStatus>
          ) : reserveShortfall ? (
            // The rare catch-all (trial escape hatch / price crash — see the
            // context). Past the swap boundary the ALGO figure is spent and
            // gone, so this states the same shape in dollars. The ask is
            // ceil-rounded to the cent — a truncated one would leave the account
            // still at $0.00 spendable after doing exactly what it was told.
            <ShortfallStatus testId="onboarding-reserve-shortfall">
              <span className="text-amber-700 dark:text-amber-300">
                Your ALGO arrived as {formatUsdcAmount(reserveShortfall.receivedMicroUsdc)}
              </span>{' '}
              — add{' '}
              <span className="text-foreground">
                {formatUsdcShortfall(reserveShortfall.shortfallMicroUsdc)}
              </span>{' '}
              more to start spending.
            </ShortfallStatus>
          ) : undefined
        }
      />
    </div>
  )
}

// ── Converting ───────────────────────────────────────────────────────────────

function ConvertingStep() {
  const { convertingStalled, showDepositAddress } = useOnboarding()
  return <ConvertingContent stalled={convertingStalled} onShowAddress={showDepositAddress} />
}

// ── Funded ───────────────────────────────────────────────────────────────────

// Reached only when SPENDABLE > 0, so it is the flow's single success screen —
// there is no sub-reserve variant to branch to. A deposit that nets less than
// the emergency reserve never gets here; it stays on step 2, which owns every
// shortfall.
//
// The count-up animates to LANDED, not spendable. It answers "did my money
// arrive"; counting up to spendable would manufacture the where's-my-dime
// question and force a breakdown table onto a first-run screen. The canonical
// ledger lives in the profile menu and the Balance & funds modal — this screen
// hands off with one quiet line.
function FundedStep() {
  const { balances, depositSource, startChatting } = useOnboarding()
  const raw = balances?.usdcBaseUnits ?? 0n
  const dollars = Number(raw) / USDC_BASE_UNITS_PER_DOLLAR
  const { spendable, reserved } = deriveBalanceSplit(raw, getLastSeenAlgoUSDPrice())

  return (
    <FundedContent
      dollars={dollars}
      title="You’re funded"
      // Same copy table the Balance & funds modal uses. This used to hardcode
      // the ALGO sentence, which the crypto lane's direct-USDC path and the
      // card on-ramp both made false.
      note={SUCCESS_NOTE[depositSource]}
      // Reconciles the hero (which counted up to what LANDED) against the number
      // every gate actually reads, so "where did the other $0.10 go" is answered
      // here rather than only in Balance & funds. Separator matches the profile
      // menu's balance line.
      detail={
        <>
          {formatUsdcAmount(spendable)} to spend{' '}
          <span aria-hidden className="opacity-55">
            ·
          </span>{' '}
          {formatUsdcAmount(reserved)} reserved for network fees
        </>
      }
      actionLabel="Start chatting"
      actionIcon={<ChevronRight data-icon="inline-end" />}
      onAction={startChatting}
      balanceTestId="onboarding-funded-balance"
      detailTestId="onboarding-funded-detail"
      actionTestId="onboarding-start-chatting"
    />
  )
}

// ── Trial: setting up ────────────────────────────────────────────────────────

function TrialSetupStep() {
  // Mirrors ConvertingContent (src/funding/funding-screens) so the two loading
  // screens read as one grammar: fill the pane and vertically center, size-8
  // spinner, heading + note grouped in a gap-2 stack.
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-4 py-6 text-center">
      <OnboardingSpinner className="size-8" aria-label="Setting up your account" />
      <div className="flex flex-col gap-2">
        <StepHeading>Setting up your account</StepHeading>
        <p className="max-w-[300px] text-sm leading-snug text-muted-foreground">
          We&rsquo;re provisioning your account so you can chat on free models — this only takes a
          few seconds.
        </p>
      </div>
    </div>
  )
}

// ── Trial: ready ─────────────────────────────────────────────────────────────

// Decorative burst around the sparkle — 3 radiating rings + a 12-dot particle
// spray. Centered on the mark, purely celebratory, and hidden entirely under
// prefers-reduced-motion (see the zs-as-* rules in styles.css). The particle
// vectors are computed here (evenly spaced around the circle, staggered) so the
// spray reads as an outward explosion rather than a uniform ring.
const TRIAL_PARTICLES = Array.from({ length: 12 }, (_, i) => {
  const ang = (i / 12) * Math.PI * 2 + 0.35
  const dist = 50 + (i % 3) * 11
  const size = i % 2 === 0 ? 5 : 3.5
  return {
    size,
    dx: `${(Math.cos(ang) * dist).toFixed(1)}px`,
    dy: `${(Math.sin(ang) * dist).toFixed(1)}px`,
    delay: `${(0.24 + (i % 4) * 0.05).toFixed(2)}s`,
  }
})

function TrialReadyStep() {
  const { startChatting } = useOnboarding()
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-5 text-center">
      <SuccessGlowMark>
        {/* Flourish: rings + particle burst, centered on the sparkle. */}
        {[0.22, 0.42, 0.62].map((delay) => (
          <span
            key={delay}
            aria-hidden
            className="zs-as-ring absolute top-1/2 left-1/2 size-16 rounded-full border-[1.5px] border-(--zs-accent)"
            style={{ animationDelay: `${delay}s` }}
          />
        ))}
        <div aria-hidden className="pointer-events-none absolute inset-0 z-1">
          {TRIAL_PARTICLES.map((p, i) => (
            <span
              key={i}
              className="zs-as-particle absolute top-1/2 left-1/2 rounded-full bg-(--zs-accent)"
              style={{
                width: p.size,
                height: p.size,
                boxShadow: '0 0 6px var(--zs-glow)',
                ['--dx' as string]: p.dx,
                ['--dy' as string]: p.dy,
                animationDelay: p.delay,
              }}
            />
          ))}
        </div>
        <span className="zs-fund-disc relative z-1 grid place-items-center">
          <Sparkles className="size-8 text-(--zs-accent)" aria-hidden />
        </span>
      </SuccessGlowMark>

      <div className="flex flex-col items-center gap-1.5">
        <StepHeading>You&rsquo;re all set</StepHeading>
        <p className="mt-1 max-w-[320px] text-sm leading-snug text-muted-foreground">
          Start chatting on free models right now. Add funds anytime to unlock paid models.
        </p>
      </div>
      <Button
        type="button"
        size="lg"
        className="rounded-full"
        onClick={startChatting}
        data-testid="trial-start-chatting"
      >
        Start chatting
        <ChevronRight data-icon="inline-end" />
      </Button>
    </div>
  )
}

// ── Switchboard ──────────────────────────────────────────────────────────────

export function OnboardingStepContent() {
  const { phase } = useOnboarding()
  switch (phase) {
    case 'picker':
      return <PickerStep />
    case 'card':
      // The card lane has no screen of its own: OnboardingModal opens Unifold's
      // modal over this one and closes ours while it's up. Keeping the picker
      // here means the dialog animates out — and comes back on dismissal —
      // showing the screen the user actually chose from.
      return <PickerStep />
    case 'crypto':
      return <CryptoLaneStep />
    case 'converting':
      return <ConvertingStep />
    case 'funded':
      return <FundedStep />
    case 'trial-setup':
      return <TrialSetupStep />
    case 'trial-ready':
      return <TrialReadyStep />
  }
}
