/**
 * Anti-sybil decision logic for the sponsored free-trial faucet.
 *
 * The trial deliberately carries almost no extractable value — no USDC is
 * granted, and trial accounts spend only on free (cost = 0) models, so the sole
 * prize a sybil could reclaim is the ~0.9 ALGO of recoverable setup MBR. This
 * gate raises the per-account cost (proof-of-humanity + dedup + IP velocity) and
 * — the hard backstop — bounds the *total* daily loss with a global budget cap,
 * regardless of how good the upstream gates are.
 *
 * {@link evaluateGate} is the read-only decision: it consults the injected
 * {@link SponsorStore} but reserves/records nothing, so the server can run it,
 * fund, then commit atomically (and so it is unit-testable against
 * {@link InMemorySponsorStore}). Turnstile verification and the account
 * reservation happen in `sponsor-server.ts` around this call.
 */
import type { SponsorStore } from './sponsor-store'

/**
 * Sentinel used when the source IP can't be resolved from the request headers.
 * The IP-velocity check is SKIPPED for it (fail-open on that one dimension) —
 * lumping every header-less request into a single bucket would let a handful of
 * grants lock out all subsequent users. Turnstile, per-credential dedup, and the
 * global budget cap still bound abuse.
 */
export const UNKNOWN_IP = 'unknown'

/**
 * First-hop client IP from the Vercel edge headers, or {@link UNKNOWN_IP}.
 *
 * Takes a web `Headers` — which is what the request runtime hands us — so read
 * every value with `.get()`. `Headers` has no index signature and no own
 * enumerable properties, so `headers['x-forwarded-for']` silently yields
 * `undefined` for *every* request and quietly disables the IP-velocity check.
 * That is a real bug this code shipped with; don't reintroduce it.
 *
 * Vercel overwrites `x-forwarded-for` and does not forward external IPs (its
 * own anti-spoofing measure), so on a normal deployment the value is a single
 * public IP and the comma split below never fires. It is NOT a safe hedge for
 * the case it looks like it handles: a chain only appears once something sits
 * in front of Vercel (a CDN, or the Enterprise Trusted Proxy add-on), and then
 * `[0]` is the leftmost — attacker-supplied — entry, which would key this
 * anti-sybil limiter off a value the caller chooses. That same topology also
 * collapses every user onto a handful of CDN edge IPs. If a chain ever shows
 * up here, the deployment changed and this function needs rethinking, not a
 * bigger parser.
 *
 * Pure and framework-free on purpose: the adapter that reads the request
 * context isn't unit-testable, so the parsing that can actually be wrong lives
 * here instead.
 */
export function clientIpFromHeaders(headers: Headers): string {
  const fwd = headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  if (fwd) return fwd
  return (
    headers.get('x-real-ip')?.trim() ||
    headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim() ||
    UNKNOWN_IP
  )
}

export interface SponsorGateConfig {
  /** µALGO handed to each new account (SPONSOR_GRANT_MICROALGOS). */
  grantMicroalgos: bigint
  /** Hard ceiling on total µALGO granted per UTC day. The backstop. */
  dailyBudgetMicroalgos: bigint
  /** Max grants per source IP per UTC day. */
  perIpDaily: number
}

export type SponsorDenyReason = 'duplicate_credential' | 'ip_rate_limited' | 'budget_exhausted'

export type SponsorGateDecision = { allow: true } | { allow: false; reason: SponsorDenyReason }

export interface SponsorGateRequest {
  /**
   * WebAuthn credential id (hex rawId) — one grant per passkey. Passed in the
   * clear; the store derives the key it persists from it.
   */
  credentialId: string
  /**
   * Source IP of the request (from the Vercel edge headers). Also in the clear,
   * because the {@link UNKNOWN_IP} sentinel compare below needs the real value;
   * only the store's key derivation sees it again.
   */
  ip: string
}

/**
 * Read-only anti-sybil verdict. Runs the cheap dedup/velocity/budget checks in
 * ascending cost order; the account-reservation idempotency guard and Turnstile
 * proof-of-humanity are handled by the caller (they mutate / call out).
 */
export async function evaluateGate(
  store: SponsorStore,
  req: SponsorGateRequest,
  cfg: SponsorGateConfig,
): Promise<SponsorGateDecision> {
  if (await store.hasCredential(req.credentialId)) {
    return { allow: false, reason: 'duplicate_credential' }
  }

  if (req.ip !== UNKNOWN_IP) {
    const ipCount = await store.ipGrantCount(req.ip)
    if (ipCount >= cfg.perIpDaily) {
      return { allow: false, reason: 'ip_rate_limited' }
    }
  }

  // Read-then-act, so concurrent requests can each pass and overshoot the cap by
  // up to (concurrency − 1) × grant. Acceptable for a soft daily budget: the
  // overshoot is small and bounded, and the account reservation (SET…NX in the
  // caller) already prevents double-granting the same account. NOT a hard
  // guarantee — don't treat dailyBudget as an exact ceiling.
  const spent = await store.dayBudgetSpent()
  if (spent + cfg.grantMicroalgos > cfg.dailyBudgetMicroalgos) {
    return { allow: false, reason: 'budget_exhausted' }
  }

  return { allow: true }
}
