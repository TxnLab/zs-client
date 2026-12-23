// Keyed on the structured `error.code`; HTTP status is only a tiebreaker when
// the code is missing.

import { findError, NodeReply, ProviderError, type ZsError } from '@txnlab/zerosignal'

export type ErrorKind = 'user' | 'developer'

// By what the user must do next, not by status: 'turn' is fixed by a retry,
// 'blocker' needs a change of state (sign in, new chat, another model) before
// anything can send, 'dev' is never shown to end users.
export type ErrorBucket = 'turn' | 'blocker' | 'dev'

const BLOCKER_CODES: ReadonlySet<string> = new Set([
  'chat_unauthenticated',
  'context_length_exceeded',
  // Forward-secrecy requirement unmet for the selected operator — retrying the
  // same operator can't succeed, the user must swap operator or relax the knob,
  // so it routes to the sticky composer banner rather than a per-turn retry.
  'forward_secrecy_unavailable',
  // Authoritative post-reserve balance check aborted before signing the payment
  // (spendable < ticket.max_price). Retrying the same send can't succeed until
  // the user deposits or switches to a cheaper model, so it routes to the
  // composer-scoped low-balance card rather than a per-turn retry.
  'insufficient_balance',
  // Pre-sign rate-proportionality gate refused a ticket whose signed per-token
  // rate is far above the operator's advertised rate. Retrying the same operator
  // re-signs the same over-priced ticket, so the user must switch model/operator
  // — a blocker, not a per-turn retry. See the SDK's verifyReservePrice.
  'ticket_price_exceeded',
  // The prepaid ticket-MBR pool couldn't be grown to open a payment slot
  // because the wallet is short on ALGO (holds USDC, but spendable ALGO < the
  // deposit + fees). Retrying can't succeed until the user adds ALGO, so it
  // routes to the composer blocker like insufficient_balance — distinct from
  // mbr_pool_exhausted (pool at target, slots in flight), which self-heals and
  // stays a per-turn retry.
  'mbr_pool_underfunded',
  // Auto mode routed a $0 trial user's prompt to an image surface, but image
  // generation has no free model — text chat stays free, images need funds.
  // Emitted client-side by the auto-mode dispatcher (never crosses the wire),
  // so retrying the same send can't succeed until the user deposits. Routes to
  // the composer add-funds card like insufficient_balance.
  'image_generation_requires_funds',
  // The escrow contract's per-account daily cap on FREE tickets is spent. The
  // cap is on-chain and keyed to the payer, so this is NOT operator congestion:
  // retrying, waiting a moment, and switching operator all fail identically
  // until the window rolls over (up to 24h). The way forward is a paid model,
  // so it routes to the composer add-funds card like insufficient_balance
  // rather than a per-turn retry. The node sends it as 403 (not 429) precisely
  // so the reserve loop doesn't treat it as a busy operator.
  'free_quota_exhausted',
])

export interface ErrorPayload {
  kind: ErrorKind
  copy: string
  code?: string
  // Absolute wall-clock timestamp (ms since epoch) at which a retry is
  // expected to succeed. Set when the server response carried a
  // `Retry-After` header (today only `rate_limited` populates it). The UI
  // converts this into a live countdown on the Retry button — the
  // timestamp is absolute so React re-renders / hydration / tab refocus
  // don't drift the cooldown.
  retryAfterAt?: number
  // The chat's messages don't hold what the turn needs to run again: an edit
  // from the image viewer, whose picture isn't kept. Re-running it would send
  // its prompt as an ordinary message.
  cantRerun?: true
}

interface CatalogEntry {
  kind: ErrorKind
  copy: string
}

// Shared by `no_operator` and `unsupported_model`: in the single-operator era
// both wire codes mean "no operator can serve this model right now". The codes
// have different upstream meanings but identical UX shape, so a constant
// keeps the copy in sync if it ever gets a polish pass.
const MODEL_UNAVAILABLE_COPY = 'The selected model is currently unavailable. Try a different model.'

