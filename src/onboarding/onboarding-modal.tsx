/**
 * The first-run "Fund your account" modal: a roomy centered Dialog holding the
 * recovery-style rail + the active step's funding UI inline. Mirrors the
 * /recover two-pane layout, adjusted to a modal — desktop is rail + content;
 * below the modal's narrow breakpoint it collapses to a single column with a
 * top segmented meter (see OnboardingRail).
 *
 * Closing (Minimize / corner chevron / backdrop / Escape) collapses the modal,
 * leaving the composer's gate + "Add funds" peeking card as the way back in — it
 * never dismisses while unfunded. On the terminal funded screen the minimize
 * controls are hidden and any close finishes the flow (like "Start chatting").
 * The right pane's body grows to fill
 * the rail-driven height, so the modal keeps a constant height across the
 * unfunded steps (no re-center), and a content-heavy step would expand the
 * modal to fit. Mounted once at the chat layout level.
 */
import { useEffect, useState } from 'react'
import { ChevronDown } from 'lucide-react'

import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'

import { BodyPointerEventsGuard } from '../funding/onramp/body-pointer-events-guard'
import { UnifoldCard } from '../funding/onramp/unifold-card'
import { useOnboarding } from './onboarding-context'
import { OnboardingRail } from './onboarding-rail'
import { OnboardingStepContent } from './onboarding-steps'

