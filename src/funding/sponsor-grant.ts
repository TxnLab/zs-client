/**
 * Sponsor-faucet orchestration — the testable core of `sponsor-server.ts`.
 *
 * Kept separate from the `createServerFn` wrapper (and its algod / request-header
 * imports) so the anti-sybil sequencing — Turnstile → on-chain idempotency →
 * reserve → gate → fund → commit / release — can be unit-tested against fakes
 * ({@link SponsorStore} + injected turnstile/balance/fund deps) without a server
 * runtime. The wrapper injects the real implementations.
 */
import algosdk from 'algosdk'

import { evaluateGate, UNKNOWN_IP, type SponsorGateConfig } from './sponsor-gate'
import type { SponsorStore } from './sponsor-store'

// TTLs (seconds). The IP/budget keys are UTC-day-stamped, so their TTLs only
// garbage-collect; the account/credential markers are the durable dedup record.
export const RESERVE_TTL = 120 // in-flight reservation
const DAY = 24 * 60 * 60
export const ACCOUNT_TTL = 90 * DAY
export const CREDENTIAL_TTL = 90 * DAY
export const IP_TTL = 2 * DAY
export const BUDGET_TTL = 2 * DAY

export type SponsorDeclineReason =
  | 'turnstile_failed'
  | 'duplicate_account'
  | 'already_provisioned'
  | 'duplicate_credential'
  | 'ip_rate_limited'
  | 'budget_exhausted'

export type SponsorResult =
  | { funded: true; txid: string; explorerUrl: string }
  | { funded: false; reason: SponsorDeclineReason }

export interface SponsorInput {
  account: string
  credentialId: string
  turnstileToken: string
}

export interface SponsorGrantDeps {
  store: SponsorStore
  cfg: SponsorGateConfig
  /** Source IP, or UNKNOWN_IP when unresolved (IP velocity then skipped). */
  ip: string
  input: SponsorInput
  verifyTurnstile: (token: string, ip: string) => Promise<boolean>
  /** Current ALGO balance (µ), or null on read error (skips the idempotency check). */
  accountAlgoBalance: (account: string) => Promise<bigint | null>
  fund: (
    account: string,
    amountMicroalgos: bigint,
  ) => Promise<{ txid: string; explorerUrl: string }>
}

/**
 * Run one faucet request end to end. Reserves the account with SET…NX before
 * funding (concurrent double-submit guard) and commits the dedup / velocity /
 * budget state only after the grant confirms; any denial or failure after the
 * reservation releases it so the user can retry.
 */
export async function executeSponsorGrant(deps: SponsorGrantDeps): Promise<SponsorResult> {
  const { store, cfg, ip, input, verifyTurnstile, accountAlgoBalance, fund } = deps
  const grant = cfg.grantMicroalgos

  // Defense-in-depth: the client always sends its own derived address, but a
  // direct caller could send a malformed one — reject before touching the funder.
  if (!algosdk.isValidAddress(input.account)) {
    throw new Error('sponsor request: invalid Algorand address')
  }

  // 1. Proof-of-humanity first — cheapest way to shed scripted floods.
  if (!(await verifyTurnstile(input.turnstileToken, ip))) {
    return { funded: false, reason: 'turnstile_failed' }
  }

  // 2. On-chain idempotency: an account already holding the grant (a retry or a
  //    returning passkey) is provisioned — don't fund twice.
  const balance = await accountAlgoBalance(input.account)
  if (balance !== null && balance >= grant) {
    return { funded: false, reason: 'already_provisioned' }
  }

  // 3. Reserve the account (SET…NX) — the concurrent double-submit guard.
  if (!(await store.reserveAccount(input.account, RESERVE_TTL))) {
    return { funded: false, reason: 'duplicate_account' }
  }

  try {
    // Identifiers travel in the clear down to the store, which derives every
    // key it persists (see sponsor-store.ts) — nothing here is pre-hashed.
    const decision = await evaluateGate(store, { credentialId: input.credentialId, ip }, cfg)
    if (!decision.allow) {
      await store.releaseAccount(input.account)
      return { funded: false, reason: decision.reason }
    }

    const { txid, explorerUrl } = await fund(input.account, grant)

    // Commit the dedup / velocity / budget state only after the grant confirms.
    await store.markAccountFunded(input.account, ACCOUNT_TTL)
    await store.markCredential(input.credentialId, CREDENTIAL_TTL)
    if (ip !== UNKNOWN_IP) await store.incrIpGrant(ip, IP_TTL)
    await store.addDayBudgetSpent(grant, BUDGET_TTL)

    return { funded: true, txid, explorerUrl }
  } catch (err) {
    // Funding (or a commit write) failed — release the reservation so the user
    // can retry rather than being locked out by a transient error.
    await store.releaseAccount(input.account).catch(() => {})
    throw err
  }
}
