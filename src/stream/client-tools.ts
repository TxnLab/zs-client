// Client-executed tools: function tools the MODEL calls but THIS APP runs,
// locally, between paid inference rounds. Distinct from the operator's `zs_*`
// builtins, which the node executes server-side inside a single round and which
// the pipeline splices as bare `{ type }` entries.
//
// An internal map, not a registry: no plugin surface, no schema validation. The
// static tools are hand-written entries in CLIENT_TOOLS. The offered set is
// built per turn, because connector tools (src/connectors/) are the tool this
// map's static shape couldn't hold: their definitions come from the vendor's MCP
// `tools/list` at runtime, so the pipeline resolves them for the turn and passes
// them in beside the static entries. The value is still the shared round cap,
// the force-answer recovery and the per-tool caps, which connector tools get by
// being ordinary entries.

import type { ResponseCreateParamsStreaming, Tool } from 'openai/resources/responses/responses'
import { isConnectorToolName } from '../connectors/connector-name.ts'
import { recordJournalEvent } from '../diagnostics/journal.ts'
import { uniqueCallId } from '../state/conversation/response-item.ts'
import {
  DOCS_TOP_K,
  formatDocsResult,
  parseDocsQuery,
  retrieveDocs,
  zerosignalDocsToolDefinition,
} from '../docs-corpus/docs-retrieval.ts'
import { getDocsToolEnabled } from './docs-tool-toggle.ts'
import { QUERY_OUTPUT_CHARS, queryTableToolDefinition, runQueryTable } from '../tables/query.ts'
import type { ParsedTable } from '../tables/table.ts'

// Rounds per turn, counting the first, shared by every client tool. Every round
// is its own reserve → pay → settle and re-bills the whole history, so this is a
// cost cap, not a politeness limit. 3 is the bound the docs loop has always had
// (one retrieval round + one force-answer recovery round). Because the last
// round never offers client tools (it must answer), a tool can execute in at most
// maxRounds - 1 rounds per turn whatever its own cap says. A turn that offers
// connector tools passes its own, larger cap (connectors/turn-budget.ts). Must
// be ≥ 2: round 1 is built by the pipeline and always offers the client tools,
// so a cap of 1 would advertise tools the loop can never run.
export const MAX_CLIENT_TOOL_ROUNDS = 3

// One BM25 lookup per turn: a docs round re-bills the conversation (~1.3–1.8×
// measured), and chained lookups would stack. See
export const DOCS_TOOL_MAX_CALLS = 1

// Table queries per turn. Running one is free (it's local); what costs is the
// round each batch of calls rides, and MAX_CLIENT_TOOL_ROUNDS already bounds
// those. The cap bounds what saved outputs add to the conversation for good:
// 4 × QUERY_OUTPUT_CHARS at worst.
export const QUERY_TABLE_MAX_CALLS = 4

// What a tool that doesn't say how much it returns is held to, in a round
// that also runs budgeted tools: about three docs excerpts.
const UNBOUNDED_OUTPUT_CHARS = 12_000

/** Appended to the last tool output of a round after which no client tool is
 *  offered (caps spent, the recovery round, or the final round). */
export const OUT_OF_TOOLS_NOTE =
  '[No more tool calls are available this turn. Answer the user now from the results above.]'

/** A client-tool function_call captured off a round's `output_item.done`. */
export interface ClientToolCall {
  name: string
  callId: string
  arguments: string
  /** The display `tool_call` item this call surfaced as, for saving its output. */
  itemId: string
  /**
   * The message item that stands for THIS call: `itemId` when the call was the
   * first in the turn to use it, else `${itemId}:${callId}`. Nodes reuse item
   * ids across rounds (`fc_synthetic_0`), and the message keeps only the first
   * item per id, so a later call gets a seat of its own. Set by the loop.
   */
  seatId?: string
}

export interface ClientToolGate {
  suppressTools: boolean
  modelSupportsTools: boolean
  /** A queryable table, routed or whole, is in this request (src/rag/apply-retrieval.ts). */
  hasTables: boolean
}

export interface ClientToolContext {
  conversationId: string | null
  /** The assistant message this turn streams into: where a tool's prompt shows. */
  messageId?: string
  /** The tables `query_table` runs over: routed ones and qualifying whole ones. */
  tables: readonly ParsedTable[]
  /** The turn's abort signal, for tools that leave the device. */
  signal?: AbortSignal
}

