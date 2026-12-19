// Build-time configuration for the ZeroSignal stream client.
//
// The picker is the source of truth for `(baseUrl, model)`
// on every chat surface — the resolved operator + model + probe-derived
// `contextWindow` / `maxOutputTokens` get mirrored into
// `getActiveOperatorBinding()` (operators/active-binding.ts) by the
// React-side sync component, and this module reads the binding.
//
// The configured URL is treated as the node's **base** — the OpenAI SDK will
// append `/v1/responses`, `/v1/models`, etc. to it.
//
// There are deliberately no env-var overrides here for the operator
// binding, encryption, idle timeout, or `reasoning.summary`. A
// build-time constant cannot track what an operator actually serves,
// so an override silently disagrees with the live fleet instead of
// failing loudly — the failure mode that motivated removing every one
// of them. Encryption in particular is unconditional: the node rejects
// plaintext.
//
// `DEFAULT_MAX_OUTPUT_TOKENS` is a pure in-code constant (NOT an env
// knob) — used only when the operator probe didn't declare a
// `models[].max_output_tokens`.

import { DEFAULT_MAX_OUTPUT_CEILING, deriveMaxOutput } from '@txnlab/zs-proto/selection'

import {
  getActiveOperatorBinding,
  type ActiveOperatorBinding,
} from '../operators/active-binding.ts'

export interface StreamEndpointConfig {
  url: string
  model: string
  /** Operator id the active binding resolved to: with `nodeId`, the node the
   *  turn's rounds are pinned to. */
  operatorId: bigint
  /** Node id within `operatorId` the active binding resolved to. The bound
   *  node can be a non-lowest sibling, e.g. the image-tool-capable one. */
  nodeId: bigint
  /** Worst-case completion reservation. Probe-declared via the active
   *  binding when available; falls back to `DEFAULT_MAX_OUTPUT_TOKENS`
   *  in code (NOT env) so a misconfigured deploy can't silently send a
   *  number that disagrees with the operator's reality. */
  maxOutputTokens: number
}

/** In-code fallback for the admission layer's `max_output_tokens`
 *  requirement — applied only when the operator probe doesn't declare
 *  `models[].max_output_tokens`. Hardcoded (not env-tunable) so a
 *  missing env var on Vercel can't silently substitute a different
 *  number. Exported so the composer-side gate (which reads directly
 *  from `sel.modelInfo`) can apply the same fallback as the pipeline.
 *
 *  It is proto's `DEFAULT_MAX_OUTPUT_CEILING`, the same ceiling the proxy
 *  passes, because the eligibility check runs on the DERIVED number: when this
 *  was 4096 against the proxy's 32000, at ctx 32768 with 28000 input the client
 *  kept an operator the proxy dropped.
 *
 *  Raising it 4096 → 32768 is not free, and the cost is real money held rather
 *  than spent. The derived number sizes `max_output_count`, which sets
 *  `max_price`, which is what each turn LOCKS in escrow — roughly $0.20 per turn
 *  at a $6/1M output rate instead of $0.025. Settlement bills actual usage and
 *  refunds the rest, but the lock stands for the life of the ticket, so a given
 *  deposit backs about an eighth as many concurrent turns as it used to. Two
 *  surfaces move with it: `modelFloorMicroUsdc` (whether a model reads as
 *  affordable at all) and `useLowBalance` (the blocker). Both are downstream of
 *  `deriveMaxOutputTokens`, so neither needs its own constant — but both change
 *  visibly the moment this one does.
 *
 *  It applies ONLY to models whose operator declares no `max_output_tokens`: a
 *  declared cap is returned verbatim ahead of the derivation. Shrinking that
 *  population is what `zs-node init`'s Sizing step and `zs-node doctor`'s
 *  missing-ceiling check are for. If this starts biting users, the fix is
 *  operators declaring ceilings — not re-splitting this constant, which is the
 *  routing divergence above. */
export const DEFAULT_MAX_OUTPUT_TOKENS = DEFAULT_MAX_OUTPUT_CEILING

/** Resolve the binding's worst-case completion reservation from the
 *  operator probe, via proto's `deriveMaxOutput` at the shared ceiling — the
 *  derivation the proxy runs and `selection_vectors.json` pins. A declared
 *  `max_output_tokens` wins verbatim (it doubles as the node's reserve cap);
 *  a bare `contextWindow` derives `clamp(floor(ctx / 4), 256, ceiling)` so a
 *  ~2K local node isn't hard-blocked at zero messages; neither gives the
 *  ceiling, which only reaches the wire `max_tokens` since the composer gate
 *  suppresses itself without a window.
 *
 *  This wrapper only maps what a probe can leave out — `null`, `undefined`,
 *  `NaN`, `Infinity` — to proto's "undeclared" (0). Proto takes plain numbers
 *  and returns a declared `Infinity` verbatim, which would size an unbounded
 *  escrow.
 *
 *  There is deliberately no reasoning-capable special case. One used to raise
 *  the ceiling to 32768 for thinking models, because a 4096 ceiling was routinely
 *  consumed entirely by chain-of-thought and left an empty answer (the glm-5.2
 *  blank-bubble report). The single ceiling IS that value now, so every model
 *  gets the headroom and there is no flag to thread — which also removes the
 *  bug class where one call site passed `reasoningCapable` and another didn't,
 *  making the composer gate and the wire `max_tokens` disagree.
 *
 *  Used at every site that reads `(contextWindow, maxOutputTokens)` from
 *  the probe so the composer gate and the pipeline's wire `max_tokens`
 *  always agree on the derived number. */
export function deriveMaxOutputTokens(
  contextWindow: number | null | undefined,
  declaredMaxOutputTokens: number | null | undefined,
): number {
  return deriveMaxOutput(
    finiteOrZero(contextWindow),
    finiteOrZero(declaredMaxOutputTokens),
    DEFAULT_MAX_OUTPUT_CEILING,
  )
}

function finiteOrZero(n: number | null | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) ? n : 0
}

export class StreamEndpointConfigUnavailableError extends Error {
  /** `reason` overrides the default text for a caller that knows WHY there
   *  is no destination. The `require_tee` refusal is the case: "pick an
   *  operator + model" is wrong advice when one is picked and the gate is
   *  what removed it. */
  constructor(reason?: string) {
    super(
      reason ??
        'No active operator binding — pick an operator + model in the chat composer before composing a request.',
    )
    this.name = 'StreamEndpointConfigUnavailableError'
  }
}

export function getStreamEndpointConfig(
  /** Optional per-turn binding override. When supplied, the caller's
   *  binding wins over the module-level mirror — the seam auto mode uses to dispatch
   *  an auto-mode turn against the router's resolved (operator, model)
   *  without mutating the global picker state. */
  bindingOverride?: ActiveOperatorBinding | null,
): StreamEndpointConfig {
  const binding = bindingOverride ?? getActiveOperatorBinding()
  if (!binding) throw new StreamEndpointConfigUnavailableError()

  // No seal key here: the SDK seals to the node's key as its registry holds
  // it, and re-probes a stale one itself.
  return {
    url: binding.baseUrl,
    model: binding.modelId,
    operatorId: binding.operatorId,
    nodeId: binding.nodeId,
    maxOutputTokens: deriveMaxOutputTokens(binding.contextWindow, binding.maxOutputTokens),
  }
}
