// What one connector turn may spend: rounds, calls, result characters, tool
// time and money. Sized from the model's context window, so a 1M model reads
// more than a 128K one, and re-checked before every tool phase against the
// request as it has grown, so no round's body can pass what the node accepts.
//
// Two measures of "how full", on purpose. The budget is SIZED with the app's
// own token estimator (estimateProjectedTokens, chars/4), the number the
// context meter and compaction use, which tracks answer quality. The HARD
// check is the reserve bound (bytes/2 over the whole JSON body), because that
// is what the node re-measures before any upstream call
// (zs-node internal/server/input_budget.go), and mid-turn a refusal is a
// paid turn with no answer. A pre-9.11 node refuses a body over
// 1.1 × (window − max output). A 9.11 node forwards one up to
// CEILING_FORWARD_FACTOR × that and lets the upstream's tokenizer decide, so
// there the limit is the factor, the same one the SDK's fit filter uses
// (fitsContextWindowFor). For prose the bound reads about twice the estimate,
// so on an old node in a long chat it is the bound that binds. On a new one the
// estimator is the only measure of the real limit, so it binds there, and the
// read floor (TURN_READ_FLOOR_CHARS) does not apply.
//
// Pure apart from the spend probe the caller hands in. Reached only through
// chat-connectors.ts, which the pipeline loads by dynamic import under the
// connectors flag.

import type { ResponseCreateParamsStreaming } from 'openai/resources/responses/responses'
import { BYTES_PER_TOKEN, CEILING_FORWARD_FACTOR } from '@txnlab/zs-proto/tokenize'

import { CHARS_PER_TOKEN, estimateProjectedTokens } from '../chat/context-window.ts'
import { inputTokenBoundVersion } from '../stream/reserve-sizing.ts'
import type { ChatVendorId } from './chat-allowlist.ts'

/** Rounds in a turn that offers connector tools: 5 tool rounds and the answer. */
export const CONNECTOR_MAX_ROUNDS = 6
/** Vendor calls per turn, across every connector. */
export const CONNECTOR_TURN_MAX_CALLS = 16
/** Vendor calls per turn to one connector: a guard on its rate limits. */
export const CONNECTOR_VENDOR_MAX_CALLS = 8

/** The turn's result budget is this share of the context left free. */
export const RESULT_BUDGET_FRACTION = 0.3
/** Sized for the 128K model on a fresh chat (the catalog's smallest window). */
export const RESULT_BUDGET_FLOOR_CHARS = 100_000
export const RESULT_BUDGET_CEILING_CHARS = 400_000
/** Results never take more than this share of the free context in one phase:
 *  the estimator under-counts JSON and code, and the answer needs the rest. */
export const CONTEXT_ROOM_FRACTION = 0.5
/** One call's result, at most. */
export const PER_CALL_MAX_CHARS = 40_000
/** Today's per-call cap: no call gets less while the budget lasts. */
export const PER_CALL_FLOOR_CHARS = 12_000
/** Less room than this and a call is refused rather than shown a sliver. */
export const MIN_CALL_CHARS = 2_000
/** Wall time spent in vendor calls (never in approval waits) before the turn
 *  must answer. */
export const TOOL_TIME_BUDGET_MS = 180_000
/** The catalog's smallest window, assumed when a model declares none. */
export const ASSUMED_CONTEXT_WINDOW = 128_000
/** Bound tokens kept back for the calls and notes later rounds add. */
export const BOUND_MARGIN_TOKENS = 2_048
/** A result's JSON-escaped bytes per character, for converting bound room into
 *  an allowance. Prose runs about 1.02–1.05. Denser text (JSON's quotes, short
 *  lines, CJK) is cut to fit by the exact byte check in `record`, so assuming
 *  more here would only take room from every ordinary read. */
export const BOUND_BYTES_PER_CHAR = 1.05
/**
 * What a turn could read before this budget (4 calls × 12k), and what a long
 * chat still gets wherever the node's limit can take it: the estimator's room
 * may shrink below it, the node's may not be passed. Not on a node that
 * defers fit to its upstream: its bound limit is three times the real one, so
 * a floor past the estimator's room would carry the next round over the
 * window, and that refusal comes after the tool round was paid.
 */
export const TURN_READ_FLOOR_CHARS = 48_000
/**
 * The most this turn's results may add to what later rounds re-bill, in USD:
 * characters ÷ 4 × the input rate × the rounds they would still ride, fee
 * included. Binds only on pricey models (a flash model spends cents). A hard
 * stop for now: the spend-guard PR replaces it with a visible pause and "Keep
 * looking".
 */