/** The user's answer to "may this lookup run?". */
export type RequestDecision = 'allow' | 'deny' | 'expired'
/** The user's answer to "may this result go to the model?". */
export type ReviewDecision = 'send' | 'dont-send' | 'expired'
/** A call a limit refused: `budget` is the turn's reading budget, `limit` the rest. */
export type LimitDecision = 'limit' | 'budget'
/** How a call ended without its result reaching the model. */
export type CallDecision = 'denied' | 'not-sent' | 'expired' | 'not-run' | LimitDecision

/** A call a limit kept from running: what the model is told, and the word kept. */
export interface ToolRefusal {
  refused: LimitDecision
  output: string
}

// A user checkpoint around a tool (connectors only). The loop waits on it
// between paid rounds, which holds nothing: the round before has settled on its
// own and the next one reserves only when it is sent.
// Each function returns
// null when this call needs no decision (the setting is off, or the user
// already trusts the connector), and must reject when ctx.signal aborts.
export interface ToolApproval {
  request?(call: ClientToolCall, ctx: ClientToolContext): Promise<RequestDecision> | null
  /** `sentText` is exactly the function_call_output the next round would carry. */
  review?(
    call: ClientToolCall,
    sentText: string,
    ctx: ClientToolContext,
  ): Promise<ReviewDecision> | null
  /** The output a declined, withheld or unanswered call sends instead. */
  declinedOutput: string
}

export interface ClientTool {
  // Full-schema function tool. Unlike the bare-shape operator builtins, a
  // client tool must carry name + description + parameters itself.
  definition: {
    type: 'function'
    name: string
    description: string
    parameters: Record<string, unknown>
  }
  /** Executions per turn. The shared round cap can bind first. */
  maxCalls: number
  isOffered(gate: ClientToolGate): boolean
  /**
   * Runs the call locally; returns the function_call_output text, or a
   * refusal when a limit found at run time (a sibling spent the budget) kept
   * it from running.
   */
  execute(call: ClientToolCall, ctx: ClientToolContext): Promise<string | ToolRefusal>
  /**
   * Plan time, in call order, before anyone is asked: a refusal when a limit
   * of the tool's own (connector budgets) keeps this call from running.
   */
  admit?(call: ClientToolCall, ctx: ClientToolContext): ToolRefusal | null
  /** False once the tool's own budget can't run another call: withdrawn next round. */
  available?(): boolean
  /**
   * Its outputs are counted by its own budget (connectors). Every other
   * tool's outputs, and the texts the loop itself sends in a call's place,
   * are reported to `onPhaseText`, so that budget sees the whole next body.
   */
  budgeted?: boolean
  /** The most one output can run to: held against the budget's room until
   *  the output exists. */
  maxOutputChars?: number
  // What a call gets when it arrives after the tool was withdrawn (its cap is
  // spent, or the round didn't offer it). Dropping the call instead orphans it
  // and the turn ends with no answer (the glm-4.5-flash re-call case); pairing
  // it with an instruction to answer lets the recovery round complete the turn.
  forceAnswer: { output: string; journalType: string }
  // Keep the output with the assistant message so later turns replay it
  // (messagesToWireInput: a function_call pair, or an app record when the tool
  // isn't offered). Worth it only for small outputs that ground an answer's
  // numbers; a large one would re-bill on every later turn.
  saveOutput: boolean
  /** The footer reason when a turn in which this tool ran ends with no answer. */
  unansweredReason: string
  /** Asks the user before the call runs and/or before its result is sent. */
  approval?: ToolApproval
}

const DOCS_FORCE_ANSWER_OUTPUT =
  'Documentation retrieval is limited to one lookup per turn, and the relevant ' +
  'documentation has already been retrieved above. Do not call zerosignal_docs ' +
  "again. Answer the user's question now using the documentation already " +
  'provided; if it does not fully cover the question, say so plainly rather ' +
  'than searching again.'