export const BACKGROUND_INTERRUPTION_CODE = 'stream_interrupted_in_background'

export const SERVER_ERROR_CATALOG: Record<string, CatalogEntry> = {
  // Backend rejected the request because no `max_output_tokens` /
  // `max_completion_tokens` / `max_tokens` was sent and the proxy has no
  // per-model default. The client always sends `max_output_tokens` now
  // (probe-derived, with an in-code fallback) — if this still fires it
  // means the proxy stripped the field or the client shipped a bug.
  max_output_required: {
    kind: 'developer',
    copy:
      '[dev] Backend rejected request: no max_output_tokens. ' +
      'Configure a per-model default on the proxy or check that the client is forwarding the field.',
  },
  // Registry has operators for the model but none fits input + max_output.
  // Long-term UX (sliding window / summarization / explicit clear) is out of
  // scope here.
  context_length_exceeded: {
    kind: 'user',
    copy:
      'This conversation is too long for the current model. ' +
      'Start a new conversation or switch to a model with a larger context window.',
  },
  // Registry has no operator advertising this model.
  no_operator: {
    kind: 'user',
    copy: MODEL_UNAVAILABLE_COPY,
  },
  // Backend recognises the model id but no operator is currently advertising
  // it (e.g. the operator went offline between the catalog snapshot and the
  // request). Posture A: same UX shape as `no_operator` in the
  // single-operator era.
  unsupported_model: {
    kind: 'user',
    copy: MODEL_UNAVAILABLE_COPY,
  },
  // ---------------------------------------------------------------------------
  // 402 admission-failure family. These codes fire only on the sealed
  // envelope path, the only path a turn takes.
  // ---------------------------------------------------------------------------
  // Reserve call failed before envelope was sealed; user-recoverable by retry.
  ticket_required: {
    kind: 'user',
    copy: "Couldn't obtain a payment ticket for this request. Please try again.",
  },
  // Almost certainly a client-side computation bug — K_response derivation,
  // domain tag, or MAC field ordering. Not user-actionable.
  admission_tag_invalid: {
    kind: 'developer',
    copy:
      '[dev] Admission tag (HMAC over body) failed verification on the node. ' +
      'Check K_response derivation, domain tag ("zs-admission-v1\\x00"), ' +
      'and field ordering in the MAC input.',
  },
  // The envelope's reply_to_public_key was not the identity we declared as
  // proxy_recipient at reserve. Also a client-side bug: one ephemeral identity
  // must span both legs, so the same private key unwraps the reserve's
  // wrapped_response_key and the response's X-Zs-Response-Key. The node checks
  // this before consuming, so the ticket is still live.
  reply_to_mismatch: {
    kind: 'developer',
    copy:
      '[dev] Envelope reply_to_public_key does not match the proxy_recipient ' +
      'declared at reserve. Reuse the reserve-time ephemeral identity when ' +
      'wrapping the request instead of generating a new one.',
  },
  // We asked for a different model than the one the ticket was reserved for.
  // Rates and limits come from the ticket, so the node refuses rather than
  // serving a model the payer did not price.
  model_mismatch: {
    kind: 'developer',
    copy:
      '[dev] Request body model does not match the reserved ticket model. ' +
      'Reserve for the same model the request body names.',
  },
  // Ticket expired / consumed / replayed. Retry with a fresh reserve.
  ticket_invalid: {
    kind: 'user',
    copy: 'Your payment ticket expired or was already used. Please try again.',
  },
  // The node had already taken this request, so something resent it after the
  // app did. Seen only on a direct turn: through a relay the SDK ends it as
  // unverified_response.
  ticket_used: {
    kind: 'user',
    copy:
      'Your message reached the operator twice, and the first reply was lost. ' +
      'You may be charged for it. Please try sending the message again.',
  },
  // Legacy: a stale ALGO/USD oracle used to make reserve fail with
  // `402 oracle_unavailable`. As of the per-request minimum-charge change
  // (proto SPEC §3a "Minimum charge") oracle outage is non-fatal — the node
  // still issues the ticket, just with `min_price = 0` for that cycle — so
  // current nodes never emit this code. Kept as a defensive mapping for
  // older operators.
  oracle_unavailable: {
    kind: 'user',
    copy: 'Pricing service is temporarily unavailable. Please try again shortly.',
  },
  // Misconfiguration or tampering — not safe to silently retry. Keep tone
  // serious but non-alarming; resist adding an automatic-retry hint.
  payment_verification_failed: {
    kind: 'user',
    copy: 'Payment could not be verified. If this keeps happening, contact support.',
  },
  // The node could not age-open our seal: we sealed to an ephemeral recipient
  // whose private half that process no longer holds (its key is in-memory only,
  // so a restart erases it while our cached advertisement stays nominally valid
  // for up to its 25-minute TTL). `bad_reserve_envelope` is the sealed-reserve
  // path, `bad_envelope` its inference-path twin.
  //
  // The SDK re-probes the node and retries it once on a refused reserve seal, so
  // this copy only surfaces when that also failed. Deliberately NOT in
  // BLOCKER_CODES or FAILOVER_TERMINAL_CODES: a plain retry is the right next
  // move once the node finishes restarting.
  bad_reserve_envelope: {
    kind: 'user',
    copy: "The operator's encryption key changed mid-request. Please try again.",
  },
  bad_envelope: {
    kind: 'user',
    copy: "The operator's encryption key changed mid-request. Please try again.",
  },
  // What the SDK's operators_unreachable / upstream_unreachable read as
  // (SDK_CODE_ALIASES): transport-class failures, such as the network being
  // down or a fetch rejected. Distinct from the server-emitted reserve error
  // codes above (no_operator, oracle_unavailable, ticket_required family),
  // which surface through their own catalog entries when the node
  // deliberately rejects the request.
  reserve_unreachable: {
    kind: 'user',
    copy: "Couldn't reach the node. Check your connection and try again.",
  },
  // Node-side rate-limiter middleware rejected the request. Arrives with a
  // Retry-After header; honouring it (countdown / submit-block) is a UX
  // follow-up, so the copy stays time-vague ("shortly") for now.
  rate_limited: {
    kind: 'user',
    copy: 'Too many requests right now. Please try again shortly.',
  },
  // The remaining three 429s the node distinguishes. They reach the user only
  // after the failover loop exhausted every candidate, so the copy speaks for
  // the whole pool, not the one operator that raised it.
  //
  // Ticket pool full (`zs.max_active_tickets`), which the SDK reports as
  // operators_busy — the only re-askable 429, and the only one the SDK
  // re-sweeps its candidates on. Seeing it here means every candidate stayed
  // saturated through that budget.
  no_capacity: {
    kind: 'user',
    copy: 'Every operator for this model is busy right now. Please try again shortly.',
  },
  // This payer already holds `zs.payer_slot_cap` concurrent reserves on the
  // node. Deliberately NOT retried against the same operator (each ask costs a
  // penalty-box strike), so the actionable advice is to let a request finish.
  payer_slot_cap: {
    kind: 'user',
    copy: 'You have too many requests in flight. Wait for one to finish and try again.',
  },
  // Node-side penalty box. Lasts a minute to a day, so no countdown framing —
  // the Retry-After still threads through for the tile that renders one.
  reserve_temporarily_banned: {
    kind: 'user',
    copy: 'This operator has paused requests from your account. Please try again later.',
  },
  // Privacy mode is on but no eligible relay operator could be found for the
  // chosen target (relay ≠ target, owner-key diversity, version-compatible).
  // Client-side, emitted by the relay router before any request leaves the
  // device. Hard-fail by design: routing direct would leak the client IP and
  // silently defeat the privacy guarantee. Recoverable by retry (a different
  // candidate/relay may be eligible) — the dispatch failover loop treats it as
  // retry-next-candidate. Only ever fires when VITE_ZS_PRIVACY is enabled.
  no_relay_available: {
    kind: 'user',
    copy: 'Could not find a relay to protect your privacy. Please try again.',
  },
  // Mandatory forward secrecy: the operator advertises no live signed
  // ephemeral key (there is no long-lived fallback), so the request can't be
  // sealed. Raised before anything is sent, by the SDK as no_ephemeral_capacity.
  forward_secrecy_unavailable: {
    kind: 'user',
    copy: 'This operator doesn’t currently have a live rotating encryption key, so your request can’t be sealed securely right now. Pick a different operator or try again in a moment.',
  },
  // ---------------------------------------------------------------------------
  // Client-side surfaces around paying for a turn — neither crosses the wire.
  // ---------------------------------------------------------------------------
  // Encrypted request attempted before the session-tx context was set.
  // User-recoverable by signing in / loading the session. 401-ish.
  chat_unauthenticated: {
    kind: 'user',
    copy: 'You need to be signed in to send messages.',
  },
  // Authoritative post-reserve balance check: the reserve returned a
  // ticket.max_price the account's spendable balance (USDC minus the swap-fuel
  // emergency reserve) can't fund, so the client aborts BEFORE signing the
  // usdcPayment leg — the send never dies as a raw on-chain overspend. Routes
  // to the composer-scoped low-balance card (blocker bucket). Recoverable by
  // depositing or switching to a cheaper model.
  insufficient_balance: {
    kind: 'user',
    copy: 'Not enough balance to send this message. Deposit more USDC or switch to a cheaper model.',
  },
  // Auto mode classified a $0 trial user's prompt as an image request, but the
  // sponsored free trial covers free models only and there is no free image
  // model. Emitted client-side by the auto-mode dispatcher (listeners.ts)
  // before any request leaves the device — the persisted-pair fallback is a
  // free TEXT model, which can't produce images, so we block with a scoped
  // add-funds nudge rather than answering the image prompt in words. Routes to
  // the composer add-funds card (BLOCKER_CODES). Recoverable by depositing USDC.
  image_generation_requires_funds: {
    kind: 'user',
    copy: 'Image generation requires funds. Add USDC to generate images — text chat stays free.',
  },
  // A FIXED 24h window from the first free message, not a rolling one, hence
  // the copy's wording. Vague on numbers on purpose: they live in the contract
  // and would drift here. A blocker: waiting or switching operator won't help.
  free_quota_exhausted: {
    kind: 'user',
    copy: "You've used all of your free messages for now. Switch to a paid model to keep chatting, or come back once your allowance resets — 24 hours after your first free message.",
  },
  // Pre-sign rate-proportionality gate (the SDK's verifyReservePrice): the
  // signed ticket's per-token rate exceeds the operator's advertised
  // /v1/zs/details rate by more than the allowed multiple, so the client
  // aborts BEFORE signing the usdcPayment leg rather than escrow a wildly
  // over-priced max_price. Routes to the composer blocker (BLOCKER_CODES);
  // recoverable by switching to a different model or operator.
  ticket_price_exceeded: {
    kind: 'user',
    copy: 'This operator is charging much more than its advertised price for this model. Switch to a different model or operator.',
  },
  // Anything below the algod surface that prevents paying for a turn: the
  // SDK's wallet_open, or the Client failing to read the escrow config from
  // algod. Catch-all so we surface a clean catalog hit rather than the raw
  // error message.
  algorand_payment_failed: {
    kind: 'user',
    copy: "Couldn't process payment for this request. Please try again.",
  },
  // open() reverted on a prepaid ticket-MBR pool guard ('insufficient MBR
  // deposit' / 'payer has no MBR deposit') AND the reactive re-ensure was a
  // no-op — the pool is already at its working-set target, so the headroom is
  // genuinely exhausted by in-flight tickets (too many concurrent messages, or
  // the settle/refund that frees a slot hasn't landed yet). Distinct from
  // algorand_payment_failed so the copy can tell the user to wait / raise the
  // pool rather than just "try again". Recoverable: a slot frees as in-flight
  // tickets settle, or the user can top up the deposit in the funding modal.
  mbr_pool_exhausted: {
    kind: 'user',
    copy:
      'Too many messages are in flight for your network deposit. ' +
      'Wait a moment for an in-flight message to finish, or raise your network deposit in the funding panel.',
  },
  // open() reverted on a prepaid-pool guard AND the reactive re-ensure could NOT
  // top the pool up because the wallet is short on ALGO (spendable ALGO < the
  // deposit + fees) — an ALGO shortfall specifically, NOT USDC and NOT genuine
  // concurrency. Distinct from mbr_pool_exhausted so the copy says "add ALGO"
  // (the actual fix) instead of "wait for an in-flight message". Recoverable
  // once the user funds more ALGO; routed to the composer blocker (BLOCKER_CODES).
  mbr_pool_underfunded: {
    kind: 'user',
    copy:
      'Your wallet needs a little more ALGO to open a payment slot for this message. ' +
      'Add ALGO to your wallet (your USDC balance is unaffected), then try again.',
  },
  // A node found no escrow-app opt-in for this account: the first MBR deposit
  // hadn't confirmed when the reserve reached it, or the deposit was closed in
  // another tab. The SDK reads the opt-in again on the next send and deposits
  // if it's gone (for a deposit closed elsewhere, from zerosignal 0.5.1).
  payer_not_opted_in: {
    kind: 'user',
    copy: 'Your network deposit isn’t in place yet, so no operator would take this message. Try again in a moment.',
  },
  // ---------------------------------------------------------------------------
  // Fail-closed verification of the reserve response, before anything is
  // paid, so a forged or tampered reserve response surfaces as a clean
  // catalog hit without burning ALGO.
  // ---------------------------------------------------------------------------
  // The ticket's Ed25519 signature didn't verify under the operator's
  // on-chain signing key. Same UX shape as ticket_invalid — retry on a
  // fresh reserve.
  ticket_signature_invalid: {
    kind: 'user',
    copy: "The reservation ticket couldn't be verified. Please try again.",
  },
  // sha256(K_response) ≠ ticket.commit_k. The operator wrapped a
  // K that doesn't match the one they committed to in the ticket. Same
  // UX shape — recoverable by retrying.
  commit_k_mismatch: {
    kind: 'user',
    copy: "The server's response key didn't match the reservation. Please try again.",
  },
  // The on-chain operator box is missing for the operator_id the node
  // returned. Either the node is impersonating an operator that doesn't
  // exist, or local algod is reading a stale chain. Don't auto-retry.
  operator_box_missing: {
    kind: 'user',
    copy: 'Operator not found on chain.',
  },
  // An operator misbehaving on the sealed path. The copy says try again
  // rather than naming it: a retry may land elsewhere.
  operator_unsealed_response: {
    kind: 'user',
    copy: "The operator's response wasn't formatted correctly. Please try again — a different operator may handle it.",
  },
  // Proxy detected an inconsistency in the operator's response (session-key
  // derivation, envelope-vs-content mismatch, signature mismatch, etc.).
  // Server-side fault; user recovers by retrying.
  operator_inconsistent_response: {
    kind: 'user',
    copy: "The operator's response didn't pass consistency checks. Please try again — a different operator may handle it.",
  },
  // A relay brought back something the node neither sealed nor signed, after the
  // turn was paid. The operator may have served it, so the copy blames neither
  // it nor the message.
  unverified_response: {
    kind: 'user',
    copy:
      "The reply came back through a relay and couldn't be verified, so it isn't shown. " +
      'You may be charged for it. Please try sending the message again.',
  },
  // Tool-opt-in validator (handlers.go) rejected a request asking for a
  // builtin tool the operator doesn't recognise. Same UX shape as the
  // operator_*_response cluster — recovery is to try a different model.
  unknown_builtin_tool: {
    kind: 'user',
    copy: "The operator doesn't recognize a tool this conversation needs. Try a different model — a different operator may handle it.",
  },
  // Operator's upstream LLM backend is unreachable — the node refuses the
  // reserve with 503 `provider_unavailable` (and advertises zero models on
  // /v1/zs/details in that state, per proto SPEC §3a). Arrives over the wire
  // on the reserve error body. The dispatch failover
  // loop treats it as fail-over-to-next-candidate (not in FAILOVER_TERMINAL_CODES),
  // so this copy only ever surfaces when EVERY operator serving the model is
  // down — recoverable by retry once one recovers.
  provider_unavailable: {
    kind: 'user',
    copy: 'The model is temporarily unavailable. Please try again — a different operator may handle it.',
  },
  // The provider failed after the stream opened, so the code arrives on an SSE
  // `error` frame with no status.
  provider_error: {
    kind: 'user',
    copy: 'The model returned an error. Please try sending the message again.',
  },
  // Upstream provider was overloaded/rate-limited (429/502/503/504) and the
  // node's own bounded retry couldn't ride it out. Emitted by zs-node's
  // error-code normalizer (internal/server/errors.go) in place of the vendor's
  // unmappable code. Distinct from provider_error so the copy can tell the user
  // it's a transient busy state worth retrying shortly rather than a model
  // fault. Recoverable by retry.
  provider_overloaded: {
    kind: 'user',
    copy: 'The service is busy right now. Please try again in a moment.',
  },
  // Upstream stream ended without a terminal frame — the provider hung up
  // partway through. Recoverable by retrying.
  upstream_truncated: {
    kind: 'user',
    copy: 'The model stopped responding mid-reply. Please try sending the message again.',
  },
  // The client's own read of the same failure one hop out: the SSE body ended
  // without response.completed / .incomplete / .failed, so the reply may be
  // cut short. Raised by the SDK's StreamDecoder, never sent by a node.
  stream_interrupted: {
    kind: 'user',
    copy: 'The reply was cut off before it finished. Please try sending the message again.',
  },
  // The same break, when the page sat in the background through it: a phone
  // closes a suspended browser's connection, and the copy can say what to do
  // differently. Raised by the client (the conversation listener), never by a
  // node or the SDK, and kept a code of its own so diagnostics can tell the
  // two apart.
  [BACKGROUND_INTERRUPTION_CODE]: {
    kind: 'user',
    copy:
      'The reply was cut off while ZeroSignal was in the background. Keep it open until the ' +
      'reply finishes, then try sending the message again.',
  },
}

