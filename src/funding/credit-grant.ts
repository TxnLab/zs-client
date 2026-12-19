/**
 * The free-credit issuer's decisions, the testable core of `credit-server.ts`:
 * which requests get a day key and how many blind signatures each issue gets.
 * The wrapper injects the store, the keys, Turnstile and the clock.
 *
 * The issue wire's rules (SPEC "Free credits"): an issuer certifies and signs
 * only for the epochs `acceptedEpochs` gives at its clock, may sign the first
 * few messages of a batch when a cap is nearly spent, and refuses with
 * `credits_exhausted` once one is. Each cap counts the credits signed for one
 * epoch, across every deployment the issuer serves.
 */
import { base64 } from '@scure/base'
import {
  acceptedEpochs,
  epochStartMs,
  MAX_ISSUE_BATCH,
  type DayKeyCert,
} from '@txnlab/zs-proto/freecredit'

import { blindSign, signable, type DayKeys } from './credit-issuer'
import type { CreditCounter, CreditStore } from './credit-store'
import { UNKNOWN_IP } from './sponsor-gate'

// Each counter covers one epoch, and an epoch is issuable for a day and twenty
// minutes at most, so the TTL only collects garbage.
export const COUNTER_TTL_SECONDS = 3 * 24 * 60 * 60

export interface CreditCaps {
  /** Credits one passkey credential may have per epoch. */
  perCredential: number
  /** Credits one source IP may have per epoch. */
  perIp: number
  /** Credits the issuer signs per epoch in all. */
  total: number
}

export type CreditDeclineReason =
  | 'deployment_not_served'
  | 'epoch_not_issuable'
  | 'bad_request'
  | 'turnstile_failed'
  | 'credits_exhausted'

export type DayKeyResult =
  | { ok: true; cert: DayKeyCert }
  | { ok: false; reason: CreditDeclineReason }

export type IssueResult =
  | { ok: true; signatures: string[] }
  | { ok: false; reason: Exclude<CreditDeclineReason, 'credits_exhausted'> }
  | { ok: false; reason: 'credits_exhausted'; retryAfterMs: number }

export interface DayKeyInput {
  /** The deployment id, standard base64. */
  deployment: string
  epoch: number
}

export interface IssueInput extends DayKeyInput {
  /** The blinded messages, standard base64, at most MAX_ISSUE_BATCH. */
  blinded: string[]
  credentialId: string
  turnstileToken: string
}

export interface CreditIssuerDeps {
  keys: DayKeys
  store: CreditStore
  caps: CreditCaps
  /** The deployment ids this issuer serves, standard base64. */
  deployments: ReadonlySet<string>
  nowMs: () => number
}

// Reads a deployment this issuer serves, in the one spelling the set holds.
function servedDeployment(deps: CreditIssuerDeps, s: string): Uint8Array | null {
  let b: Uint8Array
  try {
    b = base64.decode(s)
  } catch {
    return null
  }
  return b.length === 32 && deps.deployments.has(base64.encode(b)) ? b : null
}

function refuseDay(
  deps: CreditIssuerDeps,
  input: DayKeyInput,
): { deployment: Uint8Array } | { reason: CreditDeclineReason } {
  const deployment = servedDeployment(deps, input.deployment)
  if (!deployment) return { reason: 'deployment_not_served' }
  if (!acceptedEpochs(deps.nowMs()).includes(input.epoch)) return { reason: 'epoch_not_issuable' }
  return { deployment }
}

/** The certified day key for a deployment and epoch. It is public, so no gate guards it. */
export async function executeDayKey(
  deps: CreditIssuerDeps,
  input: DayKeyInput,
): Promise<DayKeyResult> {
  const day = refuseDay(deps, input)
  if ('reason' in day) return { ok: false, reason: day.reason }
  return { ok: true, cert: (await deps.keys.get(day.deployment, input.epoch)).cert }
}

type Counter = [kind: CreditCounter, id: string, cap: number]

// Takes a charge back off counters. A failure here only leaves credits counted
// that were never signed, which fails closed, so it is logged rather than
// allowed to replace the error the caller is reporting.
async function giveBack(store: CreditStore, counters: Counter[], epoch: number, n: number) {
  const settled = await Promise.allSettled(
    counters.map(([kind, id]) => store.subtract(kind, id, epoch, n)),
  )
  if (settled.some((s) => s.status === 'rejected')) {
    console.warn('[free-credit] could not take a charge back; the day counts it anyway')
  }
}

