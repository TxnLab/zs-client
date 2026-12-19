/**
 * Client driver for the sponsored free-trial onboarding.
 *
 * Flow: a brand-new passkey account solves the Turnstile challenge → this hook
 * calls the gated faucet (`sponsor-server.ts`), which seeds ~0.9 ALGO (no USDC)
 * → the hook provisions the account (USDC + escrow opt-in + a pool slot, at the
 * low trial floor) and marks onboarding complete → the composer un-gates for
 * free (cost = 0) models. Paid models remain behind the model-relative
 * low-balance gate until the user funds.
 *
 * Only meaningful on the mainnet Vercel build (server surface, no browser
 * funder) with a Turnstile site key configured — see {@link sponsorTrialAvailable}.
 */
import { useCallback, useRef, useSyncExternalStore } from 'react'

import { completeOnboarding } from '../chat/onboarding-storage'
import { useSession } from '../auth/session-provider'
import { ensureSessionFunded } from '../auth/sign-submit'
import { sponsorNewAccount } from '../funding/sponsor-server'
import { hasFunder, isStaticBuild } from '../lib/build-target'
import { requestBalanceRefresh } from '../state/balance-refresh'
import {
  getTrialStatus,
  getTrialStatusServer,
  setTrialStatus,
  subscribeTrialStatus,
  type TrialStatus,
} from './trial-signal'

export type { TrialStatus } from './trial-signal'

/** Public Turnstile site key; presence gates the whole trial affordance. */
export const TURNSTILE_SITE_KEY = import.meta.env.VITE_TURNSTILE_SITE_KEY as string | undefined

/**
 * Whether the sponsored trial can run in this build: the faucet lives on the
 * Vercel server surface (absent in a static IPFS build) and only applies when
 * there is no browser funder (i.e. mainnet), and a Turnstile site key is set.
 */
export function sponsorTrialAvailable(): boolean {
  return (
    !isStaticBuild() &&
    !hasFunder() &&
    typeof TURNSTILE_SITE_KEY === 'string' &&
    TURNSTILE_SITE_KEY.length > 0
  )
}

/**
 * Whether the trial should actually be OFFERED to this account: the build
 * supports it and the account isn't provisioned yet (not USDC-opted-in — the
 * trial's whole job is to pay for that opt-in). Null balances (first read still
 * in flight) count as not-opted-in, matching the picker's optimistic render.
 *
 * Shared so the two surfaces that advertise the trial — the funding picker's
 * <FreeTrialCard> and the composer's funding nudge — can never disagree about
 * whether it's on offer.
 */
export function sponsorTrialOffered(
  balances: { usdcOptedIn: boolean } | null | undefined,
): boolean {
  return sponsorTrialAvailable() && !balances?.usdcOptedIn
}

export interface UseSponsorTrialResult {
  status: TrialStatus
  /** Run the trial with a solved Turnstile token. Idempotent while in flight. */
  start: (turnstileToken: string) => Promise<void>
  reset: () => void
}

export function useSponsorTrial(): UseSponsorTrialResult {
  const session = useSession()
  // Status lives in a module store (not local state) so it survives the
  // <FreeTrialCard> unmounting when onboarding switches to its own trial screens
  // — the provider reads the same store to drive those screens.
  const status = useSyncExternalStore(subscribeTrialStatus, getTrialStatus, getTrialStatusServer)
  const inFlightRef = useRef(false)

  const start = useCallback(
    async (turnstileToken: string) => {
      if (inFlightRef.current) return
      const address = session.address
      const credentialId = session.credentialId
      if (!address || !credentialId) {
        setTrialStatus({ kind: 'error', message: 'Session is not ready yet.' })
        return
      }
      inFlightRef.current = true
      setTrialStatus({ kind: 'granting' })
      try {
        const result = await sponsorNewAccount({
          data: { account: address, credentialId, turnstileToken },
        })
        // 'already_provisioned' means the account already holds a grant (a retry
        // or returning passkey) — still provision + complete below. Any other
        // decline is terminal for this attempt; surface it and stop.
        if (!result.funded && result.reason !== 'already_provisioned') {
          setTrialStatus({ kind: 'declined', reason: result.reason })
          return
        }
        setTrialStatus({ kind: 'provisioning' })
        // The grant ALGO is confirmed on-chain (the faucet awaits it). Provision
        // the USDC + escrow opt-in and the ticket-MBR pool (ensureSessionFunded
        // gates on the bare-minimum floor and funds affordable slots), then
        // persist onboarding completion. 'ready' drives the "you're all set"
        // screen; the user clicks through to the composer (free models un-gated).
        // Lane passed explicitly rather than left to the trial-status default:
        // the grant is ~0.736 ALGO, far below what the SELF-DEPOSIT lane waits
        // for, so getting the lane wrong here silently breaks the free trial
        // outright. This is also the sanctioned escape hatch for a partial
        // depositor — 'already_provisioned' above falls through to here and
        // provisions at whatever the account holds.
        await ensureSessionFunded({ sign: session.sign }, address, { lane: 'trial' })
        completeOnboarding(credentialId)
        requestBalanceRefresh()
        setTrialStatus({ kind: 'ready' })
      } catch (err) {
        // Server-fn errors are serialized back to the client (not the dev-server
        // terminal), so log the real cause here — the card shows only a generic
        // message. Common causes: missing faucet env, an unfunded funder wallet,
        // or a Turnstile/algod network failure.
        console.error(
          `[zs/trial] sponsor grant failed: ${
            err instanceof Error ? (err.stack ?? err.message) : String(err)
          }`,
        )
        setTrialStatus({ kind: 'error', message: err instanceof Error ? err.message : String(err) })
      } finally {
        inFlightRef.current = false
      }
    },
    [session],
  )

  const reset = useCallback(() => setTrialStatus({ kind: 'idle' }), [])

  return { status, start, reset }
}
