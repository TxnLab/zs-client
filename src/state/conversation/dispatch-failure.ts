// What one candidate's failed dispatch means for the failover loops in
// listeners.ts: stop or fail over, strike the node's backoff or not, vote for
// another sweep or not. Pure — the loops own every side effect, and pass in
// the one ambient input (privacy mode).
//
// A turn the SDK ran is decided by its error's kind. Any other failure is the
// client's own, raised before anything reached a node, and is decided by the
// SDK's classifyReserveFailure, the proxy's rule, as the typed error the SDK's
// reserve would have thrown (asReserveError). What stays here is the client's
// own: the terminal denylist and the sweep guard.

import { SizeError, reserveRefusal } from '@txnlab/zerosignal'
import { type ReserveRoute, classifyReserveFailure } from '@txnlab/zerosignal/routing'
import { SWEEPS } from '@txnlab/zs-proto/transient'
import { ZsServerError } from '../../stream/error-catalog.ts'
import { ContextWindowExceededError } from '../../chat/context-window.ts'

// Server `error.code` values that are terminal even when other operators
// remain untried — failing over to a different operator can't help because the
// fault is the request itself or a client-side bug, identical for every peer.
// This is a *denylist*: the text failover loop retries the next candidate on
// ANY pre-payment error EXCEPT these (and only when payment has NOT committed,
// so it can never double-charge). Mirrors the proxy's reserve loop, whose
// `default:` branch ("reserve failed; trying next operator",
// proto/go/zs/dispatch.go) falls through on every reserve
// error and surfaces only once all candidates are exhausted.
//
// Why a denylist, not an allowlist: a new/unknown server code should default to
// fail-over (safe under the `!paymentCommitted` gate, and the real error still
// surfaces from the last candidate when everyone is exhausted) rather than to
// terminal-and-surfaced — the latter is exactly the bug class this fixes (a
// down operator returning `provider_unavailable` / a generic null-code 5xx used
// to surface despite healthy peers). A `null` code is therefore NOT terminal.
const FAILOVER_TERMINAL_CODES: ReadonlySet<string> = new Set([
  'chat_unauthenticated', // not signed in — every operator rejects
  // Not `context_length_exceeded`: another candidate may have a larger window or
  // output cap (and under Auto's cross-model cascade, a different model), so a
  // size refusal fails over and surfaces only once nothing could serve it, as in
  // the proxy. See DispatchFailure.sizeRefused.
  'max_output_required', // proxy/client bug (field never sent) — identical for all peers
  'admission_tag_invalid', // client crypto bug (HMAC / K derivation) — identical for all peers
  'payment_verification_failed', // tampering/misconfig — catalog says "not safe to retry"
  'algorand_payment_failed', // client-side payment compose / algod fault — not operator-specific
  // Daily free-ticket allowance spent. The cap lives in the escrow contract and
  // is keyed to the PAYER, so every operator refuses this account identically
  // until the window rolls over — the textbook case for this denylist. Failing
  // over would 403 against each remaining candidate and, worse, record a
  // target-backoff strike against operators that are perfectly healthy. The
  // SDK's payer refusal stops on its 403 too; listing it also stops on one
  // that reached the loop without a status.
  'free_quota_exhausted',
  // The payer holds no prepaid-pool opt-in in the escrow app, which every node
  // checks the same way. Failing over sends a reserve to every node, and each
  // refuses it and records a penalty strike against the payer.
  'payer_not_opted_in',
])

export function extractErrorCode(err: unknown): string | null {
  return err instanceof ZsServerError ? err.code : null
}

// True only for a non-null code in the terminal denylist. A null/unknown code
// (generic 5xx with no `error.code`, or a server code we don't recognise) is
// NOT terminal — it fails over, which is the down-operator case we want to heal.
function isFailoverTerminal(err: unknown): boolean {
  const code = extractErrorCode(err)
  return code !== null && FAILOVER_TERMINAL_CODES.has(code)
}

// The error the SDK's reserve would have thrown for this failure, for
// classifyReserveFailure to decide.
//
// A failure with no HTTP status passes through untouched, which the SDK reads
// as a hard refusal: a plain thrown Error is a client fault, and treating one
// as weather would let the sweep swallow it. The pipeline's own window check
// becomes the SDK's error for the same condition.
function asReserveError(err: unknown): unknown {
  if (err instanceof ContextWindowExceededError) {
    return new SizeError('context_length_exceeded', err.message)
  }
  if (!(err instanceof ZsServerError) || err.status === undefined) return err
  return reserveRefusal({
    status: err.status,
    code: err.code ?? '',
    retryAfterMs: err.retryAfterMs ?? 0,
    relayHopMarked: false,
  })
}