export const CONNECTOR_TURN_RESULT_SPEND_CAP_USD = 1.0

// The function_call_output item around an output string, as JSON.
const OUTPUT_ITEM_OVERHEAD_BYTES = 96

/** Why a call was not run. `reading` and `spend` are the reading budget. */
export type RefusalReason =
  | 'calls'
  | 'vendor-calls'
  | 'time'
  | 'rate-limited'
  | 'balance'
  | 'reading'
  | 'spend'

/** The word the thread keeps for a refused call. */
export function decisionFor(reason: RefusalReason): 'limit' | 'budget' {
  return reason === 'reading' || reason === 'spend' ? 'budget' : 'limit'
}

export interface TurnSpend {
  /** Spendable µUSDC now, or null when it can't be read (the check then fails open). */
  spendable(): Promise<bigint | null>
  /** Worst-case max_price (µUSDC) of a round whose body measures `boundTokens`. */
  roundCost(boundTokens: number): bigint
  /** What one input token is billed (µUSDC, fee included) at this input size; 0 unpriced. */
  inputMicroUsdcPerToken(boundTokens: number): number
}

export interface TurnBudgetOptions {
  /** The model's declared window; null when it declares none. */
  contextWindow: number | null
  maxOutputTokens: number
  /** The reserve's bound version for this node (reserve-sizing.ts). */
  boundVersion: number
  /** The node forwards a body over its input ceiling (defersFitToUpstream). */
  defersFit: boolean
  spend?: TurnSpend | null
}

/**
 * The bound, in tokens, a body may measure before the node refuses it. The
 * node's input_budget_tolerance is left out, as the SDK leaves it out: the
 * payer can't see the operator's setting.
 */
export function boundLimitTokens(
  contextWindow: number,
  maxOutputTokens: number,
  defersFit: boolean,
): number {
  const ceiling = Math.max(0, contextWindow - maxOutputTokens)
  return defersFit ? CEILING_FORWARD_FACTOR * ceiling : ceiling
}

export interface ResultBudgetNumbers {
  /** The turn's result budget, in characters. */
  turnChars: number
  /** Room by the estimator: CONTEXT_ROOM_FRACTION of what is free. */
  estRoomChars: number
  /** Room by the node's bound; Infinity when no window is declared (the node doesn't cap). */
  boundRoomChars: number
  /** TURN_READ_FLOOR_CHARS, or 0 where it does not apply. */
  readFloorChars: number
}

/**
 * The budget for a request that measures `estTokens` by the estimator and
 * `boundTokens` by the reserve bound. Exported so the numbers in the plan's
 * table are pinned by tests.
 */
export function resultBudgetNumbers(args: {
  contextWindow: number | null
  maxOutputTokens: number
  estTokens: number
  boundTokens: number
  defersFit: boolean
}): ResultBudgetNumbers {
  const declared = args.contextWindow !== null && args.contextWindow > 0
  const window = declared ? (args.contextWindow as number) : ASSUMED_CONTEXT_WINDOW
  const free = Math.max(0, window - args.estTokens - args.maxOutputTokens)
  const turnChars = declared
    ? Math.min(
        RESULT_BUDGET_CEILING_CHARS,
        Math.max(RESULT_BUDGET_FLOOR_CHARS, RESULT_BUDGET_FRACTION * free * CHARS_PER_TOKEN),
      )
    : RESULT_BUDGET_FLOOR_CHARS
  const estRoomChars = CONTEXT_ROOM_FRACTION * free * CHARS_PER_TOKEN
  const boundRoomChars = declared
    ? (Math.max(
        0,
        boundLimitTokens(args.contextWindow as number, args.maxOutputTokens, args.defersFit) -
          args.boundTokens -
          BOUND_MARGIN_TOKENS,
      ) *
        BYTES_PER_TOKEN) /
      BOUND_BYTES_PER_CHAR
    : Infinity
  const readFloorChars = declared && args.defersFit ? 0 : TURN_READ_FLOOR_CHARS
  return { turnChars: Math.floor(turnChars), estRoomChars, boundRoomChars, readFloorChars }
}

/** What the budget allows in all at the first phase: the turn's budget, or
 *  less where the context can't take it, but never less than today's turn
 *  while the node's limit takes that. The plan's table, in one number. */
export function effectiveBudgetChars(n: ResultBudgetNumbers): number {
  return Math.floor(
    Math.min(n.turnChars, n.boundRoomChars, Math.max(n.estRoomChars, n.readFloorChars)),
  )
}

