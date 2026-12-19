// The connector cards' live state: open prompts (request and result review),
// each lookup's activity line and source chips, and the "always allow in this
// chat" choices made during the session. A round's prompts of one stage show
// as one card, so they share a deadline and expire together. In memory only, never in Redux: the
// prompts hold call arguments and result text, which must never reach
// persistence or another tab. A reload loses the chips on purpose; the thread
// then shows each lookup's done phrase from the saved call alone.

import { getInactivityDurationMs } from '../../auth/inactivity-duration.ts'
import type { ChatVendorId } from '../chat-allowlist.ts'
import type { ResultItem } from '../chat-presenters.ts'
import { setPromptsOpen } from './prompt-signal.ts'

/** An unanswered prompt ends the turn after this long. */
export const PROMPT_TIMEOUT_MS = 10 * 60_000
/** Margin under the inactivity lock, so a prompt expires before the lock wipes the view. */
export const LOCK_MARGIN_MS = 5_000

/**
 * How long a prompt waits. Ten minutes, but never past the inactivity lock:
 * the lock wipes the thread (card included) and the session's signer, so a
 * prompt that outlived it could only ever be answered into a failed round.
 */
export function promptTimeoutMs(lockMs = getInactivityDurationMs()): number {
  return Math.max(LOCK_MARGIN_MS, Math.min(PROMPT_TIMEOUT_MS, lockMs - LOCK_MARGIN_MS))
}

export type RequestAnswer =
  | 'allow'
  /** "<Connector>, for this reply": the rest of this turn's requests to it run unasked. */
  | 'always-reply'
  | 'always-chat'
  | 'always-all'
  | 'deny'
  /** Answered by an "always allow" the user chose on a sibling card. */
  | 'covered-chat'
  | 'covered-all'
export type ReviewAnswer = 'send' | 'dont-send'
export type PromptAnswer = RequestAnswer | ReviewAnswer

interface PromptBase {
  /** `${messageId}:${callId}` — call ids are unique within a turn. */
  key: string
  messageId: string
  conversationId: string | null
  callId: string
  /** The message item that stands for this call (ClientToolCall.seatId). */
  itemId: string
  vendor: ChatVendorId
  /** The wire name, e.g. `linear__list_issues`. */
  tool: string
  args: Record<string, unknown>
  /** When it stops waiting (epoch ms). */
  deadline: number
}

export interface RequestPrompt extends PromptBase {
  stage: 'request'
}

/**
 * Where an attested node sends the attempt's connector content (1i): kept on
 * the node, or forwarded to one named upstream with confirmed zero retention.
 * Either way the operator can't read it. Null on any other node.
 */
export type AttestedDestination =
  | { kind: 'sealed-local' }
  | { kind: 'passthrough'; upstreamHost: string }

export interface ReviewPrompt extends PromptBase {
  stage: 'review'
  /** Exactly the function_call_output the next round would carry. */
  sent: string
  /** The attempt's node is attested: the operator line gives way to where it goes (1i). */
  attested: AttestedDestination | null
  /** Dev builds only: the vendor's raw result, for capturing test fixtures. */
  devRawResult?: unknown
}

export type Prompt = RequestPrompt | ReviewPrompt

export type ActivityStatus =
  | 'waiting'
  | 'running'
  | 'done'
  /** The vendor call returned an error or no result. */
  | 'failed'
  | 'denied'
  | 'not-sent'
  | 'expired'
  /** The turn ended (stopped, locked, or at another prompt) before it ran. */
  | 'not-run'

export interface Activity {
  key: string
  messageId: string
  callId: string
  /** The message item that stands for this call (ClientToolCall.seatId). */
  itemId: string
  vendor: ChatVendorId
  tool: string
  status: ActivityStatus
  /** What the sent result holds, for the chips. Absent until it ran. */
  items?: readonly ResultItem[]
  /** Ran without a request card because the user always allows this connector. */
  trusted?: 'reply' | 'chat' | 'all'
  /** The call's key argument as the card showed it, for a denied line. Live only. */
  arg?: string
}

interface Waiter {
  prompt: Prompt
  resolve: (a: PromptAnswer | 'expired') => void
  reject: (err: Error) => void
  cleanup: () => void
}

/**
 * Which card a prompt belongs to: its turn's message and stage. The loop opens
 * a round's prompts of one stage together and settles them all before moving
 * on, so the open prompts sharing this are exactly one round.
 */
export function roundOf(p: Pick<Prompt, 'messageId' | 'stage'>): string {
  return `${p.messageId}:${p.stage}`
}

export interface TurnStoreSnapshot {
  prompts: readonly Prompt[]
  activity: readonly Activity[]
}

