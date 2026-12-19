import { configureStore, type ThunkDispatch, type UnknownAction } from '@reduxjs/toolkit'
import { describe, expect, it, vi } from 'vitest'
import conversationReducer, {
  conversationCompacted,
  conversationCreated,
  selectMessagesForCurrentConversation,
  type ChatMessage,
} from '../state/conversation/slice.ts'
import { makeTextMessage } from '../state/conversation/test-helpers.ts'
import {
  hasCompactableCut,
  K_TURNS_KEPT_INTACT,
  K_TURNS_KEPT_INTACT_MANUAL,
  planCompaction,
  runCompaction,
  SUMMARY_PROMPT,
} from './compaction.ts'
import type { RunStreamMetrics, RunStreamOptions, runZsStream } from '../stream/pipeline.ts'
import { ZsServerError } from '../stream/error-catalog.ts'
import { serializableCheck } from '../state/serializable.ts'

type RootStateForTest = ReturnType<ReturnType<typeof buildBaseStore>['getState']>
type AppThunkDispatch = ThunkDispatch<RootStateForTest, undefined, UnknownAction>

function buildBaseStore() {
  return configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) => getDefault({ serializableCheck }),
  })
}

function metricsStub(): { current: RunStreamMetrics } {
  return {
    current: {
      requestStart: 0,
      firstCharAt: null,
      decryptMsP50: null,
      decryptMsP95: null,
      drainMs: null,
      tokensReceived: 0,
      lastFrameAt: null,
    },
  }
}

function buildMessages(turns: number): ChatMessage[] {
  // Alternating user/assistant turns. Each pair shares a 1-second
  // gap so chronological sorting is stable.
  const out: ChatMessage[] = []
  for (let i = 0; i < turns; i++) {
    const ts = `2026-04-21T00:00:${String(i + 1).padStart(2, '0')}.000Z`
    out.push(
      makeTextMessage('user', `user-turn-${i}`, {
        id: `u${i}`,
        createdAt: ts,
      }),
    )
    out.push(
      makeTextMessage('assistant', `assistant-turn-${i}`, {
        id: `a${i}`,
        createdAt: `2026-04-21T00:00:${String(i + 1).padStart(2, '0')}.500Z`,
      }),
    )
  }
  return out
}

describe('hasCompactableCut', () => {
  it('is false on an empty slice', () => {
    expect(hasCompactableCut([], K_TURNS_KEPT_INTACT)).toBe(false)
    expect(hasCompactableCut([], K_TURNS_KEPT_INTACT_MANUAL)).toBe(false)
  })

  it('is false when only anchors are present (nothing to supersede)', () => {
    const anchorOnly = [
      makeTextMessage('assistant', 'rollup', {
        id: 'anchor0',
        role: 'developer',
        createdAt: '2026-04-21T00:00:00.000Z',
        compactionAnchor: true,
      }),
    ]
    expect(hasCompactableCut(anchorOnly, K_TURNS_KEPT_INTACT)).toBe(false)
    expect(hasCompactableCut(anchorOnly, K_TURNS_KEPT_INTACT_MANUAL)).toBe(false)
  })

  it('K=1: is true for a single exchange (everything rolls up)', () => {
    // The WHY case — one big exchange is compactable at K=1 even though
    // K=2 would find no cut.
    const single = buildMessages(1)
    expect(hasCompactableCut(single, K_TURNS_KEPT_INTACT)).toBe(true)
    expect(hasCompactableCut(single, K_TURNS_KEPT_INTACT_MANUAL)).toBe(false)
  })

  it('K=2: needs at least two user turns with something before the floor', () => {
    expect(hasCompactableCut(buildMessages(2), K_TURNS_KEPT_INTACT_MANUAL)).toBe(true)
    expect(hasCompactableCut(buildMessages(3), K_TURNS_KEPT_INTACT_MANUAL)).toBe(true)
  })

  it('ignores compactedOut messages when deciding feasibility', () => {
    const messages = buildMessages(2).map((m) => ({ ...m, compactedOut: true }))
    expect(hasCompactableCut(messages, K_TURNS_KEPT_INTACT)).toBe(false)
  })

  it('agrees with planCompaction.cutFound (K=1 and K=2)', () => {
    for (const turns of [0, 1, 2, 3, 5]) {
      const messages = buildMessages(turns)
      expect(hasCompactableCut(messages, K_TURNS_KEPT_INTACT)).toBe(
        planCompaction({ messages, ambientFact: 'x', k: K_TURNS_KEPT_INTACT }).cutFound,
      )
      expect(hasCompactableCut(messages, K_TURNS_KEPT_INTACT_MANUAL)).toBe(
        planCompaction({
          messages,
          ambientFact: 'x',
          k: K_TURNS_KEPT_INTACT_MANUAL,
          pendingMessageId: null,
        }).cutFound,
      )
    }
  })
})