export type Allowance = { ok: true; chars: number } | { ok: false; reason: RefusalReason }

/** Which term set the last allowance, or refused: the journal's `bindingLimit`. */
type Binding = 'per-call' | 'turn' | 'estimate' | 'bound' | 'balance' | 'spend' | RefusalReason

interface Phase {
  estRoomChars: number
  readFloorChars: number
  boundRoomBytes: number
  boundTokens: number
  charsUsed: number
  /** Bound bytes this phase's outputs add, results and every other text alike. */
  bytesUsed: number
  /** Bytes held for outputs not produced yet (a static tool's, at its most). */
  reservedBytes: number
  /** Bound bytes the next round can carry and still be paid for; Infinity when unknown. */
  affordBytes: number
  /** The same, with one more lookup round after it; Infinity when unknown. */
  twoRoundBytes: number
  /** Rounds a result added now would still ride. */
  roundsLeft: number
}

export interface ConnectorTurnBudget {
  /** Before a phase's calls run: sizes the budget from the request the next
   *  round would carry (its calls in, its outputs not yet). */
  beginPhase(
    request: ResponseCreateParamsStreaming,
    round: number,
    maxRounds: number,
  ): Promise<void>
  /** Plan time, in call order: may this vendor call be asked for and run? Holds a slot if so. */
  admit(vendorId: ChatVendorId): RefusalReason | null
  /** A held slot the user declined: it never reaches the vendor. */
  release(vendorId: ChatVendorId): void
  /** Run time: the characters this call may return, or why it may not run. */
  allowance(): Allowance
  /** Run time, once the call is going to the vendor. */
  startCall(vendorId: ChatVendorId): RefusalReason | null
  addToolMs(ms: number): void
  markRateLimited(vendorId: ChatVendorId): void
  /** Counts a result against the budget; returns it, cut if it wouldn't fit the node's bound. */
  record(output: string): string
  /**
   * Counts any other text the next round carries (a refusal, a failure, a
   * docs or table output) against the node's bound only: it isn't reading,
   * but it rides the same body.
   */
  account(text: string): void
  /** Holds (or, negative, frees) room for outputs still to come this phase, in characters. */
  reserve(chars: number): void
  /** Whether this vendor's tools can be offered in the next round. */
  available(vendorId: ChatVendorId): boolean
  summary(): TurnBudgetSummary
}

export interface TurnBudgetSummary {
  calls: number
  refused: Partial<Record<RefusalReason, number>>
  resultChars: number
  budgetChars: number | null
  toolMs: number
  bindingLimit: Binding | null
  projectedResultSpendMicroUsdc: number
}

function jsonBytes(text: string): number {
  return new TextEncoder().encode(JSON.stringify(text)).length
}

// The largest `extra` bound tokens in [0, hi] with fits(extra), for a monotone
// fits; -1 when even 0 doesn't fit.
function largestFitting(hi: number, fits: (extra: number) => boolean): number {
  if (!fits(0)) return -1
  let lo = 0
  let top = Math.max(0, Math.floor(hi))
  if (fits(top)) return top
  while (top - lo > 1) {
    const mid = Math.floor((lo + top) / 2)
    if (fits(mid)) lo = mid
    else top = mid
  }
  return lo
}

// Beyond any real round: the search's upper end when no window caps it.
const UNCAPPED_SEARCH_TOKENS = 8_000_000