/** The payload for a link break the page was backgrounded through. */
export function backgroundInterruptionPayload(): ErrorPayload {
  return {
    ...SERVER_ERROR_CATALOG[BACKGROUND_INTERRUPTION_CODE],
    code: BACKGROUND_INTERRUPTION_CODE,
  }
}

// Carries structured server-error info up out of the streaming pipeline so the
// listener can map it through the catalog. `code` mirrors the OpenAI-shape
// error body's `error.code`; `status` is the HTTP status if known. Subclassing
// Error keeps wrap-by-cause / instanceof checks simple.
export class ZsServerError extends Error {
  readonly code: string | null
  readonly status: number | undefined
  // Milliseconds the server asked the client to wait before retrying.
  // Populated from the SDK error's retryAfter (fromZsError), which carries
  // the node's `Retry-After`. `toErrorPayload` converts this
  // relative value to an absolute `retryAfterAt` on the payload at the
  // moment the throw is caught — keeping the wall-clock conversion at
  // the seam means callers don't have to worry about freshness drift.
  readonly retryAfterMs: number | undefined
  // The SDK's error for a turn the SDK ran, whose kind decides failover
  // (dispatch-failure.ts); code is then the catalog's name for it.
  readonly zs: ZsError | undefined

  constructor(opts: {
    code: string | null
    message: string
    status?: number
    retryAfterMs?: number
    zs?: ZsError
  }) {
    super(opts.message, opts.zs === undefined ? undefined : { cause: opts.zs })
    this.name = 'ZsServerError'
    this.code = opts.code
    this.status = opts.status
    this.retryAfterMs = opts.retryAfterMs
    this.zs = opts.zs
  }
}