describe('planCompaction', () => {
  it('returns cutFound: false on an empty visible slice', () => {
    const plan = planCompaction({
      messages: [],
      ambientFact: 'today is X',
    })
    expect(plan.cutFound).toBe(false)
  })

  it('compacts every existing message when K=1 — pending submission is the only intact turn', () => {
    // 5 existing user turns at compaction-trigger time (the pending
    // submission would be the 6th, held in the composer). K=1
    // keeps K-1=0 existing user turns intact, so every message
    // currently in the slice rolls into the anchor.
    const messages = buildMessages(5)
    const plan = planCompaction({
      messages,
      ambientFact: 'today is X',
    })
    expect(plan.cutFound).toBe(true)
    expect(plan.supersededIds).toEqual(['u0', 'a0', 'u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4'])
  })

  it('builds a summary input with ambient seed + every existing turn + summary prompt', () => {
    // K=1 keeps zero existing user turns intact; every visible
    // message in the slice rides into the summary input. Pending
    // submission isn't in the slice yet so it's not part of the
    // summarisation request.
    const messages = buildMessages(3)
    const plan = planCompaction({
      messages,
      ambientFact: 'today is X',
    })
    // First entry is the ambient-fact `<current_date>` section inside a
    // composed `system`-role wire-head (per wire-role-discipline). Last
    // is the summary instruction (USER-role — see compaction.ts comment
    // for why a trailing developer message produces no assistant text).
    // The middle is every existing user/assistant pair.
    expect(plan.summaryInput[0]).toEqual({
      role: 'system',
      content:
        '<conversation_context>\n<current_date>today is X</current_date>\n</conversation_context>',
    })
    // The product-context sections are chat-path only: the summariser must NOT
    // carry them, or the static platform/model copy would be re-billed on every
    // compaction pass.
    const seedBody =
      typeof plan.summaryInput[0].content === 'string' ? plan.summaryInput[0].content : ''
    expect(seedBody).not.toMatch(/zerosignal_platform/)
    expect(seedBody).not.toMatch(/active_model/)
    expect(plan.summaryInput[plan.summaryInput.length - 1]).toEqual({
      role: 'user',
      content: SUMMARY_PROMPT,
    })
    const middle = plan.summaryInput.slice(1, -1)
    const flatText = middle.map((m) => (typeof m.content === 'string' ? m.content : '')).join(' ')
    expect(flatText).toContain('user-turn-0')
    expect(flatText).toContain('user-turn-1')
    expect(flatText).toContain('user-turn-2')
  })

  it('includes <user_instructions> in the seed when supplied (unlike platform/active_model)', () => {
    // The user's standing instructions ARE fed to the summariser (it should
    // know tone/persona/constraints when compressing history), even though the
    // product-context sections are excluded.
    const plan = planCompaction({
      messages: buildMessages(3),
      ambientFact: 'today is X',
      userInstructions: 'Answer as a terse physician.',
    })
    const seedBody =
      typeof plan.summaryInput[0].content === 'string' ? plan.summaryInput[0].content : ''
    expect(seedBody).toContain(
      '<user_instructions>\nAnswer as a terse physician.\n</user_instructions>',
    )
    // Ordering inside the seed: user_instructions before current_date.
    expect(seedBody.indexOf('<user_instructions>')).toBeLessThan(seedBody.indexOf('<current_date>'))
    // Product-context sections still excluded.
    expect(seedBody).not.toMatch(/zerosignal_platform/)
    expect(seedBody).not.toMatch(/active_model/)
  })

  it('omits <user_instructions> from the seed when no prompt is set (opt-in)', () => {
    const plan = planCompaction({
      messages: buildMessages(3),
      ambientFact: 'today is X',
      userInstructions: '',
    })
    const seedBody =
      typeof plan.summaryInput[0].content === 'string' ? plan.summaryInput[0].content : ''
    expect(seedBody).not.toMatch(/user_instructions/)
  })

  it('manual path (K=2, no pendingMessageId): keeps the most-recent user/assistant exchange intact', () => {
    // Manual click on the per-turn ring of assistant turn M. The
    // rollup should cover messages 1..(M−2); the prompting user
    // turn M−1 and the clicked assistant turn M survive past the
    // anchor. Sets up `[u0, a0, u1, a1, u2, a2]`; K=2 expects the
    // anchor to land just before u2 with supersededIds covering
    // u0/a0/u1/a1, and u2/a2 remaining visible.
    const messages = buildMessages(3)
    const plan = planCompaction({
      messages,
      ambientFact: 'today is X',
      k: K_TURNS_KEPT_INTACT_MANUAL,
      pendingMessageId: null,
    })
    expect(plan.cutFound).toBe(true)
    expect(plan.supersededIds).toEqual(['u0', 'a0', 'u1', 'a1'])
    // Anchor lands 1ms before the surviving user turn so the
    // chronological sort puts it directly above.
    expect(new Date(plan.anchorCreatedAt).getTime()).toBe(
      new Date(messages[4].createdAt).getTime() - 1,
    )
    // Summary input ends with the user-role summary prompt; the
    // tail before the prompt contains the messages being rolled up
    // (u0..a1) but not the surviving exchange.
    const last = plan.summaryInput[plan.summaryInput.length - 1]
    expect(last).toEqual({ role: 'user', content: SUMMARY_PROMPT })
    const middleText = plan.summaryInput
      .slice(1, -1)
      .map((m) => (typeof m.content === 'string' ? m.content : ''))
      .join(' ')
    expect(middleText).toContain('user-turn-0')
    expect(middleText).toContain('user-turn-1')
    expect(middleText).not.toContain('user-turn-2')
  })

  it('manual path with only one existing exchange returns cutFound: false (nothing to compact past K=2)', () => {
    // Only `[u0, a0]` in the slice → fewer existing user turns
    // than K=2 needs to roll over. planCompaction bails so the
    // listener returns `no-cut`.
    const messages = buildMessages(1)
    const plan = planCompaction({
      messages,
      ambientFact: 'today is X',
      k: K_TURNS_KEPT_INTACT_MANUAL,
      pendingMessageId: null,
    })
    expect(plan.cutFound).toBe(false)
    expect(plan.supersededIds).toEqual([])
  })

  it('skips messages already marked compactedOut from the supersededIds list', () => {
    // Existing anchor + already-compacted messages from a prior
    // compaction event. Only newly-visible non-compacted messages
    // before the cut should be flipped this time.
    const messages: ChatMessage[] = [
      makeTextMessage('user', 'old', {
        id: 'old-u',
        createdAt: '2026-04-21T00:00:00.000Z',
        compactedOut: true,
      }),
      makeTextMessage('assistant', 'old reply', {
        id: 'old-a',
        createdAt: '2026-04-21T00:00:00.500Z',
        compactedOut: true,
      }),
      // Anchor (developer-role + compactionAnchor)
      {
        ...makeTextMessage('user', 'rollup-1', {
          id: 'anchor-1',
          createdAt: '2026-04-21T00:00:00.750Z',
        }),
        role: 'developer',
        compactionAnchor: true,
      } as ChatMessage,
      makeTextMessage('user', 'recent-1', {
        id: 'u1',
        createdAt: '2026-04-21T00:00:01.000Z',
      }),
      makeTextMessage('assistant', 'reply-1', {
        id: 'a1',
        createdAt: '2026-04-21T00:00:01.500Z',
      }),
      makeTextMessage('user', 'recent-2', {
        id: 'u2',
        createdAt: '2026-04-21T00:00:02.000Z',
      }),
      makeTextMessage('assistant', 'reply-2', {
        id: 'a2',
        createdAt: '2026-04-21T00:00:02.500Z',
      }),
      makeTextMessage('user', 'recent-3', {
        id: 'u3',
        createdAt: '2026-04-21T00:00:03.000Z',
      }),
    ]
    const plan = planCompaction({ messages, ambientFact: 'today is X' })
    expect(plan.cutFound).toBe(true)
    // 3 visible existing user turns (u1/u2/u3); K=1 keeps zero
    // existing intact, so every visible non-anchor message
    // supersedes. Already-compactedOut messages stay out of the
    // list (no duplicate flip); anchors are never flipped.
    expect(plan.supersededIds).toEqual(['u1', 'a1', 'u2', 'a2', 'u3'])
  })
})

