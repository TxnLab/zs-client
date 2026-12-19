/**
 * Shared, context-free funding screens — the visual grammar common to the
 * first-run onboarding flow (src/onboarding) and the recurring "Balance & funds"
 * modal (src/chat/balance-funds-modal). Extracting them keeps the two surfaces
 * pixel-identical on their shared elements: the lane cards + PRIVATE badge, the
 * crypto address screen, and the converting / funded states. Both shells wire
 * their card lane to Unifold; only the shell-side launch plumbing differs.
 * Each screen is prop-driven (no onboarding-context coupling), so either shell
 * can compose its own header + navigation around it.
 *
 * The funding logic (Unifold onramp, count-up) is reused from src/funding/* and
 * ./use-count-up.
 */
import { useState } from 'react'
import { AlertCircle, Check, ChevronRight, Coins, Copy, Lock, QrCode } from 'lucide-react'

import { cn } from '@/lib/utils'
import { QrCanvas } from '@/components/qr-canvas'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

import { useCountUp } from '../onboarding/use-count-up'
import { OnboardingSpinner } from '../onboarding/onboarding-spinner'
import type { SwapUnavailable } from './autoswap-bus'

// Brand-accent border used to nudge the privacy-aligned crypto lane. Uses the
// brighter --zs-accent (so it reads in dark mode too) at a bold-but-not-loud
// opacity.
const ACCENT_BORDER = 'border-[color-mix(in_srgb,var(--zs-accent)_60%,transparent)]'

// `text-balance` is a no-op on the single-line headings (most of them) and
// stops the multi-line ones stranding a one-word last line — "Setup complete —
// you're on free / models" at 22px bold reads as a mistake.
export function StepHeading({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="font-heading text-[22px] leading-tight font-bold tracking-tight text-balance">
      {children}
    </h3>
  )
}

// Shared glow mark for the two success payoffs (funded check-disc / trial
// sparkle): a centered 140px glow-bloom behind whatever mark the caller supplies.
// Keeping it here — beside FundedContent — locks the funded and "all set" screens
// to the same core motion (zs-fund-bloom on the glow, zs-fund-pop on the mark).
export function SuccessGlowMark({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative grid place-items-center">
      <span
        aria-hidden
        className="zs-fund-glow absolute size-35 rounded-full bg-(--zs-glow-faint) blur-2xl"
      />
      {children}
    </div>
  )
}

// Matches the sidebar TESTNET NetworkBadge (Figtree, not mono) so the two
// in-app accent pills read as the same family.
export function PrivateBadge({ className }: { className?: string }) {
  return (
    <Badge
      variant="outline"
      // leading-none: arbitrary text-[0.625rem] sets only font-size, so the
      // inherited line-height varies by parent context and shifts the glyph off
      // center (fine in the lane header, high in the picker card). Pinning the
      // line-height centers it consistently — and stays correct if we revert to
      // font-mono.
      className={cn(
        'border-(--zs-accent)/40 bg-(--zs-accent)/10 text-[0.625rem] leading-none tracking-wide text-(--zs-accent) uppercase',
        className,
      )}
    >
      Private
    </Badge>
  )
}

// ── Lane card ─────────────────────────────────────────────────────────────────

export function LaneCard({
  icon: Icon,
  iconAccent = false,
  title,
  sub,
  badge,
  accent = false,
  disabled = false,
  comingSoon = false,
  // A chevron on a card that cannot be pressed promises a screen behind it.
  // Every funding lane has one, so it stays the default; the sync flow's
  // disabled folder card is the first caller that must not show one.
  chevron = true,
  onClick,
}: {
  icon: typeof Coins
  iconAccent?: boolean
  title: string
  sub: string
  badge?: React.ReactNode
  accent?: boolean
  disabled?: boolean
  comingSoon?: boolean
  chevron?: boolean
  onClick?: () => void
}) {
  return (
    <button
      type="button"
      onClick={disabled ? undefined : onClick}
      disabled={disabled}
      className={cn(
        'group flex items-center gap-3.5 rounded-2xl border bg-muted px-4 py-3.75 text-left transition-all',
        accent ? ACCENT_BORDER : 'border-border',
        disabled && 'cursor-not-allowed opacity-55',
        !disabled &&
          'hover:-translate-y-px focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:outline-none',
        // Hover brightens the border in each card's own register: the crypto
        // lane stays cyan (going bolder, not gray), the card lane lifts to a
        // brighter neutral.
        !disabled &&
          (accent
            ? 'hover:border-[color-mix(in_srgb,var(--zs-accent)_85%,transparent)]'
            : 'hover:border-foreground/20'),
      )}
    >
      <Icon
        className={cn('size-5.5 shrink-0', iconAccent ? 'text-(--zs-accent)' : 'text-foreground')}
        aria-hidden
      />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-center gap-2 text-[15px] font-semibold text-foreground">
          {title}
          {badge}
          {comingSoon ? (
            <span className="rounded-full border border-border px-1.5 py-0.5 font-mono text-[10px] font-medium tracking-[0.08em] text-muted-foreground uppercase">
              Coming soon
            </span>
          ) : null}
        </span>
        <span className="text-[13px] leading-snug text-muted-foreground">{sub}</span>
      </span>
      {chevron ? (
        <ChevronRight className="size-5 shrink-0 text-muted-foreground" aria-hidden />
      ) : null}
    </button>
  )
}

