// A stand-in for the SDK Client a turn streams through, for tests that script
// the node's response as the OpenAI-shaped events it seals, or as the single
// body an image route can send instead. Each is delivered as the SDK delivers
// it: response.started, a sealed frame, then what the SDK's own decoder makes
// of it, then `done`, or the decoder's error thrown at the end.

import { NodeReply, StreamDecoder, ZsError, type Event, type Request } from '@txnlab/zerosignal'

type NodeEvent = Record<string, unknown>

/** One round as a test scripts it: the node's events and the SDK's milestones around them. */
export interface ScriptedRound {
  /** The node's streamed events. */
  events?: Iterable<NodeEvent> | AsyncIterable<NodeEvent>
  /** In place of events, a single-body reply, as an image route without streaming sends. */
  reply?: { status?: number; body: unknown }
  /** Before the node's events: reserve.*, payment.committed. */
  before?: Event[]
  /** After them: receipt.verified, and on a stream settle.submitted. */
  after?: Event[]
  /**
   * The escrow submit Stream.wait reports, when no settle.submitted event
   * does: a single-body reply is settled after it, with no event.
   */
  settled?: { ticketId: string; txId: string }
}

interface Settled {
  ticketId: string
  txId: string
}

/**
 * Answers one round. body is what the node is sent: the request's JSON body
 * with the routing preferences the SDK drops, which request still carries; {}
 * for a body that isn't JSON, such as an image edit's multipart.
 */
export type RoundScript = (
  body: Record<string, unknown>,
  opts: { signal?: AbortSignal; request: Request },
) => Promise<ScriptedRound | Iterable<NodeEvent> | AsyncIterable<NodeEvent>>

const encoder = new TextEncoder()

function isScripted(v: unknown): v is ScriptedRound {
  return typeof v === 'object' && v !== null && ('events' in v || 'reply' in v)
}

function nodeBody(request: Request): NodeEvent {
  if (typeof request.body !== 'string') return {}
  try {
    const { provider: _provider, ...body } = JSON.parse(request.body) as NodeEvent
    return body
  } catch {
    return {}
  }
}

const sealedFrame = (data: Uint8Array): Event => ({
  type: 'frame',
  event: '',
  id: '',
  data,
  comment: '',
  retry: 0,
  sealed: true,
})

async function* run(
  script: RoundScript,
  request: Request,
  signal: AbortSignal | undefined,
  settle: (s: Settled) => void,
): AsyncGenerator<Event> {
  const answer = await script(nodeBody(request), { signal, request })
  const round: ScriptedRound = isScripted(answer) ? answer : { events: answer }
  const submit = [...(round.before ?? []), ...(round.after ?? [])].find(
    (e) => e.type === 'settle.submitted',
  )
  if (submit?.type === 'settle.submitted') settle({ ticketId: submit.ticketId, txId: submit.txId })
  else if (round.settled) settle(round.settled)
  yield* round.before ?? []
  const decoder = new StreamDecoder(request.endpoint)
  if (round.reply !== undefined) {
    const status = round.reply.status ?? 200
    const text = JSON.stringify(round.reply.body)
    yield { type: 'response.started', status, header: new Headers(), streaming: false }
    yield sealedFrame(encoder.encode(text))
    yield* decoder.body(text)
    decoder.replyStatus(new NodeReply(status), 0)
  } else {
    yield { type: 'response.started', status: 200, header: new Headers(), streaming: true }
    for await (const ev of round.events ?? []) {
      yield sealedFrame(encoder.encode(JSON.stringify(ev)))
      yield* decoder.frameValue(ev)
    }
  }
  yield* round.after ?? []
  const end = decoder.outcome()
  if (end instanceof ZsError) throw end
  yield end
}

export interface ScriptOptions {
  /** The spend guard's refresh, which the pipeline awaits before each round. */
  refresh?: () => Promise<void>
  /** Whether a profile is unlocked; it is unless this says otherwise. */
  unlocked?: () => boolean
  /** Runs at each slot get; a throw fails the get, as a failed build does. */
  onGet?: () => void
}

// One session for the whole unlock: the pipeline tells a lock by identity.
const SESSION = {
  address: 'PAYER',
  credentialId: 'cred',
  signer: {
    sign: async () => new Uint8Array(),
    signBytes: async () => new Uint8Array(),
  },
}

/** A ZsClient whose every round script answers. */
export function scriptedZsClient(script: RoundScript, opts: ScriptOptions = {}) {
  const stream = (request: Request, signal?: AbortSignal) => {
    let settled: Settled = { ticketId: '', txId: '' }
    let finished!: () => void
    const done = new Promise<void>((resolve) => {
      finished = resolve
    })
    return {
      async *events() {
        try {
          yield* run(script, request, signal, (s) => {
            settled = s
          })
        } finally {
          finished()
        }
      },
      // As the SDK's: resolves once the run has returned, with its submit.
      wait: async () => {
        await done
        return {
          settlement: {
            ...settled,
            kind: settled.txId === '' ? '' : 'atomic',
            feesMicroAlgos: 0,
            networkFees: 0,
          },
        }
      },
    }
  }
  return {
    client: { stream },
    spendGuard: { refresh: opts.refresh ?? (async () => {}) },
  }
}

/** The zs-client module, for vi.mock, with every turn answered by script. */
export function zsClientModule(script: RoundScript, opts: ScriptOptions = {}) {
  const zs = scriptedZsClient(script, opts)
  return {
    getActiveZsSession: () => ((opts.unlocked?.() ?? true) ? SESSION : null),
    tabZsClientSlot: () => ({
      get: async () => {
        opts.onGet?.()
        return zs
      },
      close: async () => {},
      release: async () => {},
    }),
    ZsSessionClosedError: class extends Error {},
  }
}

/** The SDK's receipt.verified for a round, with the figures a test reads. */
export function receiptVerified(r: {
  ticketId?: string
  input: number
  output: number
  cached?: number
  charged: number
}): Event {
  return {
    type: 'receipt.verified',
    receipt: {
      ticket_id: r.ticketId ?? 'ticket-1',
      actual_input_count: r.input,
      actual_output_count: r.output,
      cached_input_count: r.cached ?? 0,
      amount_charged: r.charged,
    },
  } as unknown as Event
}