describe('runCompaction thunk', () => {
  function buildStore(seed: ChatMessage[]) {
    const store = buildBaseStore()
    store.dispatch(
      conversationCreated({
        id: 'c1',
        createdAt: '2026-04-20T00:00:00.000Z',
        developerContext: 'today is the day',
      }),
    )
    // Replace the messages directly via a hydration-shaped dispatch
    // — the slice's `hydrationSucceeded` is the simplest in-test path
    // for seeding a multi-message conversation.
    store.dispatch({
      type: 'conversation/hydrationSucceeded',
      payload: {
        conversations: [
          {
            id: 'c1',
            createdAt: '2026-04-20T00:00:00.000Z',
            updatedAt: '2026-04-20T00:00:00.000Z',
            dirty: false,
            title: null,
            systemPrompt: '',
            developerContext: 'today is the day',
            streamingMessageId: null,
            onDevicePhase: null,
            reserveConfirmedAt: null,
            compactionInProgress: false,
            completedSinceLastView: false,
          },
        ],
        messages: seed,
        currentConversationId: 'c1',
      },
    })
    return store
  }

  it('streams a summary, dispatches conversationCompacted, returns ok', async () => {
    const seed = buildMessages(5)
    const store = buildStore(seed)
    const dispatch = store.dispatch as AppThunkDispatch
    const fakeRunStream: typeof runZsStream = (opts: RunStreamOptions) => {
      queueMicrotask(() => {
        opts.onTextDelta({ itemId: 't1', delta: 'Hello ' })
        opts.onTextDelta({ itemId: 't1', delta: 'world.' })
        opts.onDone()
      })
      return { metricsRef: metricsStub() }
    }
    const result = await dispatch(
      runCompaction({
        conversationId: 'c1',
        contextWindow: null,
        runStream: fakeRunStream,
      }),
    )
    expect(result).toEqual({ ok: true })

    const msgs = selectMessagesForCurrentConversation(store.getState())
    // Anchor is the developer message; last visible messages are the
    // K=2 most recent user turns + their assistants.
    const anchor = msgs.find((m) => m.compactionAnchor)
    expect(anchor).toBeTruthy()
    expect(anchor?.role).toBe('developer')
    expect(anchor?.items[0]?.type).toBe('text')
    if (anchor?.items[0]?.type === 'text') {
      expect(anchor.items[0].text).toBe('Hello world.')
    }
    const compactedOut = msgs.filter((m) => m.compactedOut)
    // 5 existing user turns + 5 assistant replies. K=1 keeps no
    // existing turn intact; every visible message supersedes,
    // leaving only the anchor + (later) the pending submission +
    // its streaming reply visible.
    expect(compactedOut.map((m) => m.id)).toEqual([
      'u0',
      'a0',
      'u1',
      'a1',
      'u2',
      'a2',
      'u3',
      'a3',
      'u4',
      'a4',
    ])
    // Slice's compactionInProgress flag flipped back to false after
    // the streamed completion.
    expect(store.getState().conversation.conversations.entities['c1']?.compactionInProgress).toBe(
      false,
    )
  })

  // The thunk names the surviving assistant turn the projection belongs to;
  // the reducer pins it and the persistence listener writes that same turn, so
  // a wrong or missing id here is a meter that reverts on reload.
  function seedWithUsage(turns: number): ChatMessage[] {
    return buildMessages(turns).map((m, i) =>
      m.role === 'assistant' ? { ...m, usageTokens: 9000 + i, contextTokens: 9000 + i } : m,
    )
  }
  function summariser(): typeof runZsStream {
    return (opts: RunStreamOptions) => {
      queueMicrotask(() => {
        opts.onTextDelta({ itemId: 't1', delta: 'rollup' })
        opts.onDone()
      })
      return { metricsRef: metricsStub() }
    }
  }
  function compactedPayloads(store: ReturnType<typeof buildStore>) {
    const seen: { survivingAssistantId: string | null; survivingUsageTokens: number | null }[] = []
    const dispatch = store.dispatch as AppThunkDispatch
    const recording: AppThunkDispatch = ((action: unknown) => {
      if (conversationCompacted.match(action as UnknownAction)) {
        seen.push((action as ReturnType<typeof conversationCompacted>).payload)
      }
      return dispatch(action as UnknownAction)
    }) as AppThunkDispatch
    return { seen, recording }
  }

  it('manual path: names the newest surviving assistant turn and pins the projection on it', async () => {
    const store = buildStore(seedWithUsage(5))
    const { seen, recording } = compactedPayloads(store)
    const thunk = runCompaction({
      conversationId: 'c1',
      contextWindow: null,
      k: K_TURNS_KEPT_INTACT_MANUAL,
      runStream: summariser(),
    })
    const result = await thunk(recording, store.getState)
    expect(result).toEqual({ ok: true })
    expect(seen).toHaveLength(1)
    // K=2 keeps u4/a4; a4 is the newest (and only) surviving assistant.
    expect(seen[0].survivingAssistantId).toBe('a4')
    const a4 = store.getState().conversation.messages.entities['a4']
    expect(a4?.usageTokens).toBe(seen[0].survivingUsageTokens)
    expect(a4?.contextTokens).toBe(seen[0].survivingUsageTokens)
    expect(a4?.usageTokens).not.toBe(9009)
    // A rolled-up assistant keeps its historical pin.
    expect(store.getState().conversation.messages.entities['a3']?.usageTokens).toBe(9007)
  })

  it('auto path: no assistant survives, so the id is null and no turn is re-pinned', async () => {
    const pending = makeTextMessage('user', 'pending', {
      id: 'u5',
      createdAt: '2026-04-21T00:00:09.000Z',
    })
    const store = buildStore([...seedWithUsage(5), pending])
    const { seen, recording } = compactedPayloads(store)
    const thunk = runCompaction({
      conversationId: 'c1',
      contextWindow: null,
      pendingMessageId: 'u5',
      runStream: summariser(),
    })
    const result = await thunk(recording, store.getState)
    expect(result).toEqual({ ok: true })
    expect(seen).toHaveLength(1)
    expect(seen[0].survivingAssistantId).toBeNull()
    // The projection still rides the payload as the slice-global floor.
    expect(seen[0].survivingUsageTokens).toEqual(expect.any(Number))
    expect(store.getState().conversation.messages.entities['a4']?.usageTokens).toBe(9009)
  })

  it('on stream error: returns ok=false and leaves slice untouched', async () => {
    const seed = buildMessages(5)
    const store = buildStore(seed)
    const dispatch = store.dispatch as AppThunkDispatch
    const before = store.getState().conversation.messages.entities
    const fakeRunStream: typeof runZsStream = (opts: RunStreamOptions) => {
      queueMicrotask(() => {
        opts.onError(new Error('network broken'))
      })
      return { metricsRef: metricsStub() }
    }
    const result = await dispatch(
      runCompaction({
        conversationId: 'c1',
        contextWindow: null,
        runStream: fakeRunStream,
      }),
    )
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('stream-failed')
    const after = store.getState().conversation.messages.entities
    // No anchor inserted; no flips. Message-set is exactly as before.
    for (const id of Object.keys(before)) {
      expect(after[id]).toEqual(before[id])
    }
    expect(Object.keys(after).length).toBe(Object.keys(before).length)
    // Banner surfaced via slice.error.
    expect(store.getState().conversation.error).toBeTruthy()
    // Indicator flipped back off.
    expect(store.getState().conversation.conversations.entities['c1']?.compactionInProgress).toBe(
      false,
    )
    // A plain failure is a code-less banner.
    expect(store.getState().conversation.error?.code).toBeUndefined()
  })

  it('on any other coded failure: still the compaction banner, not that code’s card', async () => {
    const store = buildStore(buildMessages(5))
    const dispatch = store.dispatch as AppThunkDispatch
    const fakeRunStream: typeof runZsStream = (opts: RunStreamOptions) => {
      queueMicrotask(() => {
        opts.onError(new ZsServerError({ code: 'insufficient_balance', message: 'short' }))
      })
      return { metricsRef: metricsStub() }
    }
    await dispatch(
      runCompaction({ conversationId: 'c1', contextWindow: null, runStream: fakeRunStream }),
    )
    const error = store.getState().conversation.error
    expect(error?.code).toBeUndefined()
    expect(error?.copy).toMatch(/^Compaction failed: short\./)
  })

  it('on a summary input that is itself too long: keeps the code, so the too-long card shows', async () => {
    const store = buildStore(buildMessages(5))
    const dispatch = store.dispatch as AppThunkDispatch
    const fakeRunStream: typeof runZsStream = (opts: RunStreamOptions) => {
      queueMicrotask(() => {
        opts.onError(
          new ZsServerError({ code: 'context_length_exceeded', message: 'prompt is too long' }),
        )
      })
      return { metricsRef: metricsStub() }
    }
    const result = await dispatch(
      runCompaction({ conversationId: 'c1', contextWindow: null, runStream: fakeRunStream }),
    )
    expect(result).toEqual({ ok: false, reason: 'stream-failed' })
    expect(store.getState().conversation.error?.code).toBe('context_length_exceeded')
    expect(store.getState().conversation.conversations.entities['c1']?.compactionInProgress).toBe(
      false,
    )
  })

  it('forwards suppressTools and suppressReasoning to the summariser stream so tools[] and reasoning are absent from the request shape', async () => {
    const seed = buildMessages(5)
    const store = buildStore(seed)
    const dispatch = store.dispatch as AppThunkDispatch
    let captured!: RunStreamOptions
    const fakeRunStream: typeof runZsStream = (opts: RunStreamOptions) => {
      captured = opts
      queueMicrotask(() => {
        opts.onTextDelta({ itemId: 't1', delta: 'rollup' })
        opts.onDone()
      })
      return { metricsRef: metricsStub() }
    }
    await dispatch(
      runCompaction({
        conversationId: 'c1',
        contextWindow: null,
        runStream: fakeRunStream,
      }),
    )
    expect(captured.suppressTools).toBe(true)
    expect(captured.suppressReasoning).toBe(true)
  })

  // The connectors attested-only rule refuses a tainted conversation on a node
  // outside the enclave; the summariser sends the whole history, so it must
  // carry the taint too — including from a message compacted out earlier.
  it.each([
    ['a connector call', true, false],
    ['a connector call in a compacted-out message', true, true],
    ['no connector call', false, false],
  ])('forwards the connector taint to the summariser: %s', async (_label, used, compacted) => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    const seed = buildMessages(5)
    if (used) {
      seed[1] = {
        ...seed[1],
        compactedOut: compacted,
        items: [
          ...seed[1].items,
          { type: 'tool_call', id: 'fc_1', name: 'linear__list_issues', arguments: '' },
        ],
      }
    }
    const store = buildStore(seed)
    const dispatch = store.dispatch as AppThunkDispatch
    let captured!: RunStreamOptions
    const fakeRunStream: typeof runZsStream = (opts: RunStreamOptions) => {
      captured = opts
      queueMicrotask(() => {
        opts.onTextDelta({ itemId: 't1', delta: 'rollup' })
        opts.onDone()
      })
      return { metricsRef: metricsStub() }
    }
    try {
      await dispatch(
        runCompaction({ conversationId: 'c1', contextWindow: null, runStream: fakeRunStream }),
      )
    } finally {
      vi.unstubAllEnvs()
    }
    expect(captured.connectorTainted).toBe(used)
  })

  it('returns ok=false with reason=no-cut when there is nothing in the slice to compact', async () => {
    // Empty slice — no user turns, no assistant turns. Even with
    // K=1 (the most aggressive setting) there's nothing the cut
    // could roll up into the anchor.
    const store = buildStore([])
    const dispatch = store.dispatch as AppThunkDispatch
    const fakeRunStream = vi.fn() as unknown as typeof runZsStream
    const result = await dispatch(
      runCompaction({
        conversationId: 'c1',
        contextWindow: null,
        runStream: fakeRunStream,
      }),
    )
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('no-cut')
    expect(fakeRunStream).not.toHaveBeenCalled()
  })
})