const zerosignalDocsTool: ClientTool = {
  definition: zerosignalDocsToolDefinition,
  maxCalls: DOCS_TOOL_MAX_CALLS,
  // Its top hits, each a corpus chunk (the largest run under 4k), and the lead.
  maxOutputChars: DOCS_TOP_K * 4_000 + 500,
  // No operator advertisement: retrieval runs on-device, so only tool support
  // and the per-profile toggle gate it.
  isOffered: (gate) => !gate.suppressTools && gate.modelSupportsTools && getDocsToolEnabled(),
  execute: async (call, ctx) => {
    const query = parseDocsQuery(call.arguments)
    const hits = await retrieveDocs(query)
    recordJournalEvent({
      category: 'request',
      type: 'request:docs-retrieval',
      conversationId: ctx.conversationId,
      payload: { hits: hits.length },
    })
    return formatDocsResult(query, hits)
  },
  forceAnswer: { output: DOCS_FORCE_ANSWER_OUTPUT, journalType: 'request:docs-force-answer' },
  // Several K of retrieved docs text: replaying it every later turn would cost
  // far more than it grounds.
  saveOutput: false,
  unansweredReason: 'docs-unanswered',
}

const QUERY_TABLE_FORCE_ANSWER_OUTPUT =
  `query_table is limited to ${QUERY_TABLE_MAX_CALLS} queries per turn and that limit is reached, ` +
  'so this call was not run. Do not call query_table again this turn. Answer now from the query ' +
  "results already returned; if they don't cover the question, say which query is still needed."

const queryTableTool: ClientTool = {
  definition: queryTableToolDefinition,
  maxCalls: QUERY_TABLE_MAX_CALLS,
  // Every output, errors included, is cut to the cap (tables/query.ts).
  maxOutputChars: QUERY_OUTPUT_CHARS,
  // Offered only while a queryable table is in the request; the definition itself
  // is static so tools[] stays byte-stable, and the executor checks the id.
  isOffered: (gate) => !gate.suppressTools && gate.modelSupportsTools && gate.hasTables,
  execute: async (call, ctx) => {
    const started = performance.now()
    const { output, ok } = runQueryTable(call.arguments, ctx.tables)
    // Counts and timing only — never the query or its result.
    recordJournalEvent({
      category: 'request',
      type: 'request:table-query',
      conversationId: ctx.conversationId,
      payload: { ok, chars: output.length, ms: Math.round(performance.now() - started) },
    })
    return output
  },
  forceAnswer: {
    output: QUERY_TABLE_FORCE_ANSWER_OUTPUT,
    journalType: 'request:table-query-force-answer',
  },
  saveOutput: true,
  unansweredReason: 'table-unanswered',
}

// Keyed by the definition's own name so the name the model calls, the capture
// check and the per-tool call count can never disagree. Array order is tools[]
// order on the wire.
const CLIENT_TOOLS: ReadonlyMap<string, ClientTool> = new Map(
  [zerosignalDocsTool, queryTableTool].map((tool) => [tool.definition.name, tool]),
)

// Membership is by name regardless of whether the tool was offered this turn:
// a stray call to an unoffered client tool is still a lookup, not an answer.
// Connector tools are known by their vendor prefix, since which of them exist
// is only settled per turn.
export function isClientToolName(name: string): boolean {
  return (
    CLIENT_TOOLS.has(name) ||
    (import.meta.env.VITE_ZS_CONNECTORS === '1' && isConnectorToolName(name))
  )
}

// The static tools first, so tools[] is byte-identical to the static map's
// whenever a turn has no connector tools.
export function offeredClientTools(
  gate: ClientToolGate,
  turnTools: readonly ClientTool[] = [],
): ReadonlyMap<string, ClientTool> {
  return new Map(
    [...CLIENT_TOOLS.values(), ...turnTools]
      .filter((tool) => tool.isOffered(gate))
      .map((tool) => [tool.definition.name, tool]),
  )
}

// Stands in for a connector-shaped call to a tool this turn didn't offer: the
// connector was switched off or disconnected, or the model made the name up.
// Never offered, so the loop always answers it with the force-answer and spends
// the recovery round on it. A static tool's stray call stays ignored, as before.
const UNOFFERED_CONNECTOR_TOOL: ClientTool = {
  definition: { type: 'function', name: 'connector_unavailable', description: '', parameters: {} },
  maxCalls: 0,
  isOffered: () => false,
  execute: async () => '',
  forceAnswer: {
    output:
      'That connector tool is not available in this conversation right now (the connector is ' +
      'turned off for chat or not connected), so this call was not run. Do not call it again ' +
      'this turn. Answer from what you already have, and tell the user if the answer needs ' +
      'that connector.',
    journalType: 'request:connector-unavailable',
  },
  saveOutput: false,
  unansweredReason: 'connector-unanswered',
}