/**
 * Charges n credits against each cap and returns how many all of them allow,
 * having taken the rest back. Two requests near a cap can each see the other's
 * charge and both come away short; neither can take more than the cap allows.
 */
async function charge(store: CreditStore, counters: Counter[], epoch: number, n: number) {
  const settled = await Promise.allSettled(
    counters.map(([kind, id]) => store.add(kind, id, epoch, n, COUNTER_TTL_SECONDS)),
  )
  const failed = settled.find((s) => s.status === 'rejected')
  if (failed) {
    await giveBack(
      store,
      counters.filter((_, i) => settled[i]!.status === 'fulfilled'),
      epoch,
      n,
    )
    throw failed.reason
  }
  const totals = settled.map((s) => (s as PromiseFulfilledResult<number>).value)
  // Another request's charge can already have pushed a counter past its cap,
  // so what it allows is clamped at nothing.
  const granted = Math.min(
    n,
    ...totals.map((total, i) => Math.max(0, counters[i]![2] - (total - n))),
  )
  if (granted < n) await giveBack(store, counters, epoch, n - granted)
  return granted
}

/**
 * The address a per-IP cap counts against. An IPv6 host is given a whole /64,
 * so its own addresses would each be a fresh IP to a cap that counted them one
 * by one. Anything that doesn't parse is counted as it is.
 */
export function ipBucket(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip)
  if (mapped) return mapped[1]!
  if (!ip.includes(':')) return ip
  const halves = ip.toLowerCase().split('::')
  if (halves.length > 2) return ip
  const groups = (s: string | undefined) => (s ? s.split(':') : [])
  const head = groups(halves[0])
  const tail = groups(halves[1])
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0
  // A "::" stands for at least one group.
  if (fill < (halves.length === 2 ? 1 : 0)) return ip
  const all = [...head, ...Array<string>(fill).fill('0'), ...tail]
  if (all.length !== 8 || !all.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return ip
  return `${all
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(':')}::/64`
}

/**
 * One issue request end to end: the request's own checks, the day key and the
 * batch against it, Turnstile, the caps, then the signatures over the first
 * messages the caps allow. Everything that can refuse without spending the
 * caller's single-use Turnstile token runs before it.
 */
export async function executeIssue(
  deps: CreditIssuerDeps,
  input: IssueInput,
  ip: string,
  verifyTurnstile: (token: string, ip: string) => Promise<boolean>,
): Promise<IssueResult> {
  const day = refuseDay(deps, input)
  if ('reason' in day)
    return { ok: false, reason: day.reason as Exclude<CreditDeclineReason, 'credits_exhausted'> }
  if (input.blinded.length === 0 || input.blinded.length > MAX_ISSUE_BATCH)
    return { ok: false, reason: 'bad_request' }
  let blinded: Uint8Array[]
  try {
    blinded = input.blinded.map((b) => base64.decode(b))
  } catch {
    return { ok: false, reason: 'bad_request' }
  }

  const signer = await deps.keys.get(day.deployment, input.epoch)
  if (!blinded.every((b) => signable(signer, b))) return { ok: false, reason: 'bad_request' }

  if (!(await verifyTurnstile(input.turnstileToken, ip)))
    return { ok: false, reason: 'turnstile_failed' }

  // The credential id is the caller's word, so its cap only keeps an honest
  // user to a fair share; the IP and total caps are what bound a sybil.
  const counters: Counter[] = [
    ['cred', input.credentialId, deps.caps.perCredential],
    ['all', '', deps.caps.total],
  ]
  // Fail open on an unresolved IP, as the sponsor faucet does: the other caps
  // still hold.
  if (ip !== UNKNOWN_IP) counters.push(['ip', ipBucket(ip), deps.caps.perIp])
  const granted = await charge(deps.store, counters, input.epoch, blinded.length)
  if (granted === 0) {
    return {
      ok: false,
      reason: 'credits_exhausted',
      retryAfterMs: Math.max(0, epochStartMs(input.epoch + 1) - deps.nowMs()),
    }
  }
  try {
    return {
      ok: true,
      signatures: blinded.slice(0, granted).map((b) => base64.encode(blindSign(signer, b))),
    }
  } catch (err) {
    await giveBack(deps.store, counters, input.epoch, granted)
    throw err
  }
}
