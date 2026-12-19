/**
 * "Try it free" onboarding card — the sponsored free-trial entry point.
 *
 * Shown at the top of the funding picker for a brand-new mainnet account (see
 * {@link sponsorTrialAvailable}). The user solves a Turnstile challenge, the
 * gated faucet seeds ~0.9 ALGO (no USDC), and {@link useSponsorTrial} provisions
 * the account and completes onboarding — after which the composer works on free
 * models. The regular funding lanes render below as the paid path / fallback.
 */
import { Sparkles } from 'lucide-react'
import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { useResolvedTheme } from '@/lib/theme'
import { cn } from '@/lib/utils'
import type { SponsorDeclineReason } from '../funding/sponsor-server'
import { OnboardingSpinner } from './onboarding-spinner'
import { TurnstileWidget } from './turnstile-widget'
import { TURNSTILE_SITE_KEY, useSponsorTrial } from './use-sponsor-trial'

function declineMessage(reason: SponsorDeclineReason): string {
  switch (reason) {
    case 'duplicate_account':
    case 'duplicate_credential':
      return 'This device has already used its free trial. Add funds below to keep chatting.'
    case 'budget_exhausted':
      return "Today's free trials are all claimed. Add funds below to start now, or try again tomorrow."
    case 'ip_rate_limited':
      return 'Too many trials from your network today. Add funds below to start now.'
    case 'already_provisioned':
      return 'Your account is already set up — you can start chatting.'
    case 'turnstile_failed':
      return "That verification didn't go through. Add funds below, or reload to try again."
  }
}

export function FreeTrialCard() {
  const { status, start } = useSponsorTrial()
  const [token, setToken] = useState<string | null>(null)
  const theme = useResolvedTheme()
  const siteKey = TURNSTILE_SITE_KEY

  if (!siteKey) return null

  const busy = status.kind === 'granting' || status.kind === 'provisioning'

  return (
    <div
      className={cn(
        'flex flex-col gap-3 rounded-2xl border bg-muted px-4 py-4',
        'border-[color-mix(in_srgb,var(--zs-accent)_45%,transparent)]',
      )}
      data-testid="free-trial-card"
    >
      <div className="flex items-start gap-3">
        <Sparkles className="mt-0.5 size-[22px] shrink-0 text-(--zs-accent)" aria-hidden />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-[15px] font-semibold text-foreground">Try it free</span>
          <span className="text-[13px] leading-snug text-muted-foreground">
            Chat on free models right away — no card, no crypto. We cover the setup.
          </span>
        </div>
      </div>

      {busy ? (
        <div className="flex items-center gap-2.5 text-[13px] text-muted-foreground">
          <OnboardingSpinner />
          {status.kind === 'granting' ? 'Starting your free trial…' : 'Setting up your account…'}
        </div>
      ) : status.kind === 'declined' ? (
        <p className="text-[13px] leading-snug text-muted-foreground" data-testid="trial-declined">
          {declineMessage(status.reason)}
        </p>
      ) : status.kind === 'error' ? (
        <p className="text-[13px] leading-snug text-muted-foreground" data-testid="trial-error">
          Something went wrong setting up your trial. Add funds below, or reload to try again.
        </p>
      ) : (
        // idle — the 'provisioning'/'ready' screens are owned by the onboarding
        // provider (the card unmounts once the trial phase takes over).
        <div className="flex flex-col gap-3">
          <TurnstileWidget
            siteKey={siteKey}
            onVerify={setToken}
            onExpire={() => setToken(null)}
            onError={() => setToken(null)}
            theme={theme}
          />
          <Button
            type="button"
            size="lg"
            className="rounded-full"
            disabled={!token}
            onClick={() => token && void start(token)}
            data-testid="start-free-trial"
          >
            Start free trial
          </Button>
        </div>
      )}
    </div>
  )
}