// The client's own failures reach no relay, so there is no hop to narrow by.
const DIRECT: ReserveRoute = { relayed: false, relayMarksHops: false, callerAborted: false }

/**
 * The SDK found no live key on the node, even after re-probing it. The usual
 * cause is a restart: the node drops its in-memory key and mints a fresh one
 * before it serves again, so the gap closes in seconds. The SDK reports it
 * retryable but doesn't re-sweep on it.
 */
export function isEphemeralGap(err: unknown): boolean {
  return err instanceof ZsServerError && err.zs?.code === 'no_ephemeral_capacity'
}

/** One candidate's pre-payment dispatch failure, decided. */
export interface DispatchFailure {
  /** The request itself is at fault, identically on every peer: surface it, don't fail over. */
  terminal: boolean
  /**
   * Infrastructure weather, which keeps the outer sweep eligible; anything else
   * is a considered refusal that ends the sweeps.
   */
  transient: boolean
  /**
   * Record a failure against the node's dispatch backoff: weather the node is
   * answerable for (the SDK's shouldRecordTargetFailure). Never a refusal, a
   * request-shape fault or a 429: a busy node is a healthy node, and a strike
   * would demote it in every later turn's ordering.
   */
  strike: boolean
  /**
   * The wait a transient failure asked for (its Retry-After), 0 when it named
   * none or isn't transient. The loops pace their sweeps by the longest one the
   * request saw, as the proxy does: a gateway that says when it will be back
   * knows better than the fixed table.
   */
  hintMs: number
  /**
   * The request doesn't fit this candidate: the node refused its size
   * (`context_length_exceeded`, the proxy's closed set of sizing codes), or the
   * pipeline's own window check did. It fails over, since another candidate
   * may be larger, but outranks every other failure once none is left: the
   * loops surface it then, as the proxy's terminal ladder does, because no
   * amount of waiting makes the request fit.
   */
  sizeRefused: boolean
}

// Whether the client should re-sweep the whole candidate list after exhausting it
// this pass. Mirrors the proxy's outer-sweep guard
// (proto/go/zs/dispatch.go): re-walk only when EVERY failure this
// pass was transient weather and NONE was a considered refusal, no payment
// committed (so it can never re-run after escrow opened), the turn isn't already
// terminal, and there is another sweep left in the budget.
export function shouldResweepDispatch(opts: {
  paymentCommitted: boolean
  terminalDispatched: boolean
  anyTransient: boolean
  hadRefusal: boolean
  nextSweep: number
}): boolean {
  return (
    !opts.paymentCommitted &&
    !opts.terminalDispatched &&
    opts.anyTransient &&
    !opts.hadRefusal &&
    opts.nextSweep < SWEEPS
  )
}

/**
 * Decides a failure the loop has already chosen not to heal. Only meaningful
 * before payment commits: after that, the loops neither fail over, strike nor
 * vote. usePrivacy is privacy mode as the loop reads it when classifying, which
 * stands in for whether the dispatch rode a relay.
 */
export function classifyDispatchFailure(err: unknown, usePrivacy: boolean): DispatchFailure {
  const terminal = isFailoverTerminal(err)
  // A turn the SDK ran: it already retried the node and recorded its backoff,
  // so its error's kind is the verdict, and it never strikes here. Only an
  // unreachable node is weather another sweep rides out. Busy is a refusal, as
  // a 429 always was here: the SDK has spent its own busy retries, and a full
  // slot pool (mbr_pool_exhausted) is the payer's, the same at every node.
  const zs = err instanceof ZsServerError ? err.zs : undefined
  if (zs !== undefined) {
    const transient = zs.kind === 'unreachable'
    return {
      terminal,
      transient,
      strike: false,
      hintMs: transient ? (zs.retryAfter ?? 0) : 0,
      sizeRefused: zs.kind === 'context_exceeded',
    }
  }
  const f = classifyReserveFailure(asReserveError(err), DIRECT, usePrivacy)
  return {
    terminal: terminal || f.stop,
    transient: f.transient,
    strike: f.strike && !terminal,
    // Only a transient failure's: the loops pace weather sweeps by it, and the
    // client re-sweeps nothing else.
    hintMs: f.transient ? f.hintMs : 0,
    // The pipeline's own context-window check counts too, as the proxy's
    // ladder counts its pre-filter's sizing misses alongside a node's refusal.
    sizeRefused: f.sizeRejected,
  }
}