// The client tools round 1 advertises. The pipeline builds round 1's body and
// the loop seeds its per-round offered set from this same function, so what was
// on the wire and what the loop will execute can't drift apart.
export function firstRoundClientTools(offered: ReadonlyMap<string, ClientTool>): ClientTool[] {
  return [...offered.values()].filter((t) => t.maxCalls > 0)
}

export function clientToolDefinitions(tools: Iterable<ClientTool>): ClientTool['definition'][] {
  return [...tools].map((t) => t.definition)
}

export interface ClientRoundResult {
  /** Every client-tool call the round made, in order. */
  clientCalls: ClientToolCall[]
  /** The round produced a real answer (non-whitespace text or a non-text renderable). */
  answered: boolean
}

export interface ClientToolLoopArgs {
  /** Round-1 body; follow-ups spread it so every other field (and key order) carries over. */
  firstBody: ResponseCreateParamsStreaming
  /** The operator builtins already on round 1, kept on every follow-up. */
  operatorTools: readonly unknown[]
  offered: ReadonlyMap<string, ClientTool>
  ctx: ClientToolContext
  runRound: (body: ResponseCreateParamsStreaming) => Promise<ClientRoundResult>
  onNextRound: (body: ResponseCreateParamsStreaming) => void
  /** A `saveOutput` tool ran; the caller keeps the output with the message. */
  onToolOutput?: (call: ClientToolCall, output: string) => void
  /** A connector tool ran: its output is not saved, but the conversation now
   *  carries connector content, and the caller must be able to tell later. */
  onConnectorCallRun?: (call: ClientToolCall) => void
  /** A call ended without its result reaching the model: declined, not sent
   *  or unanswered at a checkpoint, or held back by a limit. */
  onCallDecided?: (call: ClientToolCall, decision: CallDecision) => void
  /** A call ran and its output was sent: when the app started and finished it, ISO. */
  onCallTimed?: (call: ClientToolCall, startedAt: string, endedAt: string) => void
  /**
   * Runs before the next round whenever the loop waited on the user. The pause
   * can outlive the turn's seal key or change what the user allows, so the
   * caller re-checks both; 'refused' ends the turn with nothing sent.
   */
  beforeResume?: () => Promise<'ok' | 'refused'>
  /**
   * Before a round's calls are planned: the request the next round would
   * carry, calls in and outputs not yet. The connector budget sizes itself
   * from it (connectors/turn-budget.ts). `round` is the rounds run so far.
   */
  beforeTools?: (
    pending: ResponseCreateParamsStreaming,
    round: number,
    maxRounds: number,
  ) => Promise<void>
  /** A text the next round carries that no budgeted tool counted itself. */
  onPhaseText?: (text: string) => void
  /** Holds (negative: frees) room, in characters, for outputs not produced yet. */
  reservePhaseChars?: (chars: number) => void
  maxRounds?: number
}

export interface ClientToolLoopResult {
  /** Paid rounds the turn ran. */
  rounds: number
  executedAny: boolean
  anyRealAnswer: boolean
  /** The last executed tool's `unansweredReason`, for the no-answer notice. */
  unansweredReason: string | null
  /**
   * Set when the turn stopped at a user checkpoint rather than at an answer:
   * every prompt went unanswered, or the continuation was refused after one.
   * No further round ran, so nothing more was charged.
   */
  endedBy?: 'expired' | 'resume-refused'
}

/**
 * Drive the bounded client-tool loop: run a round; pair EVERY offered client
 * call it made with an output (real, or the tool's force-answer when the call
 * is over its cap or the round didn't offer it) and run another round. Rounds
 * chain their input from the previous round's, so the history accumulates every
 * pair. `saveOutput` tools hand their outputs to `onToolOutput` for the message,
 * which later turns replay as pairs again (or as app records when the tool
 * isn't offered).
 */
