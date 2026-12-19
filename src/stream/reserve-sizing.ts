// Reserve-sizing helpers for the client. The ALGORITHM is the shared,
// golden-vectored proto implementation (@txnlab/zs-proto/tokenize — mirrored
// Go↔TS and pinned by proto/testdata/tokenize_vectors.json): the client
// consumes it directly rather than carrying a parallel copy, so it can never
// drift from the node's inference-time re-measurement (a drift there would get
// an honest client's request rejected / cut off). Only the *default* values a
// caller passes when the operator advertises none live here — caller-side
// policy mirrored from the node's zs.reserve defaults, exactly like
// proto/go/zs/tokenize/reserve.go + proto/go/zs/handler. See SPEC §3a
// "Input-token bound".

// Deliberately NOT re-exported: `bodyHasTools` (the over-broad predicate this
// module replaced with bodyDrivesServerSideToolGrowth — re-exporting it invites
// the exact bug that was just removed) and `inputTokenBoundV2` (callers must go
// through inputTokenBoundVersion so the target's advertised version decides).
export {
  inputTokenBound,
  inputTokenBoundVersion,
  reserveInputCount,
  BOUND_VERSION_1,
  BOUND_VERSION_2,
} from '@txnlab/zs-proto/tokenize'
export { usesTightInputBound } from '@txnlab/zs-proto/wire'

/** Whether the request body carries a tool that grows the SERVING side's
 *  context — the signal that adds tool-loop headroom to the reserve.
 *
 *  Deliberately narrower than `bodyHasTools`, which this path used to use: a
 *  caller-executed function tool (our own docs-retrieval tool, or a coding
 *  agent's client-side MCP tools) grows nothing on the serving side, because the
 *  caller runs it and re-issues a request that is measured and paid for on its
 *  own. Sizing headroom off "any tools at all" escrowed
 *  `max_tool_iterations x tool_headroom_per_iteration` — 80,000 tokens at the
 *  node's defaults — for a loop that structurally cannot run, and made the
 *  client size the same request differently from the proxy. */
export { bodyDrivesServerSideToolGrowth } from '@txnlab/zs-proto/inject'

/** Floor a reserve's input_count never drops below. A node never raises
 *  input_count, but one built before that floored it at min_input_count
 *  (default 256), and the payer refuses a signed count past its own + 10%, so
 *  flooring here keeps a short request reservable on those nodes. Drop it once
 *  they are gone. A declared context window still caps above it. */
export const RESERVE_MIN_INPUT_COUNT = 256

/** Fallback per-tool-loop-iteration headroom when the operator advertises none
 *  (pre-field node). Matches the node's zs.reserve.tool_headroom_per_iteration
 *  default and the proxy's `defaultToolHeadroomPerIteration`.
 *
 *  There is deliberately no matching fallback for the iteration *count*: like
 *  the proxy (proto/go/zs/dispatch.go reserveInputCount, which
 *  uses `op.MaxToolIters` with no default → 0), a caller that has no advertised
 *  `max_tool_iterations` passes 0 (no tool headroom). The node re-caps and
 *  reconciles actual usage, so this keeps client and proxy reserves identical. */
export const DEFAULT_TOOL_HEADROOM_PER_ITERATION = 4000