export function createConnectorTurnBudget(opts: TurnBudgetOptions): ConnectorTurnBudget {
  const vendorCalls = new Map<ChatVendorId, number>()
  const rateLimited = new Set<ChatVendorId>()
  const refused: Partial<Record<RefusalReason, number>> = {}
  let calls = 0
  let used = 0
  let toolMs = 0
  let turnChars: number | null = null
  let phase: Phase | null = null
  let binding: Binding | null = null
  let projectedSpend = 0
  // Slots admitted this phase and not yet run or declined, by vendor. Reset
  // each phase: an admitted call the turn never reached (it ended at a
  // prompt) holds nothing into the next.
  let pending = new Map<ChatVendorId, number>()

  const refuse = (reason: RefusalReason): RefusalReason => {
    refused[reason] = (refused[reason] ?? 0) + 1
    binding = reason
    return reason
  }
  const pendingFor = (v: ChatVendorId) => pending.get(v) ?? 0
  const pendingTotal = () => [...pending.values()].reduce((n, c) => n + c, 0)

  function perCharSpend(): number {
    if (!opts.spend || !phase) return 0
    return (
      (opts.spend.inputMicroUsdcPerToken(phase.boundTokens) / CHARS_PER_TOKEN) * phase.roundsLeft
    )
  }

  // What is left for results, as the smallest of every room, with the term
  // that set it. Without a phase (a call outside the loop) only the turn's
  // floor applies.
  function rooms(): { left: number; room: number; roomBy: Binding; afford: number; spend: number } {
    const left = (turnChars ?? RESULT_BUDGET_FLOOR_CHARS) - used
    if (!phase) return { left, room: Infinity, roomBy: 'turn', afford: Infinity, spend: Infinity }
    // The estimator's room, but never below what is left of today's turn.
    const estLeft = Math.max(phase.estRoomChars - phase.charsUsed, phase.readFloorChars - used)
    const taken = phase.bytesUsed + phase.reservedBytes
    const boundLeft = (phase.boundRoomBytes - taken) / BOUND_BYTES_PER_CHAR
    const room = Math.min(estLeft, boundLeft)
    const afford = (phase.affordBytes - taken) / BOUND_BYTES_PER_CHAR
    const perChar = perCharSpend()
    const capMicro = CONNECTOR_TURN_RESULT_SPEND_CAP_USD * 1_000_000
    const spend = perChar > 0 ? (capMicro - projectedSpend) / perChar : Infinity
    return { left, room, roomBy: estLeft <= boundLeft ? 'estimate' : 'bound', afford, spend }
  }

  // The reading checks both plan time and run time make.
  function readingRefusal(): RefusalReason | null {
    const r = rooms()
    if (r.left < MIN_CALL_CHARS || r.room < MIN_CALL_CHARS) return 'reading'
    if (r.afford < MIN_CALL_CHARS) return 'balance'
    if (r.spend < MIN_CALL_CHARS) return 'spend'
    return null
  }

  function callRefusal(v: ChatVendorId, held: number, heldTotal: number): RefusalReason | null {
    if (rateLimited.has(v)) return 'rate-limited'
    if (toolMs >= TOOL_TIME_BUDGET_MS) return 'time'
    if (calls + heldTotal >= CONNECTOR_TURN_MAX_CALLS) return 'calls'
    if ((vendorCalls.get(v) ?? 0) + held >= CONNECTOR_VENDOR_MAX_CALLS) return 'vendor-calls'
    return null
  }

  return {
    async beginPhase(request, round, maxRounds) {
      const est =
        estimateProjectedTokens(
          (Array.isArray(request.input) ? request.input : []) as Parameters<
            typeof estimateProjectedTokens
          >[0],
        ) + Math.ceil(JSON.stringify(request.tools ?? []).length / CHARS_PER_TOKEN)
      const bound = inputTokenBoundVersion(
        new TextEncoder().encode(JSON.stringify(request)),
        opts.boundVersion,
      )
      const numbers = resultBudgetNumbers({
        contextWindow: opts.contextWindow,
        maxOutputTokens: opts.maxOutputTokens,
        estTokens: est,
        boundTokens: bound,
        defersFit: opts.defersFit,
      })
      turnChars ??= numbers.turnChars
      let affordBytes = Infinity
      let twoRoundBytes = Infinity
      if (opts.spend) {
        const spend = opts.spend
        const spendable = await spend.spendable().catch(() => null)
        if (spendable !== null) {
          const cap =
            opts.contextWindow !== null && opts.contextWindow > 0
              ? Math.max(
                  0,
                  boundLimitTokens(opts.contextWindow, opts.maxOutputTokens, opts.defersFit) -
                    bound,
                )
              : UNCAPPED_SEARCH_TOKENS
          // A further lookup round after the next one carries at least one
          // floor-sized result more.
          const nextLookup = Math.ceil(
            (PER_CALL_FLOOR_CHARS * BOUND_BYTES_PER_CHAR) / BYTES_PER_TOKEN,
          )
          const one = largestFitting(cap, (x) => spend.roundCost(bound + x) <= spendable)
          const two = largestFitting(
            cap,
            (x) =>
              spend.roundCost(bound + x) + spend.roundCost(bound + x + nextLookup) <= spendable,
          )
          affordBytes = one < 0 ? -1 : one * BYTES_PER_TOKEN
          twoRoundBytes = two < 0 ? -1 : two * BYTES_PER_TOKEN
        }
      }
      phase = {
        estRoomChars: numbers.estRoomChars,
        readFloorChars: numbers.readFloorChars,
        boundRoomBytes:
          numbers.boundRoomChars === Infinity
            ? Infinity
            : numbers.boundRoomChars * BOUND_BYTES_PER_CHAR,
        boundTokens: bound,
        charsUsed: 0,
        bytesUsed: 0,
        reservedBytes: 0,
        affordBytes,
        twoRoundBytes,
        roundsLeft: Math.max(1, maxRounds - round),
      }
      pending = new Map()
    },

    admit(v) {
      const held = pendingFor(v)
      const reason = callRefusal(v, held, pendingTotal()) ?? readingRefusal()
      if (reason) return refuse(reason)
      pending.set(v, held + 1)
      return null
    },

    release(v) {
      const held = pendingFor(v)
      if (held > 0) pending.set(v, held - 1)
    },

    allowance() {
      if (toolMs >= TOOL_TIME_BUDGET_MS) return { ok: false, reason: refuse('time') }
      const reading = readingRefusal()
      if (reading) return { ok: false, reason: refuse(reading) }
      const r = rooms()
      const terms: Array<[number, Binding]> = [
        [PER_CALL_MAX_CHARS, 'per-call'],
        [r.room, r.roomBy],
        [r.afford, 'balance'],
        [r.spend, 'spend'],
        [Math.max(PER_CALL_FLOOR_CHARS, r.left), 'turn'],
      ]
      const [chars, by] = terms.reduce((a, b) => (b[0] < a[0] ? b : a))
      binding = by
      return { ok: true, chars: Math.floor(chars) }
    },

    startCall(v) {
      const held = pendingFor(v)
      // A call the loop admitted holds a slot already, so the call counts
      // aren't checked again; one run outside the loop (the dev page) is. A
      // rate limit is, either way: a sibling admitted in the same phase may
      // have met it since.
      if (held > 0) {
        pending.set(v, held - 1)
        if (rateLimited.has(v)) return refuse('rate-limited')
      } else {
        const reason = callRefusal(v, 0, pendingTotal())
        if (reason) return refuse(reason)
      }
      calls += 1
      vendorCalls.set(v, (vendorCalls.get(v) ?? 0) + 1)
      return null
    },

    addToolMs(ms) {
      toolMs += Math.max(0, ms)
    },

    markRateLimited(v) {
      rateLimited.add(v)
    },

    record(output) {
      let out = output
      if (phase && phase.boundRoomBytes !== Infinity) {
        const limit =
          phase.boundRoomBytes - phase.bytesUsed - phase.reservedBytes - OUTPUT_ITEM_OVERHEAD_BYTES
        if (jsonBytes(out) > limit) out = fitToBytes(out, limit)
      }
      used += out.length
      if (phase) {
        phase.charsUsed += out.length
        phase.bytesUsed += jsonBytes(out) + OUTPUT_ITEM_OVERHEAD_BYTES
      }
      projectedSpend += out.length * perCharSpend()
      return out
    },

    account(text) {
      if (phase) phase.bytesUsed += jsonBytes(text) + OUTPUT_ITEM_OVERHEAD_BYTES
    },

    reserve(chars) {
      if (!phase) return
      const bytes =
        Math.sign(chars) * (Math.abs(chars) * BOUND_BYTES_PER_CHAR + OUTPUT_ITEM_OVERHEAD_BYTES)
      phase.reservedBytes = Math.max(0, phase.reservedBytes + bytes)
    },

    available(v) {
      if (callRefusal(v, 0, 0)) return false
      if (!phase) return true
      if (readingRefusal()) return false
      // Another lookup round only while the round after it can be paid too.
      return phase.bytesUsed + phase.reservedBytes <= phase.twoRoundBytes
    },

    summary: () => ({
      calls,
      refused: { ...refused },
      resultChars: used,
      budgetChars: turnChars,
      toolMs: Math.round(toolMs),
      bindingLimit: binding,
      projectedResultSpendMicroUsdc: Math.round(projectedSpend),
    }),
  }
}

/** Cut a result so its JSON string fits `limit` bytes, saying so. Dense text
 *  (CJK is 3 bytes a character) is the only way past the allowance's estimate. */
export function fitToBytes(text: string, limit: number): string {
  const note = (shown: number) =>
    `\n\n[Output cut to fit this turn's reading budget: showing the first ${shown.toLocaleString(
      'en-US',
    )} of ${text.length.toLocaleString('en-US')} characters.]`
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (jsonBytes(text.slice(0, mid) + note(mid)) <= limit) lo = mid
    else hi = mid - 1
  }
  // Never between the halves of a surrogate pair.
  const code = text.charCodeAt(lo - 1)
  const cut = lo > 0 && code >= 0xd800 && code <= 0xdbff ? lo - 1 : lo
  return text.slice(0, cut) + note(cut)
}