export async function runClientToolLoop(args: ClientToolLoopArgs): Promise<ClientToolLoopResult> {
  const { firstBody, operatorTools, offered, ctx, runRound, onNextRound } = args
  const maxRounds = args.maxRounds ?? MAX_CLIENT_TOOL_ROUNDS
  const callsUsed = new Map<string, number>()
  const used = (tool: ClientTool) => callsUsed.get(tool.definition.name) ?? 0
  const hasCallsLeft = (tool: ClientTool) =>
    used(tool) < tool.maxCalls && (tool.available?.() ?? true)

  let body = firstBody
  let offeredThisRound = new Set(firstRoundClientTools(offered))
  let rounds = 0
  let recoveryUsed = false
  let executedAny = false
  let anyRealAnswer = false
  let lastExecuted: ClientTool | null = null
  let executed = 0
  let forced = 0
  let limited = 0
  // Item ids already standing for a call this turn (see ClientToolCall.seatId).
  const seatedItems = new Set<string>()

  const summary = (): ClientToolLoopResult => {
    // Rounds per turn are what the connectors round-cap question is measured
    // in.
    // Counts only.
    if (import.meta.env.VITE_ZS_CONNECTORS === '1' && executedAny) {
      recordJournalEvent({
        category: 'request',
        type: 'request:client-tool-loop',
        conversationId: ctx.conversationId,
        payload: { rounds, executed, forced, limited },
      })
    }
    return {
      rounds,
      executedAny,
      anyRealAnswer,
      unansweredReason: lastExecuted?.unansweredReason ?? null,
    }
  }
  // Nobody answered: stop here rather than pay for a round that only says so.
  // Every gated call left waiting is recorded, so no line claims it ran:
  // unanswered ones as expired, the rest (trusted, so never asked) as `idle`:
  // not run at the request stage, not sent at review.
  const endAtCheckpoint = (
    endedBy: 'expired',
    calls: ReadonlyArray<{ call: ClientToolCall; tool: ClientTool }>,
    answers: ReadonlyArray<string | null>,
    pending: readonly boolean[],
    idle: 'not-run' | 'not-sent',
  ): ClientToolLoopResult => {
    calls.forEach(({ call, tool }, i) => {
      if (!tool.approval || !pending[i]) return
      args.onCallDecided?.(call, answers[i] === 'expired' ? 'expired' : idle)
    })
    return { ...summary(), endedBy }
  }
  // A stop (or a lock) during a prompt: the loop exits, and every gated call
  // still waiting on it is recorded before the error goes on up.
  const waitOrRecord = async <T>(
    waits: Array<Promise<T> | null>,
    calls: ReadonlyArray<{ call: ClientToolCall; tool: ClientTool }>,
    pending: readonly boolean[],
    idle: 'not-run' | 'not-sent',
  ): Promise<Array<T | null>> => {
    try {
      return await Promise.all(waits)
    } catch (err) {
      calls.forEach(({ call, tool }, i) => {
        if (tool.approval && pending[i]) args.onCallDecided?.(call, idle)
      })
      throw err
    }
  }

  for (;;) {
    const { clientCalls, answered } = await runRound(body)
    rounds += 1
    if (answered) anyRealAnswer = true
    // Every client call opened an item, captured or not, so all of them claim.
    const ownsItem = new Set<ClientToolCall>()
    for (const call of clientCalls) {
      if (seatedItems.has(call.itemId)) continue
      seatedItems.add(call.itemId)
      ownsItem.add(call)
    }
    // Calls to a static tool never offered this turn are ignored outright —
    // not paired, not echoed back, and no recovery round is spent on them. A
    // connector-shaped one is paired with a force-answer instead.
    const captured = clientCalls.flatMap((call) => {
      const tool =
        offered.get(call.name) ??
        (import.meta.env.VITE_ZS_CONNECTORS === '1' && isConnectorToolName(call.name)
          ? UNOFFERED_CONNECTOR_TOOL
          : undefined)
      return tool ? [{ call, tool }] : []
    })
    if (captured.length === 0) break

    // Some tool parsers restart call ids per request (`call_0`), so a round-2
    // call can reuse a round-1 or replayed id in the same input, and pairing is
    // by id. Rewrite a repeat once, here, and use the rewritten id for the call,
    // its output and the saved record, so a later turn's replay still pairs.
    const usedIds = new Set(
      (Array.isArray(body.input) ? (body.input as Array<{ type?: string; call_id?: string }>) : [])
        .filter((item) => item.type === 'function_call' && item.call_id !== undefined)
        .map((item) => item.call_id as string),
    )
    const calls = captured.map(({ call, tool }) => {
      const callId = uniqueCallId(call.callId, usedIds)
      const seatId = ownsItem.has(call) ? call.itemId : `${call.itemId}:${callId}`
      return { call: { ...call, callId, seatId }, tool }
    })
    // A connector call that never reaches its vendor says so on its line;
    // left alone it would read as a completed lookup. An unoffered connector
    // (switched off, or a name the model made up) didn't run; anything else
    // was held back by a limit (its tool's cap, or no tools this round).
    const noteNotRun = (call: ClientToolCall, tool: ClientTool, refusal?: ToolRefusal | null) => {
      if (!(import.meta.env.VITE_ZS_CONNECTORS === '1' && isConnectorToolName(call.name))) return
      limited += 1
      args.onCallDecided?.(
        call,
        refusal?.refused ?? (tool === UNOFFERED_CONNECTOR_TOOL ? 'not-run' : 'limit'),
      )
    }
    // The last round offered no tools; a call made anyway is still recorded.
    if (rounds >= maxRounds) {
      for (const { call, tool } of calls) noteNotRun(call, tool)
      break
    }
    // Only a round with a budgeted call needs the budget sized (a balance read).
    if (calls.some(({ tool }) => tool.budgeted))
      await args.beforeTools?.(
        {
          ...body,
          input: [
            ...(body.input as unknown[]),
            ...calls.map(({ call }) => ({
              type: 'function_call',
              call_id: call.callId,
              name: call.name,
              arguments: call.arguments,
            })),
          ] as unknown as ResponseCreateParamsStreaming['input'],
        },
        rounds,
        maxRounds,
      )

    // Decide every call before running any: a call runs only while its tool
    // is offered this round and still under its cap, counting the calls ahead
    // of it in the same round. The cap is the cost authority, so nothing ever
    // runs past it.
    // A tool with a budget of its own (connectors) is then asked, in call
    // order, whether that budget admits the call; a refused call is never put
    // to the user.
    const planned = new Map<string, number>()
    const refusals: Array<ToolRefusal | null> = calls.map(() => null)
    const runs = calls.map(({ call, tool }, i) => {
      const name = tool.definition.name
      const n = planned.get(name) ?? 0
      if (!(offeredThisRound.has(tool) && used(tool) + n < tool.maxCalls)) return false
      const refusal = tool.admit?.(call, ctx) ?? null
      if (refusal) {
        refusals[i] = refusal
        return false
      }
      planned.set(name, n + 1)
      return true
    })
    // A round in which nothing could run is the recovery case: spend exactly
    // one recovery round per turn, then give up. A round that ran something
    // doesn't spend it, even if a sibling call was over the cap.
    const ranAny = runs.some(Boolean)
    // Recorded now, not when outputs are paired: a turn that ends at a prompt
    // below never gets that far.
    calls.forEach(({ call, tool }, i) => {
      if (!runs[i]) noteNotRun(call, tool, refusals[i])
    })
    if (!ranAny) {
      if (recoveryUsed) break
      recoveryUsed = true
    }
    // A budgeted tool's room can't see an output that doesn't exist yet: hold
    // the most each other planned call can return until it does.
    const held = calls.map(({ tool }, i) =>
      runs[i] && !tool.budgeted ? (tool.maxOutputChars ?? UNBOUNDED_OUTPUT_CHARS) : 0,
    )
    // One hold per call, freed one by one as each output arrives.
    for (const chars of held) if (chars > 0) args.reservePhaseChars?.(chars)
    const sent = (tool: ClientTool, text: string) => {
      if (!tool.budgeted) args.onPhaseText?.(text)
    }

    // A. Ask before gated calls run. Every prompt of the round is open at once
    // and decided independently; the round goes on when all are answered.
    // Skipped outright (no await) when nothing is gated, so a turn with the
    // prompts off runs exactly as before.
    let waited = false
    const requested: Array<RequestDecision | null> = calls.map(() => null)
    const asks = calls.map(({ call, tool }, i) =>
      runs[i] ? (tool.approval?.request?.(call, ctx) ?? null) : null,
    )
    if (asks.some((a) => a !== null)) {
      waited = true
      const answers = await waitOrRecord(asks, calls, runs, 'not-run')
      answers.forEach((a, i) => (requested[i] = a))
      if (answers.every((a) => a === null || a === 'expired')) {
        return endAtCheckpoint('expired', calls, answers, runs, 'not-run')
      }
    }

    const outputs: string[] = []
    const ran: boolean[] = calls.map(() => false)
    for (let i = 0; i < calls.length; i++) {
      const { call, tool } = calls[i]
      if (runs[i]) {
        // A declined or unanswered call still spends its tool's cap: the model
        // spent the call, and the next round is billed either way.
        callsUsed.set(tool.definition.name, used(tool) + 1)
        const answer = requested[i]
        if ((answer === 'deny' || answer === 'expired') && tool.approval) {
          args.onCallDecided?.(call, answer === 'deny' ? 'denied' : 'expired')
          if (held[i] > 0) args.reservePhaseChars?.(-held[i])
          outputs.push(tool.approval.declinedOutput)
          args.onPhaseText?.(tool.approval.declinedOutput)
          continue
        }
        const startedAt = new Date().toISOString()
        const result = await tool.execute(call, ctx)
        if (held[i] > 0) args.reservePhaseChars?.(-held[i])
        if (typeof result !== 'string') {
          noteNotRun(call, tool, result)
          outputs.push(result.output)
          sent(tool, result.output)
          continue
        }
        const output = result
        sent(tool, output)
        executedAny = true
        executed += 1
        lastExecuted = tool
        ran[i] = true
        if (tool.saveOutput) args.onToolOutput?.(call, output)
        else if (import.meta.env.VITE_ZS_CONNECTORS === '1' && isConnectorToolName(call.name)) {
          args.onConnectorCallRun?.(call)
        }
        // After the calls above, so the call has its item to stamp.
        args.onCallTimed?.(call, startedAt, new Date().toISOString())
        outputs.push(output)
      } else if (refusals[i]) {
        outputs.push(refusals[i]!.output)
        args.onPhaseText?.(refusals[i]!.output)
      } else {
        forced += 1
        args.onPhaseText?.(tool.forceAnswer.output)
        recordJournalEvent({
          category: 'request',
          type: tool.forceAnswer.journalType,
          conversationId: ctx.conversationId,
          payload: {},
        })
        outputs.push(tool.forceAnswer.output)
      }
    }

    // The recovery round and the final round offer no client tools: both must
    // answer, and a tool offered there could only be called into a dead end.
    const isFinalRound = rounds + 1 >= maxRounds
    offeredThisRound = new Set(
      recoveryUsed || isFinalRound ? [] : [...offered.values()].filter(hasCallsLeft),
    )
    // Withdrawing the tools from tools[] alone doesn't stop a model that has
    // just seen real call/result pairs from calling again (gemini-3.8-flash did,
    // in the final round, and the turn ended with no answer). Say it in words,
    // on the wire only: the saved output was already handed over unchanged.
    // Appended before review, so a reviewed result is exactly the string sent.
    const outOfTools = offeredThisRound.size === 0
    const last = outputs.length - 1
    if (outOfTools) outputs[last] += `\n\n${OUT_OF_TOOLS_NOTE}`

    // C. Review results before they are sent: each prompt sees its call's
    // function_call_output exactly as the next round would carry it.
    const reviews = calls.map(({ call, tool }, i) =>
      ran[i] ? (tool.approval?.review?.(call, outputs[i], ctx) ?? null) : null,
    )
    if (reviews.some((r) => r !== null)) {
      waited = true
      const answers = await waitOrRecord(reviews, calls, ran, 'not-sent')
      if (answers.every((a) => a === null || a === 'expired')) {
        return endAtCheckpoint('expired', calls, answers, ran, 'not-sent')
      }
      answers.forEach((a, i) => {
        const approval = calls[i].tool.approval
        if (a === null || a === 'send' || !approval) return
        args.onCallDecided?.(calls[i].call, a === 'dont-send' ? 'not-sent' : 'expired')
        outputs[i] =
          i === last && outOfTools
            ? `${approval.declinedOutput}\n\n${OUT_OF_TOOLS_NOTE}`
            : approval.declinedOutput
      })
    }

    if (waited && args.beforeResume && (await args.beforeResume()) === 'refused') {
      return { ...summary(), endedBy: 'resume-refused' }
    }

    const tools = [...operatorTools, ...clientToolDefinitions(offeredThisRound)]
    body = {
      ...firstBody,
      input: [
        ...(body.input as unknown[]),
        // All calls, then all outputs: the shape chat templates render as one
        // assistant message carrying N tool calls followed by N tool results.
        ...calls.map(({ call }) => ({
          type: 'function_call',
          call_id: call.callId,
          name: call.name,
          arguments: call.arguments,
        })),
        ...calls.map(({ call }, i) => ({
          type: 'function_call_output',
          call_id: call.callId,
          output: outputs[i],
        })),
      ] as unknown as ResponseCreateParamsStreaming['input'],
      tools: tools.length > 0 ? (tools as unknown as Tool[]) : undefined,
    }
    onNextRound(body)
  }

  return summary()
}