export function createTurnStore(opts: { now?: () => number; timeoutMs?: () => number } = {}) {
  const now = opts.now ?? (() => Date.now())
  const timeoutMs = opts.timeoutMs ?? (() => promptTimeoutMs())
  const waiting = new Map<string, Waiter>()
  // One deadline and one timer per open card.
  const rounds = new Map<string, { deadline: number; timer: ReturnType<typeof setTimeout> }>()
  // Bumped when the session ends, so a grant made before it can't outlive it.
  let generation = 0
  const activity = new Map<string, Activity>()
  const chatTrust = new Map<string, Set<ChatVendorId>>()
  const listeners = new Set<() => void>()
  let snap: TurnStoreSnapshot = { prompts: [], activity: [] }

  function publish(): void {
    snap = {
      prompts: [...waiting.values()].map((w) => w.prompt),
      activity: [...activity.values()],
    }
    const perMessage = new Map<string, number>()
    for (const w of waiting.values()) {
      perMessage.set(w.prompt.messageId, (perMessage.get(w.prompt.messageId) ?? 0) + 1)
    }
    setPromptsOpen(perMessage)
    for (const l of listeners) l()
  }

  function drop(key: string): Waiter | null {
    const w = waiting.get(key)
    if (!w) return null
    waiting.delete(key)
    w.cleanup()
    const round = roundOf(w.prompt)
    const r = rounds.get(round)
    if (r && ![...waiting.values()].some((o) => roundOf(o.prompt) === round)) {
      clearTimeout(r.timer)
      rounds.delete(round)
    }
    return w
  }

  // Like Stop: the prompt's promise rejects, so the loop exits with no
  // further round even if a sibling prompt was already answered.
  function stop(key: string): boolean {
    const w = drop(key)
    w?.reject(abortError())
    return w !== null
  }

  function settle(key: string, answer: PromptAnswer | 'expired'): boolean {
    const w = drop(key)
    w?.resolve(answer)
    return w !== null
  }

  // The card expires as one: every prompt still open in it, in one publish.
  function expireRound(round: string): void {
    const keys = [...waiting.values()]
      .filter((w) => roundOf(w.prompt) === round)
      .map((w) => w.prompt.key)
    let any = false
    for (const k of keys) any = settle(k, 'expired') || any
    if (any) publish()
  }

  return {
    /**
     * Shows a prompt and waits for its answer, 'expired' at its deadline.
     * A prompt joining a card already open takes that card's deadline.
     * Rejects with an AbortError when the turn is stopped, so the loop exits
     * without another round.
     */
    ask(
      prompt: Omit<RequestPrompt, 'deadline'> | Omit<ReviewPrompt, 'deadline'>,
      signal?: AbortSignal,
    ): Promise<PromptAnswer | 'expired'> {
      if (signal?.aborted) return Promise.reject(abortError())
      settle(prompt.key, 'expired')
      const round = roundOf(prompt)
      let r = rounds.get(round)
      if (!r) {
        const ms = timeoutMs()
        r = { deadline: now() + ms, timer: setTimeout(() => expireRound(round), ms) }
        rounds.set(round, r)
      }
      const full = { ...prompt, deadline: r.deadline } as Prompt
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          if (!drop(full.key)) return
          publish()
          reject(abortError())
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        waiting.set(full.key, {
          prompt: full,
          resolve,
          reject,
          cleanup: () => signal?.removeEventListener('abort', onAbort),
        })
        publish()
      })
    },

    answer(key: string, answer: PromptAnswer): void {
      if (settle(key, answer)) publish()
    },

    /** A whole card's answers at once, one per line, so no view sees half of it. */
    answerRound(answers: ReadonlyMap<string, PromptAnswer>): void {
      let any = false
      for (const [k, a] of answers) any = settle(k, a) || any
      if (any) publish()
    },

    /** Resolves open request prompts this trust now covers, as allowed. */
    allowCovered(
      conversationId: string | null,
      vendor: ChatVendorId,
      everywhere: boolean,
    ): string[] {
      const covered = [...waiting.values()]
        .map((w) => w.prompt)
        .filter(
          (p) =>
            p.stage === 'request' &&
            p.vendor === vendor &&
            (everywhere || p.conversationId === conversationId),
        )
        .map((p) => p.key)
      for (const k of covered) settle(k, everywhere ? 'covered-all' : 'covered-chat')
      if (covered.length > 0) publish()
      return covered
    },

    /** Every open prompt goes unanswered now (session locked, profile switched). */
    expireAll(): void {
      let any = false
      for (const k of [...waiting.keys()]) any = settle(k, 'expired') || any
      if (any) publish()
    },

    setActivity(a: Activity): void {
      activity.set(a.key, a)
      publish()
    },

    patchActivity(key: string, patch: Partial<Activity>): void {
      const cur = activity.get(key)
      if (!cur) return
      activity.set(key, { ...cur, ...patch })
      publish()
    },

    getActivity(key: string): Activity | undefined {
      return activity.get(key)
    },

    /** The chat's saved choices, read at turn start: the conversation is the record. */
    seedChatTrust(conversationId: string, vendors: readonly ChatVendorId[]): void {
      chatTrust.set(conversationId, new Set(vendors))
    },

    trustChat(conversationId: string, vendor: ChatVendorId): void {
      const set = chatTrust.get(conversationId) ?? new Set()
      set.add(vendor)
      chatTrust.set(conversationId, set)
    },

    isChatTrusted(conversationId: string | null, vendor: ChatVendorId): boolean {
      return conversationId !== null && (chatTrust.get(conversationId)?.has(vendor) ?? false)
    },

    /**
     * Profile switch, lock or logout: nothing of the last session's lookups
     * survives. Open prompts are stopped, not expired: a round with one card
     * already answered must not go on to run it, or pay for another round,
     * after the session that allowed it has ended.
     */
    reset(): void {
      generation += 1
      for (const k of [...waiting.keys()]) stop(k)
      activity.clear()
      chatTrust.clear()
      publish()
    },

    /** Changes when the session ends (reset): a grant from an older one is void. */
    generation(): number {
      return generation
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    getSnapshot(): TurnStoreSnapshot {
      return snap
    },
  }
}

export type TurnStore = ReturnType<typeof createTurnStore>

function abortError(): Error {
  return typeof DOMException !== 'undefined'
    ? new DOMException('The turn was stopped.', 'AbortError')
    : Object.assign(new Error('The turn was stopped.'), { name: 'AbortError' })
}

/** The tab's store. */
export const turnStore: TurnStore = createTurnStore()
