/**
 * Replays the getting-started / free-trial flow for the current credential in
 * place (no reload / re-auth), so onboarding can be iterated on without minting
 * a new passkey each time.
 *
 * It touches localStorage + in-memory onboarding state only; on-chain opt-in /
 * escrow state is untouched, so the "Try it free" card still appears only when
 * the account isn't already USDC-opted-in.
 */
import { RotateCcw } from 'lucide-react'

import { useOnboarding } from '../../onboarding/onboarding-context'

export function DevOnboardingReset() {
  const { devResetOnboarding } = useOnboarding()
  return (
    <button
      type="button"
      data-testid="dev-reset-onboarding"
      onClick={devResetOnboarding}
      className="inline-flex items-center gap-1.5 rounded border border-border bg-muted px-2 py-1 text-xs text-foreground transition-colors hover:bg-accent"
    >
      <RotateCcw className="size-3.5" aria-hidden />
      Reset onboarding
    </button>
  )
}