// The SDK's own codes, under the catalog entry for the same condition. A
// node's code passes through unchanged.
const SDK_CODE_ALIASES: Readonly<Record<string, string>> = {
  spend_cap_exceeded: 'insufficient_balance',
  // The open was refused for funds: the chain's answer to the same check.
  wallet_unfunded: 'insufficient_balance',
  wallet_open: 'algorand_payment_failed',
  ticket_price_rejected: 'ticket_price_exceeded',
  operators_busy: 'no_capacity',
  operators_unreachable: 'reserve_unreachable',
  upstream_unreachable: 'reserve_unreachable',
  read_upstream: 'stream_interrupted',
  no_compatible_operator: 'no_operator',
  no_pinned_operator: 'no_operator',
  no_funded_operator: 'no_operator',
  no_tool_capacity: 'no_operator',
  no_tee_capacity: 'no_operator',
  no_ephemeral_capacity: 'forward_secrecy_unavailable',
  operator_ticket_reuse: 'operator_inconsistent_response',
}

/**
 * The ZsServerError for an SDK turn's error. A provider failure inside the
 * node's response carries the node's own code, which picks the copy, as it
 * did when the client read the stream itself.
 */
export function fromZsError(err: ZsError): ZsServerError {
  const provider = findError(err, ProviderError)
  const reply = findError(err, NodeReply)
  const code =
    err.code === 'upstream_error' && provider
      ? provider.code || null
      : (SDK_CODE_ALIASES[err.code] ?? err.code)
  return new ZsServerError({
    code,
    message: (err.code === 'upstream_error' && provider?.message) || err.message,
    // A single-body reply's own error carries its status on the provider's.
    status: reply?.status ?? (provider?.status || undefined),
    retryAfterMs: err.retryAfter,
    zs: err,
  })
}