// ── Privacy reassurance ──────────────────────────────────────────────────────

/**
 * The line that sits under a lane choice, immediately before the user hands off
 * to a third party. Lives beside the lane cards rather than on a lane's own
 * screen because the card lane no longer HAS a screen — picking it opens
 * Unifold's modal directly, so this is the last thing the app says first.
 */
export function PrivacyNote() {
  return (
    <p className="flex items-center justify-center gap-1.5 font-mono text-[11px] tracking-[0.02em] text-muted-foreground">
      <Lock className="size-3.5 text-(--zs-accent)" aria-hidden />
      ZeroSignal never asks for, stores, or sees your personal info
    </p>
  )
}

// ── Crypto lane (ALGO / USDC deposit address) ────────────────────────────────

export function CryptoLaneContent({
  address,
  intro,
  qrDescription,
  status,
}: {
  address: string | null
  /** Lead paragraph — onboarding is ALGO-only; the balance modal names both
   * assets ("Send ALGO or USDC…"). */
  intro: React.ReactNode
  /** Screen-reader description for the deposit QR dialog. Defaults to the
   * dual-asset line the balance modal wants; onboarding overrides it to
   * ALGO-only for the same reason its `intro` is. */
  qrDescription?: string
  /** Replaces the default "Watching for your deposit…" status line — onboarding
   * swaps in the sub-minimum shortfall line (an amber-arc spinner + colored
   * message) when a deposit lands short. Still a watching state: a top-up
   * resolves it in place. Omitted (the balance modal) ⇒ the default line. */
  status?: React.ReactNode
}) {
  const [copied, setCopied] = useState(false)
  const [qrOpen, setQrOpen] = useState(false)

  const onCopy = async () => {
    if (!address) return
    try {
      await navigator.clipboard.writeText(address)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard may be unavailable; best-effort.
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <p className="-mt-2 text-sm leading-snug text-muted-foreground">{intro}</p>

      <p className="select-text rounded-2xl border border-border bg-muted/50 px-4 py-3 font-mono text-[12px] leading-relaxed break-all text-foreground">
        {address ?? '—'}
      </p>

      <div className="flex flex-wrap items-center gap-2.5">
        <Button
          type="button"
          variant="outline"
          className="rounded-full"
          onClick={() => void onCopy()}
        >
          {copied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}
          {copied ? 'Copied' : 'Copy address'}
        </Button>
        <Button
          type="button"
          variant="outline"
          className="rounded-full"
          onClick={() => setQrOpen(true)}
        >
          <QrCode data-icon="inline-start" />
          QR
        </Button>
      </div>

      {status ?? (
        <div className="flex items-center gap-2.5 text-[13px] text-muted-foreground">
          <OnboardingSpinner className="size-3.5" aria-label="Watching for your deposit" />
          Watching for your deposit…
        </div>
      )}

      {address ? (
        <AddressQrDialog
          address={address}
          description={qrDescription}
          open={qrOpen}
          onOpenChange={setQrOpen}
        />
      ) : null}
    </div>
  )
}

/**
 * Fills {@link CryptoLaneContent}'s `status` slot when ALGO→USDC conversion is
 * off (see `getSwapAvailability` in ./autoswap-bus): the "Converting to dollars"
 * screen is suppressed and this replaces it, since `converting` is derived from
 * BALANCE, not from swap success — left alone it asserts progress that will
 * never happen.
 *
 * Same grammar as the sub-minimum shortfall line: a STATIC amber alert glyph
 * (not a tinted spinner — this is a your-move state, not a system-working one),
 * the diagnosis in caution amber, and the one word that carries the fix in
 * foreground. Naming USDC needs no ordering caveat: this only renders once ALGO
 * has landed and the opt-in poller has provisioned the account, so a USDC send
 * can't bounce.
 *
 * Switches on `reason` so a future availability variant adds a case here and
 * nothing else moves.
 */
export function SwapUnavailableNotice({ availability }: { availability: SwapUnavailable }) {
  return (
    <div className="flex items-start gap-2.5 text-[13px] text-muted-foreground">
      <AlertCircle
        className="mt-px size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
        aria-hidden
      />
      <span data-testid="swap-unavailable">{swapUnavailableMessage(availability)}</span>
    </div>
  )
}

/**
 * Finality lives in the FIRST clause, which is the amber one — that is the only
 * thing separating the two states, since glyph and layout are identical.
 * Rejected states a present-tense impossibility; stalled states an unfinished
 * attempt plus the ongoing retry. The fix clause opens with "Or" rather than an
 * imperative, so USDC reads as the faster option rather than the only one —
 * rejected keeps "Send … instead", because there it IS the only one.
 */
function swapUnavailableMessage(availability: SwapUnavailable): React.ReactNode {
  switch (availability.reason) {
    case 'router-rejected':
      return (
        <>
          <span className="text-amber-700 dark:text-amber-300">
            ALGO isn&rsquo;t converting right now.
          </span>{' '}
          Send <span className="text-foreground">USDC</span> to this address instead — it lands as
          dollars, no conversion needed.
        </>
      )
    case 'stalled':
      return (
        <>
          <span className="text-amber-700 dark:text-amber-300">
            Your ALGO landed but hasn&rsquo;t converted yet — we&rsquo;re still trying.
          </span>{' '}
          Or send <span className="text-foreground">USDC</span> to this address and it lands as
          dollars, no conversion needed.
        </>
      )
  }
}

export function AddressQrDialog({
  address,
  description = 'Scan this QR code to send ALGO or USDC to your account.',
  open,
  onOpenChange,
}: {
  address: string
  /** Screen-reader only. Defaults to the dual-asset line; a surface whose
   * account cannot receive USDC yet (onboarding) passes an ALGO-only one. */
  description?: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xs">
        <DialogHeader>
          <DialogTitle>Deposit address</DialogTitle>
          <DialogDescription className="sr-only">{description}</DialogDescription>
        </DialogHeader>
        <div className="flex justify-center">
          <QrCanvas value={address} label="Deposit address QR code" />
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ── Converting ───────────────────────────────────────────────────────────────

/**
 * "Converting to dollars", and its stalled twin.
 *
 * The stalled state transitions IN PLACE — same centered column, same box, so
 * converting↔stalled reads as a swap rather than a re-render. The phase wrapper
 * must not remount for it (its `key={phase}` + `rx-phase-rise` remount is right
 * for a screen change, wrong for a state change within one screen); the two
 * inner `key`s below are what replay the entrance.
 *
 * The mark goes from spinner to a STATIC glyph deliberately: a spinner means
 * system-working, and this is a still-waiting / your-move state. This codebase
 * does not tint spinners.
 */
export function ConvertingContent({
  stalled = false,
  onShowAddress,
}: {
  /** The forward swap has failed repeatedly (see `SwapAvailability`). Not
   * terminal — it clears itself the moment a retry lands. */
  stalled?: boolean
  /** Route to the deposit address, so the user can take the faster USDC path
   * instead of waiting on the conversion. */
  onShowAddress?: () => void
}) {
  return (
    <div
      className="flex flex-1 flex-col items-center justify-center gap-4 py-6 text-center"
      data-testid={stalled ? 'converting-stalled' : 'converting'}
    >
      {stalled ? (
        <AlertCircle
          key="stalled-mark"
          className="zs-swap-mark-in size-8 text-amber-600 dark:text-amber-400"
          aria-hidden
        />
      ) : (
        <OnboardingSpinner key="converting-mark" className="size-8" aria-label="Converting" />
      )}
      <div
        key={stalled ? 'stalled-body' : 'converting-body'}
        className="zs-swap-body-in flex flex-col gap-2"
      >
        <StepHeading>
          {stalled ? 'This is taking longer than expected' : 'Converting to dollars'}
        </StepHeading>
        <p className="max-w-82.5 text-sm leading-snug text-muted-foreground">
          {stalled ? (
            <>
              Your ALGO arrived safely but hasn&rsquo;t converted yet. We&rsquo;ll keep trying
              automatically — or send USDC instead and it lands as dollars right away.
            </>
          ) : (
            <>
              Your deposit landed — swapping to USDC now. This takes a few seconds; you don&rsquo;t
              need to do anything.
            </>
          )}
        </p>
      </div>
      {stalled && onShowAddress ? (
        <Button
          type="button"
          variant="outline"
          size="lg"
          className="zs-swap-body-in mt-1 rounded-full"
          onClick={onShowAddress}
          data-testid="converting-stalled-address"
        >
          Show deposit address
          <ChevronRight data-icon="inline-end" />
        </Button>
      ) : null}
    </div>
  )
}

// ── Funded / success ─────────────────────────────────────────────────────────

// USDC has 6 decimals — base units → dollars.
export const USDC_BASE_UNITS_PER_DOLLAR = 1_000_000

// Dollars → "$1,234.56" with thousands separators (the deposit badge; verified
// to fit large amounts like +$25,000.00).
function formatDollarsWithCommas(dollars: number): string {
  const cents = Math.max(0, Math.round(dollars * 100))
  const whole = Math.floor(cents / 100)
  const frac = cents % 100
  const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `$${wholeStr}.${frac.toString().padStart(2, '0')}`
}

export function FundedContent({
  dollars,
  fromDollars,
  deltaDollars,
  title,
  note,
  detail,
  actionLabel,
  onAction,
  actionIcon,
  actionClassName,
  balanceTestId,
  detailTestId,
  actionTestId,
}: {
  dollars: number
  /** When set, the balance counts up from here (a top-up: $17.72 → $42.72)
   * rather than from $0 (a first fund). */
  fromDollars?: number
  /** When set (> 0), a green "+$X.XX" pill rises in beside the balance, showing
   * the amount just deposited — the recurring Balance & funds success screen
   * only. Onboarding's first-fund omits it. */
  deltaDollars?: number
  title: React.ReactNode
  note: React.ReactNode
  /** A quieter second line under `note`, for a figure that supports the note
   * rather than restating it — the onboarding celebration's
   * "$X to spend · $Y reserved for network fees". Rail-description register
   * (12.5px at the full muted token): subordinate by SIZE, not by fading the
   * token, so it stays legible. */
  detail?: React.ReactNode
  actionLabel: React.ReactNode
  onAction: () => void
  actionIcon?: React.ReactNode
  /** Extra classes for the action button — e.g. a short label like "Done" wants
   * generous horizontal padding to balance the layout under the check disc. */
  actionClassName?: string
  balanceTestId?: string
  detailTestId?: string
  actionTestId?: string
}) {
  const balRef = useCountUp(dollars, {
    from: fromDollars,
    durationMs: 900,
    format: formatDollarsWithCommas,
  })
  const showBadge = typeof deltaDollars === 'number' && deltaDollars > 0

  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-5 py-4 text-center">
      <SuccessGlowMark>
        <span className="zs-fund-disc grid size-16 place-items-center rounded-full bg-primary">
          <svg viewBox="0 0 24 24" className="size-8" fill="none" aria-hidden>
            <path
              d="M4 12 9 17 20 6"
              className="zs-fund-check"
              stroke="var(--primary-foreground)"
              strokeWidth={2.5}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      </SuccessGlowMark>

      <div className="flex flex-col items-center gap-1.5">
        <StepHeading>{title}</StepHeading>
        <div className="flex items-center justify-center gap-2.5">
          <span
            ref={balRef}
            data-testid={balanceTestId}
            className="font-heading text-[40px] leading-none font-bold tracking-tight tabular-nums"
          >
            {formatDollarsWithCommas(dollars)}
          </span>
          {showBadge ? (
            <span className="zs-deposit-badge inline-flex items-center rounded-full border px-2.5 py-1 font-mono text-[12.5px] font-semibold tracking-[0.01em]">
              +{formatDollarsWithCommas(deltaDollars)}
            </span>
          ) : null}
        </div>
        {/* `text-pretty` on both body lines for the same reason the heading
            balances: these sentences end in "…paid models." / "…network fees",
            and a stranded last word reads as a layout bug on a payoff screen. */}
        <p className="mt-1 max-w-[320px] text-sm leading-snug text-pretty text-muted-foreground">
          {note}
        </p>
        {detail ? (
          <p
            data-testid={detailTestId}
            className="max-w-[320px] text-[12.5px] leading-normal text-pretty text-muted-foreground"
          >
            {detail}
          </p>
        ) : null}
      </div>

      <Button
        type="button"
        size="lg"
        className={cn('rounded-full', actionClassName)}
        onClick={onAction}
        data-testid={actionTestId}
      >
        {actionLabel}
        {actionIcon}
      </Button>
    </div>
  )
}