export function OnboardingModal() {
  const {
    active,
    expanded,
    phase,
    railState,
    address,
    showCardLane,
    back,
    minimize,
    startChatting,
  } = useOnboarding()

  // The card lane has no screen of its own — Unifold's modal IS the screen (see
  // the mount below). Arm on entering the lane; `onFinished` disarms and returns
  // to the picker, so re-entering the lane arms it again.
  const [cardFlow, setCardFlow] = useState(false)
  const [cardError, setCardError] = useState<string | null>(null)
  useEffect(() => {
    if (phase !== 'card' || !address) return
    setCardError(null)
    setCardFlow(true)
  }, [phase, address])

  if (!active) return null

  // The funded success screen is terminal — there's nothing to minimize back
  // to (the account is funded, so no gate + no "Add funds" card), so its only
  // affordance is "Start chatting". Hide the minimize controls there and finish
  // the flow on any close.
  const isFunded = phase === 'funded'
  const stepNumber = Math.min(railState.active + 1, 3)
  // "Skip for now" lives only on the picker step, where an escape hatch reads
  // naturally. The deeper lane steps have a back chevron plus the header
  // "Minimize" (desktop) and corner chevron (mobile), so the footer is
  // redundant there — and dropping it recoups height on those taller steps.
  const showFooter = phase === 'picker'

  return (
    <>
      <Dialog
        // Stands down while Unifold owns the screen: its modal is portaled to
        // `<body>`, and the SDK carries its own copy of Radix (see
        // ../funding/onramp/body-pointer-events), so our focus scope never pauses
        // for theirs — it would pull focus back out of every field the user
        // clicks. `expanded` is untouched, so dismissing the SDK restores this.
        open={expanded && !cardFlow}
        // Unfunded: every close path (corner chevron / backdrop / Escape)
        // collapses to the composer's gate + "Add funds" card, never dismisses.
        // Funded: the success screen is terminal, so any close finishes the flow
        // like "Start chatting".
        onOpenChange={(next) => {
          if (next) return
          if (isFunded) startChatting()
          else minimize()
        }}
      >
        <DialogContent
          showCloseButton={false}
          data-testid="onboarding-dialog"
          // Single column until md (768px); the two-pane desktop layout would be
          // cramped below that. Below md the width is capped (~620px) so the
          // mobile layout doesn't stretch full-width across 640–767 — it keeps
          // roughly the width it has at 639px, with gutters. `block` overrides
          // Dialog's default `grid`; `sm:` override neutralizes Dialog's
          // `sm:max-w-md`.
          className="block max-w-[min(calc(100%-2rem),620px)] overflow-hidden rounded-2xl p-0 shadow-2xl sm:max-w-[min(calc(100%-2rem),620px)] md:max-w-185 xl:max-w-220"
        >
          {/* Inside the content on purpose — this rides the portalled subtree's
            unmount, which is the only thing that goes away when the dialog
            closes. See ../funding/onramp/body-pointer-events. */}
          <BodyPointerEventsGuard />
          <DialogTitle className="sr-only">Fund your account</DialogTitle>
          {/* Names only the lanes this build actually offers — the static build
            has no card on-ramp, and this is the one place a user is actively
            instructed toward a path, so a stale string here sends screen-reader
            users to a lane that isn't on the screen. */}
          <DialogDescription className="sr-only">
            {showCardLane
              ? 'Add funds to your account to start chatting. Pay with a card or send crypto.'
              : 'Add funds to your account to start chatting. Send crypto from any wallet.'}
          </DialogDescription>

          {/* Mobile-only corner control: a down chevron that collapses to the
            gated composer + card (the desktop header below carries the text
            "Minimize"; the header is hidden on mobile, so this is its stand-in
            there). Hidden on the terminal funded screen. */}
          {!isFunded ? (
            <button
              type="button"
              data-testid="onboarding-minimize-mobile"
              aria-label="Minimize"
              onClick={minimize}
              className="absolute top-3 right-3 z-20 hidden size-8 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:outline-none max-md:grid"
            >
              <ChevronDown className="size-5" aria-hidden />
            </button>
          ) : null}

          <div className="grid grid-cols-1 md:grid-cols-[262px_1fr] xl:grid-cols-[304px_1fr]">
            <OnboardingRail railState={railState} showCardLane={showCardLane} />

            {/* Below md there's no rail to normalize height, so the single-column
              modal jumped as step content changed. Pin a vh-based height on the
              content column (md+ stays rail-driven via grid stretch); the body's
              overflow-y-auto scrolls within on very small screens. Follow-up #8. */}
            <div className="flex min-w-0 flex-col max-md:h-[60vh]">
              {/* Content header: STEP N OF 3 eyebrow + "Minimize". Desktop only —
                the rail's top meter shows the step on mobile, and the corner
                chevron above is the mobile minimize control. pb gives a
                persistent gap to the scroll area (the body's own pt scrolls
                away). */}
              <div className="flex items-center justify-between px-6.5 pt-5.5 pb-4 xl:px-9 max-md:hidden">
                <span className="font-mono text-[11px] tracking-[0.18em] text-muted-foreground uppercase">
                  Step {stepNumber} of 3
                </span>
                {!isFunded ? (
                  <button
                    type="button"
                    data-testid="onboarding-minimize"
                    onClick={minimize}
                    className="-mr-1 inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:outline-none"
                  >
                    <ChevronDown className="size-4" aria-hidden />
                    Minimize
                  </button>
                ) : null}
              </div>

              {/* Body — grows to fill the pane (flex-1), which is sized by the
              taller rail. This pins the footer to the true bottom (no grid
              "stretch" gap below it) and keeps a constant height across the
              unfunded steps (the rail is constant), so the modal doesn't
              re-center. Long content scrolls within (min-h-0 enables that). pb
              owns the bottom gap for footer-less steps (the footer is now
              picker-only). */}
              <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6.5 pt-2 pb-6 md:pt-3 xl:px-9">
                <div key={phase} className="rx-phase-rise flex flex-1 flex-col">
                  <OnboardingStepContent />
                </div>
                {/* Card-lane failures that Unifold's own modal never got to show
                  (a chain read for the destination asset, a rejected session).
                  Surfaced back on the picker, where the user lands. */}
                {cardError ? (
                  <p className="mt-3 text-xs text-destructive wrap-break-word">{cardError}</p>
                ) : null}
              </div>

              {/* Footer — "Skip for now" collapses to the tray (same as Minimize);
                it does NOT ungate the composer, since an unfunded account can't
                send. Picker/lane steps only. */}
              {showFooter ? (
                <div className="flex justify-end px-6.5 pt-2 pb-6 xl:px-9">
                  <button
                    type="button"
                    data-testid="onboarding-skip"
                    onClick={minimize}
                    className="text-sm text-muted-foreground underline underline-offset-2 transition-colors hover:text-foreground"
                  >
                    Skip for now
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Outside the Dialog on purpose: it has to outlive the modal closing above.
        `asset='ALGO'` because a fresh account holds no ALGO and isn't opted into
        USDC — Algorand would reject a USDC transfer, so the purchased ALGO pays
        for the opt-in and `use-autoswap` sweeps the surplus. */}
      {cardFlow && address ? (
        <UnifoldCard
          address={address}
          asset="ALGO"
          autoOpen
          hideTrigger
          onError={setCardError}
          onFinished={() => {
            setCardFlow(false)
            back()
          }}
        />
      ) : null}
    </>
  )
}