function defaultPayload(message: string, code?: string): ErrorPayload {
  return {
    kind: 'user',
    copy: `An error occurred: ${message}`,
    ...(code ? { code } : {}),
  }
}

function lookup(code: string | null | undefined): CatalogEntry | null {
  if (!code) return null
  return SERVER_ERROR_CATALOG[code] ?? null
}

// Coerce any thrown value out of the streaming pipeline into a structured
// payload the slice can render. Catalog hits keep their canonical copy;
// everything else (network failures, persistence errors, codec failures)
// falls through to the default branch with the raw message.
export function toErrorPayload(err: unknown): ErrorPayload {
  // The connectors attested-only refusal is raised by the client, not a node,
  // and its copy lives with the rule that raises it (connectors/guardrails.ts).
  if (
    import.meta.env.VITE_ZS_CONNECTORS === '1' &&
    err instanceof ZsServerError &&
    (err.code === 'connector_attested_required' || err.code === 'connector_attestation_pending')
  ) {
    return { kind: 'user', code: err.code, copy: err.message }
  }
  if (err instanceof ZsServerError) {
    const hit = lookup(err.code)
    const retryAfterAt =
      typeof err.retryAfterMs === 'number' ? Date.now() + err.retryAfterMs : undefined
    if (hit) {
      return {
        ...hit,
        code: err.code ?? undefined,
        ...(retryAfterAt !== undefined ? { retryAfterAt } : {}),
      }
    }
    return {
      ...defaultPayload(err.message, err.code ?? undefined),
      ...(retryAfterAt !== undefined ? { retryAfterAt } : {}),
    }
  }

  if (err instanceof Error) return defaultPayload(err.message)
  return defaultPayload(String(err))
}

export function payloadFromMessage(message: string, kind: ErrorKind = 'user'): ErrorPayload {
  return { kind, copy: message }
}

// Route an ErrorPayload to its UI surface. Developer-kind errors always
// route to 'dev' regardless of code; a small explicit allowlist of codes
// routes to 'blocker'; everything else is per-turn.
export function categorizeError(payload: ErrorPayload): ErrorBucket {
  if (payload.kind === 'developer') return 'dev'
  if (payload.code && BLOCKER_CODES.has(payload.code)) return 'blocker'
  return 'turn'
}
