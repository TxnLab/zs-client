// The connector side of the user checkpoints: when a lookup asks, what each
// answer does (trust scopes, the turn budget, the activity line), and that the
// checkpoint holds even when nothing asked. The loop's side (parallel prompts,
// expiry ending the turn, what the next round carries) is in
// stream/client-tools.test.ts.

import type { Tool } from '@modelcontextprotocol/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { journalMock } = vi.hoisted(() => ({ journalMock: vi.fn() }))
vi.mock('../diagnostics/journal.ts', () => ({ recordJournalEvent: journalMock }))

import type { ResponseCreateParamsStreaming } from 'openai/resources/responses/responses'

import {
  runClientToolLoop,
  type CallDecision,
  type ClientTool,
  type ClientToolCall,
  type ClientToolContext,
} from '../stream/client-tools.ts'
import {
  CONNECTOR_DECLINED_OUTPUT,
  CONNECTOR_TURN_MAX_CALLS,
  CONNECTOR_VENDOR_MAX_CALLS,
  createChatConnectors,
  resetConnectorTools,
  type TurnApprovals,
} from './chat-connectors.ts'
import type { ConnectorsKey } from './codec-store.ts'
import type { ConnectorRuntime } from './mcp-runtime.ts'
import {
  createTurnStore,
  promptTimeoutMs,
  PROMPT_TIMEOUT_MS,
  roundOf,
  turnStore,
  type Prompt,
  type PromptAnswer,
} from './approvals/turn-store.ts'
import linearPage from './__fixtures__/linear-list-issues-truncated.json'
import { formatConnectorResult, type ConnectorCallResult } from './chat-definitions.ts'
import { argRows, extractItems } from './chat-presenters.ts'
import { LINEAR_LIST_DEFAULT_LIMIT } from './linear-output.ts'
import { getConnectorSettings, setConnectorSetting, setTrustedEverywhere } from './settings.ts'
import { createConnectorTurnBudget, TOOL_TIME_BUDGET_MS } from './turn-budget.ts'

const SECRET_ARG = 'SECRET-QUERY'
const SECRET_RESULT = 'SECRET-WORKSPACE-TEXT'
const KEY = { credentialId: 'cred', codec: {} } as unknown as ConnectorsKey

const LINEAR_TOOLS: Tool[] = [
  {
    name: 'list_issues',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
  },
  { name: 'get_issue', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
]

function setup(approvals: Partial<TurnApprovals> = {}) {
  const runtime: ConnectorRuntime & { callTool: ReturnType<typeof vi.fn> } = {
    listTools: vi.fn(async (vendorId: string) => ({
      ok: true as const,
      value:
        vendorId === 'notion'
          ? [{ name: 'notion-search', inputSchema: { type: 'object' as const, properties: {} } }]
          : LINEAR_TOOLS,
    })),
    callTool: vi.fn(async () => ({
      ok: true as const,
      value: { content: [{ type: 'text' as const, text: SECRET_RESULT }] },
    })),
    reset: vi.fn(),
    resetAll: vi.fn(),
  }
  const store = createTurnStore({ timeoutMs: () => 60_000 })
  const connectors = createChatConnectors({
    runtime: async () => runtime,
    key: () => KEY,
    hasConnection: async () => true,
    onNeedsReconnect: vi.fn(),
    warmWaitMs: 20,
    turnStore: store,
  })
  const onTrustChat = vi.fn()
  const turn = (
    over: Partial<TurnApprovals> = {},
    vendors: Array<'linear' | 'notion'> = ['linear'],
  ) =>
    connectors.toolsForTurn(vendors, {
      conversationId: 'conv',
      chatTrusted: [],
      onTrustChat,
      attested: null,
      ...approvals,
      ...over,
    })
  return { runtime, store, turn, onTrustChat, connectors }
}

const ctx = (over: Partial<ClientToolContext> = {}): ClientToolContext => ({
  conversationId: 'conv',
  messageId: 'msg',
  tables: [],
  ...over,
})
let n = 0
const call = (name = 'linear__list_issues', args = `{"query":"${SECRET_ARG}"}`): ClientToolCall => {
  n += 1
  return { name, callId: `call_${n}`, itemId: `fc_${n}`, arguments: args }
}
const tool = (tools: ClientTool[], name = 'linear__list_issues') =>
  tools.find((t) => t.definition.name === name)!

/** Opens the request prompt and answers it once it shows. */
async function answerRequest(
  s: ReturnType<typeof setup>,
  t: ClientTool,
  c: ClientToolCall,
  answer: Parameters<ReturnType<typeof createTurnStore>['answer']>[1],
  cx = ctx(),
) {
  const pending = t.approval!.request!(c, cx)
  expect(pending).not.toBeNull()
  s.store.answer(`${cx.messageId}:${c.callId}`, answer)
  return pending
}

beforeEach(() => {
  localStorage.clear()
  journalMock.mockReset()
})
afterEach(() => {
  localStorage.clear()
  vi.useRealTimers()
})

describe('the request prompt', () => {
  it('asks by default, showing the call as made, and runs it once allowed', async () => {
    const s = setup()
    const t = tool(await s.turn())
    const c = call()
    const pending = t.approval!.request!(c, ctx())
    const prompt = s.store.getSnapshot().prompts[0]
    expect(prompt).toMatchObject({
      stage: 'request',
      vendor: 'linear',
      tool: 'linear__list_issues',
      args: { query: SECRET_ARG },
      itemId: c.itemId,
      messageId: 'msg',
    })
    s.store.answer(prompt.key, 'allow')
    expect(await pending).toBe('allow')
    expect(await t.execute(c, ctx())).toBe(SECRET_RESULT)
    expect(s.runtime.callTool).toHaveBeenCalledTimes(1)
  })

  // The card is the checkpoint for what goes to the vendor: a default the
  // call will carry is shown, and is what runs.
  it('shows the default limit the call will carry, and runs with it', async () => {
    const s = setup()
    const t = tool(await s.turn())
    const c = call()
    const pending = t.approval!.request!(c, ctx())
    const prompt = s.store.getSnapshot().prompts[0]
    expect(prompt.args).toEqual({ query: SECRET_ARG, limit: LINEAR_LIST_DEFAULT_LIMIT })
    s.store.answer(prompt.key, 'allow')
    await pending
    await t.execute(c, ctx())
    expect(s.runtime.callTool.mock.calls[0][2]).toEqual(prompt.args)
  })

  it('deny: nothing reaches the vendor, and the line says denied', async () => {
    const s = setup()
    const t = tool(await s.turn())
    const c = call()
    expect(await answerRequest(s, t, c, 'deny')).toBe('deny')
    // Even if something still called execute, the vendor is not reached.
    expect(await t.execute(c, ctx())).toBe(CONNECTOR_DECLINED_OUTPUT)
    expect(s.runtime.callTool).not.toHaveBeenCalled()
    expect(s.store.getActivity(`msg:${c.callId}`)?.status).toBe('denied')
  })

  it('the checkpoint holds without a prompt: an unasked call never reaches the vendor', async () => {
    const s = setup()
    const t = tool(await s.turn())
    expect(await t.execute(call(), ctx())).toBe(CONNECTOR_DECLINED_OUTPUT)
    expect(s.runtime.callTool).not.toHaveBeenCalled()
    expect(journalMock.mock.calls.map(([e]) => e.payload.outcome)).toContain('unapproved')
  })

  it('asks nothing when "Ask before each lookup" is off, and the call runs', async () => {
    setConnectorSetting('askBeforeLookup', false)
    const s = setup()
    const t = tool(await s.turn())
    const c = call()
    expect(t.approval!.request!(c, ctx())).toBeNull()
    expect(await t.execute(c, ctx())).toBe(SECRET_RESULT)
  })

  it('asks nothing for a call that would be refused anyway', async () => {
    const s = setup()
    const t = tool(await s.turn())
    expect(t.approval!.request!(call('linear__list_issues', 'not json'), ctx())).toBeNull()
    expect(t.approval!.request!(call('linear__save_issue', '{}'), ctx())).toBeNull()
    // Curated, but this server didn't list it: execute would refuse it.
    expect(t.approval!.request!(call('linear__list_projects', '{}'), ctx())).toBeNull()
    expect(s.store.getSnapshot().prompts).toEqual([])
  })

  it('unanswered: expired at the deadline, and the line says so', async () => {
    vi.useFakeTimers()
    const s = setup()
    const t = tool(await s.turn())
    const c = call()
    const pending = t.approval!.request!(c, ctx())
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await pending).toBe('expired')
    expect(s.store.getActivity(`msg:${c.callId}`)?.status).toBe('expired')
    expect(s.store.getSnapshot().prompts).toEqual([])
  })

  it('a stop rejects the prompt and removes it', async () => {
    const s = setup()
    const t = tool(await s.turn())
    const controller = new AbortController()
    const pending = t.approval!.request!(call(), ctx({ signal: controller.signal }))
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(s.store.getSnapshot().prompts).toEqual([])
  })

  it('a lock or profile switch (reset) stops open prompts; the line says not run', async () => {
    const s = setup()
    const t = tool(await s.turn())
    const c = call()
    const pending = t.approval!.request!(c, ctx())
    s.store.reset()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(s.store.getSnapshot().prompts).toEqual([])
  })

  it('a vendor error leaves a failed line with no chips', async () => {
    setConnectorSetting('askBeforeLookup', false)
    const s = setup()
    s.runtime.callTool.mockResolvedValueOnce({
      ok: true,
      value: { content: [{ type: 'text', text: 'boom' }], isError: true },
    })
    const t = tool(await s.turn())
    const c = call()
    await t.execute(c, ctx())
    expect(s.store.getActivity(`msg:${c.callId}`)).toMatchObject({ status: 'failed', items: [] })
  })

  it('a session lock (expireAll) answers every open prompt as unanswered', async () => {
    const s = setup()
    const t = tool(await s.turn())
    const a = t.approval!.request!(call(), ctx())
    const b = t.approval!.request!(call(), ctx())
    s.store.expireAll()
    expect(await a).toBe('expired')
    expect(await b).toBe('expired')
  })
})

describe('always allow', () => {
  it('in this chat: saved on the conversation, covers the open siblings, and the next turn asks nothing', async () => {
    const s = setup()
    const t = tool(await s.turn())
    const first = call()
    const sibling = call('linear__get_issue', '{"id":"ENG-1"}')
    const siblingPending = tool(await s.turn(), 'linear__get_issue').approval!.request!(
      sibling,
      ctx(),
    )
    expect(await answerRequest(s, t, first, 'always-chat')).toBe('allow')
    expect(s.onTrustChat).toHaveBeenCalledWith('linear')
    expect(await siblingPending).toBe('allow')

    // The next turn in this chat reads its saved list.
    const next = tool(await s.turn({ chatTrusted: ['linear'] }))
    const c = call()
    expect(next.approval!.request!(c, ctx())).toBeNull()
    expect(await next.execute(c, ctx())).toBe(SECRET_RESULT)
    expect(s.store.getActivity(`msg:${c.callId}`)?.trusted).toBe('chat')

    // Another chat still asks.
    const other = tool(await s.turn({ conversationId: 'other', chatTrusted: [] }))
    expect(other.approval!.request!(call(), ctx({ conversationId: 'other' }))).not.toBeNull()
  })

  it('in every chat: a profile setting, which Settings can clear', async () => {
    const s = setup()
    const t = tool(await s.turn())
    expect(await answerRequest(s, t, call(), 'always-all')).toBe('allow')
    expect(getConnectorSettings().trustedEverywhere).toEqual(['linear'])
    expect(s.onTrustChat).not.toHaveBeenCalled()

    const other = tool(await s.turn({ conversationId: 'other' }))
    expect(other.approval!.request!(call(), ctx({ conversationId: 'other' }))).toBeNull()

    setTrustedEverywhere('linear', false)
    expect(other.approval!.request!(call(), ctx({ conversationId: 'other' }))).not.toBeNull()
  })
})

describe('the turn budget', () => {
  it('a denied call makes no vendor call, so it spends none of the turn budget', async () => {
    const s = setup()
    const t = tool(await s.turn())
    await answerRequest(s, t, call(), 'deny')
    for (let i = 0; i < CONNECTOR_VENDOR_MAX_CALLS; i++) {
      const c = call()
      await answerRequest(s, t, c, 'allow')
      expect(await t.execute(c, ctx())).toBe(SECRET_RESULT)
    }
    const over = call()
    await answerRequest(s, t, over, 'allow')
    expect(await t.execute(over, ctx())).toMatchObject({
      refused: 'limit',
      output: expect.stringContaining('Linear lookups per turn is reached'),
    })
    expect(s.runtime.callTool).toHaveBeenCalledTimes(CONNECTOR_VENDOR_MAX_CALLS)
  })

  it("a result the user didn't send still spent the vendor call", async () => {
    setConnectorSetting('reviewResults', true)
    setConnectorSetting('askBeforeLookup', false)
    const s = setup()
    const t = tool(await s.turn())
    for (let i = 0; i < CONNECTOR_VENDOR_MAX_CALLS; i++) {
      const c = call()
      const out = (await t.execute(c, ctx())) as string
      const pending = t.approval!.review!(c, out, ctx())
      s.store.answer(`msg:${c.callId}`, 'dont-send')
      expect(await pending).toBe('dont-send')
    }
    expect(await t.execute(call(), ctx())).toMatchObject({
      refused: 'limit',
      output: expect.stringContaining('Linear lookups per turn is reached'),
    })
  })
})

describe('result review', () => {
  it('asks nothing for a name that is not a curated connector tool', async () => {
    setConnectorSetting('reviewResults', true)
    const s = setup()
    const t = tool(await s.turn())
    expect(t.approval!.review!(call('linear__not_a_tool', '{}'), 'x', ctx())).toBeNull()
    expect(s.store.getSnapshot().prompts).toEqual([])
  })

  it('shows exactly the text it is given, and is off by default', async () => {
    const s = setup({ attested: { kind: 'passthrough', upstreamHost: 'api.x.ai' } })
    const t = tool(await s.turn())
    expect(t.approval!.review!(call(), 'x', ctx())).toBeNull()

    setConnectorSetting('reviewResults', true)
    const c = call()
    const sent = `${SECRET_RESULT}\n\n[Output truncated: …]`
    const pending = t.approval!.review!(c, sent, ctx())
    const prompt = s.store.getSnapshot().prompts[0]
    expect(prompt).toMatchObject({
      stage: 'review',
      sent,
      attested: { kind: 'passthrough', upstreamHost: 'api.x.ai' },
    })
    // The arguments the vendor was actually called with, defaults included.
    expect(prompt.args).toEqual({ query: SECRET_ARG, limit: LINEAR_LIST_DEFAULT_LIMIT })
    s.store.answer(prompt.key, 'send')
    expect(await pending).toBe('send')
  })

  // The review card's Full result, the chips and the model all read the
  // projected text: execute projects the vendor's page before anyone sees it.
  it('reviews the projected Linear page, not the vendor’s raw one', async () => {
    setConnectorSetting('reviewResults', true)
    setConnectorSetting('askBeforeLookup', false)
    const s = setup()
    const raw = JSON.stringify({
      issues: [
        {
          id: 'TST-1',
          uuid: 'b85329f0-a6a9-759c-7e29-2267f8a5bae8',
          title: 'Throttle sync',
          description: 'd'.repeat(500),
          url: 'https://linear.app/acme/issue/TST-1/throttle-sync',
        },
      ],
      hasNextPage: false,
    })
    s.runtime.callTool.mockResolvedValueOnce({
      ok: true,
      value: { content: [{ type: 'text', text: raw }] },
    })
    const t = tool(await s.turn())
    const c = call()
    const out = (await t.execute(c, ctx())) as string
    expect(out).not.toContain('b85329f0')
    expect(out).toContain('"descriptionExcerpt":"dddd')
    expect(out.length).toBeLessThan(raw.length)
    const pending = t.approval!.review!(c, out, ctx())
    expect(s.store.getSnapshot().prompts[0]).toMatchObject({ stage: 'review', sent: out })
    expect(s.store.getActivity(`msg:${c.callId}`)?.items).toEqual([
      expect.objectContaining({ id: 'TST-1', title: 'Throttle sync' }),
    ])
    s.store.answer(`msg:${c.callId}`, 'send')
    expect(await pending).toBe('send')
  })

  // Over the cap even projected, so what the chips hold depends on which text
  // they read: the projected page keeps several times more issues whole.
  it('lists the chips from the projected, capped text on a page over the cap', async () => {
    setConnectorSetting('askBeforeLookup', false)
    const s = setup()
    const raw = linearPage.raw as ConnectorCallResult
    s.runtime.callTool.mockResolvedValueOnce({ ok: true, value: raw })
    const t = tool(await s.turn())
    const c = call()
    const out = (await t.execute(c, ctx())) as string
    const chips = s.store.getActivity(`msg:${c.callId}`)?.items ?? []
    const fromOut = extractItems(c.name, out)
    expect(fromOut.kind === 'items' && chips).toEqual(fromOut.kind === 'items' && fromOut.items)
    const unprojected = extractItems(c.name, formatConnectorResult('Linear', raw))
    expect(unprojected.kind === 'items' && chips.length).toBeGreaterThan(
      unprojected.kind === 'items' ? unprojected.items.length * 2 : Infinity,
    )
  })

  it("don't send: the line says not sent, and its chips are dropped", async () => {
    setConnectorSetting('reviewResults', true)
    setConnectorSetting('askBeforeLookup', false)
    const s = setup()
    const t = tool(await s.turn())
    const c = call()
    const out = (await t.execute(c, ctx())) as string
    const pending = t.approval!.review!(c, out, ctx())
    s.store.answer(`msg:${c.callId}`, 'dont-send')
    expect(await pending).toBe('dont-send')
    expect(s.store.getActivity(`msg:${c.callId}`)).toMatchObject({ status: 'not-sent', items: [] })
  })

  it('dev builds keep the raw result for fixture capture; it never leaves the prompt', async () => {
    setConnectorSetting('reviewResults', true)
    setConnectorSetting('askBeforeLookup', false)
    const s = setup()
    const t = tool(await s.turn())
    const c = call()
    const out = (await t.execute(c, ctx())) as string
    void t.approval!.review!(c, out, ctx())
    const prompt = s.store.getSnapshot().prompts[0]
    expect(prompt.stage === 'review' && prompt.devRawResult).toEqual({
      content: [{ type: 'text', text: SECRET_RESULT }],
    })
  })
})

describe('the journal', () => {
  it('records decisions as metadata only: no arguments, results or text', async () => {
    setConnectorSetting('reviewResults', true)
    const s = setup()
    const t = tool(await s.turn())
    const c = call()
    await answerRequest(s, t, c, 'always-chat')
    const out = (await t.execute(c, ctx())) as string
    const pending = t.approval!.review!(c, out, ctx())
    s.store.answer(`msg:${c.callId}`, 'send')
    await pending
    // Another chat: this one now always allows Linear.
    await answerRequest(s, t, call(), 'deny', ctx({ conversationId: 'other' }))

    const events = journalMock.mock.calls.map(([e]) => e)
    const approvals = events.filter((e) => e.type === 'request:connector-approval')
    expect(approvals.map((e) => Object.keys(e.payload).sort())).toEqual([
      ['decision', 'ms', 'scope', 'tool', 'vendor'],
      ['decision', 'ms', 'scope', 'tool', 'vendor'],
    ])
    expect(approvals.map((e) => [e.payload.decision, e.payload.scope])).toEqual([
      ['always', 'chat'],
      ['deny', 'once'],
    ])
    const reviews = events.filter((e) => e.type === 'request:connector-review')
    expect(reviews.map((e) => e.payload.decision)).toEqual(['send'])
    const dump = JSON.stringify(events)
    expect(dump).not.toContain(SECRET_ARG)
    expect(dump).not.toContain(SECRET_RESULT)
    expect(dump).not.toContain(CONNECTOR_DECLINED_OUTPUT)
  })
})

describe('how long a prompt waits', () => {
  it('ten minutes, never past the inactivity lock', () => {
    expect(promptTimeoutMs(30 * 60_000)).toBe(PROMPT_TIMEOUT_MS)
    expect(promptTimeoutMs(5 * 60_000)).toBe(5 * 60_000 - 5_000)
    expect(promptTimeoutMs(60_000)).toBe(55_000)
  })
})

describe('pins from the mutation run', () => {
  it('a review nobody answers sends nothing: expired, never sent', async () => {
    setConnectorSetting('reviewResults', true)
    setConnectorSetting('askBeforeLookup', false)
    vi.useFakeTimers()
    const s = setup()
    const t = tool(await s.turn())
    const c = call()
    const out = (await t.execute(c, ctx())) as string
    const pending = t.approval!.review!(c, out, ctx())
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await pending).toBe('expired')
    expect(s.store.getActivity(`msg:${c.callId}`)).toMatchObject({ status: 'expired', items: [] })
  })

  it('Stop during review closes the card and says the result was not sent', async () => {
    setConnectorSetting('reviewResults', true)
    setConnectorSetting('askBeforeLookup', false)
    const s = setup()
    const t = tool(await s.turn())
    const c = call()
    const out = (await t.execute(c, ctx())) as string
    const controller = new AbortController()
    const pending = t.approval!.review!(c, out, ctx({ signal: controller.signal }))
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(s.store.getSnapshot().prompts).toEqual([])
    expect(s.store.getActivity(`msg:${c.callId}`)?.status).toBe('not-sent')
  })

  it('Stop during a request says the lookup was not run', async () => {
    const s = setup()
    const t = tool(await s.turn())
    const c = call()
    const controller = new AbortController()
    const pending = t.approval!.request!(c, ctx({ signal: controller.signal }))
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(s.store.getActivity(`msg:${c.callId}`)?.status).toBe('not-run')
  })

  it('calls refused as unapproved spend none of the turn budget', async () => {
    const s = setup()
    const t = tool(await s.turn())
    for (let i = 0; i < CONNECTOR_TURN_MAX_CALLS; i++) {
      expect(await t.execute(call(), ctx())).toBe(CONNECTOR_DECLINED_OUTPUT)
    }
    const allowed = call()
    await answerRequest(s, t, allowed, 'allow')
    expect(await t.execute(allowed, ctx())).toBe(SECRET_RESULT)
  })

  it('asks nothing for a connector this chat has off, or one that needs reconnecting', async () => {
    const s = setup()
    const t = tool(await s.turn())
    expect(t.approval!.request!(call('notion__search', '{}'), ctx())).toBeNull()
    setConnectorSetting('askBeforeLookup', false)
    s.runtime.callTool.mockResolvedValueOnce({ ok: false, failure: 'reauthorize' })
    await t.execute(call(), ctx())
    setConnectorSetting('askBeforeLookup', true)
    expect(t.approval!.request!(call(), ctx())).toBeNull()
  })

  it('a chat trusted at turn start asks nothing (the saved list is read)', async () => {
    const s = setup()
    const t = tool(await s.turn({ chatTrusted: ['linear'] }))
    const c = call()
    expect(t.approval!.request!(c, ctx())).toBeNull()
    expect(s.store.getActivity(`msg:${c.callId}`)?.trusted).toBe('chat')
  })

  it('"always in this chat" covers the rest of the same turn, too', async () => {
    const s = setup()
    const t = tool(await s.turn())
    await answerRequest(s, t, call(), 'always-chat')
    expect(t.approval!.request!(call(), ctx())).toBeNull()
  })

  it('a finished lookup keeps the items its sent text holds, for the chips', async () => {
    setConnectorSetting('askBeforeLookup', false)
    const s = setup()
    s.runtime.callTool.mockResolvedValueOnce({
      ok: true,
      value: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              issues: [{ id: 'TST-1', title: 'One', url: 'https://linear.app/x/issue/TST-1' }],
            }),
          },
        ],
      },
    })
    const t = tool(await s.turn())
    const c = call()
    await t.execute(c, ctx())
    expect(s.store.getActivity(`msg:${c.callId}`)).toMatchObject({
      status: 'done',
      items: [{ id: 'TST-1', title: 'One', link: 'https://linear.app/x/issue/TST-1' }],
    })
  })

  // The resume re-gate holds the rest of the attempt to what the card said.
  it('tells the pipeline when a review card claims an attested destination', async () => {
    setConnectorSetting('reviewResults', true)
    const onAttestedReview = vi.fn()
    const s = setup({ attested: { kind: 'sealed-local' }, onAttestedReview })
    const t = tool(await s.turn())
    void t.approval!.review!(call(), 'x', ctx())
    expect(onAttestedReview).toHaveBeenCalledTimes(1)
  })

  it('claims nothing when the card shows the operator line, or no card is shown', async () => {
    const onAttestedReview = vi.fn()
    const off = setup({ attested: { kind: 'sealed-local' }, onAttestedReview })
    expect(tool(await off.turn()).approval!.review!(call(), 'x', ctx())).toBeNull()
    setConnectorSetting('reviewResults', true)
    const s = setup({ attested: null, onAttestedReview })
    void tool(await s.turn()).approval!.review!(call(), 'x', ctx())
    expect(onAttestedReview).not.toHaveBeenCalled()
  })

  // A caller that passes no approvals makes no attested claim.
  it('claims nothing about the destination when the turn passes no approvals', async () => {
    setConnectorSetting('reviewResults', true)
    const s = setup()
    const tools = await s.connectors.toolsForTurn(['linear'])
    void tool(tools).approval!.review!(call(), 'x', ctx())
    expect(s.store.getSnapshot().prompts[0]).toMatchObject({ stage: 'review', attested: null })
  })

  it('the review keeps the operator line unless the attempt is attested', async () => {
    setConnectorSetting('reviewResults', true)
    const s = setup()
    const t = tool(await s.turn())
    void t.approval!.review!(call(), 'x', ctx())
    expect(s.store.getSnapshot().prompts[0]).toMatchObject({ stage: 'review', attested: null })
  })
})

describe('pins from the mutation run, round 3', () => {
  it('"always in this chat" leaves another chat’s open card alone', async () => {
    const s = setup()
    const here = tool(await s.turn())
    const there = tool(await s.turn({ conversationId: 'other' }))
    const otherCall = call()
    const otherPending = there.approval!.request!(
      otherCall,
      ctx({ conversationId: 'other', messageId: 'm2' }),
    )
    await answerRequest(s, here, call(), 'always-chat')
    expect(s.store.getSnapshot().prompts.map((p) => p.key)).toEqual([`m2:${otherCall.callId}`])
    s.store.answer(`m2:${otherCall.callId}`, 'deny')
    expect(await otherPending).toBe('deny')
  })

  it('asks nothing for a connector that is warm here but off in this turn', async () => {
    const s = setup()
    // Another turn had Notion on, so its tools are listed in this tab.
    const both = await s.turn({}, ['linear', 'notion'])
    expect(both.map((t) => t.definition.name)).toContain('notion__search')
    const t = tool(await s.turn())
    expect(t.approval!.request!(call('notion__search', '{"query":"x"}'), ctx())).toBeNull()
  })

  it("don't send drops chips the result had", async () => {
    setConnectorSetting('reviewResults', true)
    setConnectorSetting('askBeforeLookup', false)
    const s = setup()
    s.runtime.callTool.mockResolvedValueOnce({
      ok: true,
      value: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ issues: [{ id: 'TST-1', title: 'One' }] }),
          },
        ],
      },
    })
    const t = tool(await s.turn())
    const c = call()
    const out = (await t.execute(c, ctx())) as string
    expect(s.store.getActivity(`msg:${c.callId}`)?.items).toHaveLength(1)
    const pending = t.approval!.review!(c, out, ctx())
    s.store.answer(`msg:${c.callId}`, 'dont-send')
    await pending
    expect(s.store.getActivity(`msg:${c.callId}`)).toMatchObject({ status: 'not-sent', items: [] })
  })
})

describe('a profile switch', () => {
  it('stops the tab’s open prompts (resetConnectorTools)', async () => {
    const pending = turnStore.ask({
      key: 'm:c',
      messageId: 'm',
      conversationId: 'c',
      callId: 'c',
      itemId: 'c',
      vendor: 'linear',
      tool: 'linear__list_issues',
      args: {},
      stage: 'request',
    })
    resetConnectorTools()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })
})

// Only the vendor call counts toward the turn's tool time: a user who takes
// two minutes to click Allow mustn't cost the turn its lookups.
describe('tool time and approvals', () => {
  function clocked() {
    let clock = 0
    const runtime: ConnectorRuntime & { callTool: ReturnType<typeof vi.fn> } = {
      listTools: vi.fn(async () => ({ ok: true as const, value: LINEAR_TOOLS })),
      callTool: vi.fn(async () => {
        clock += 1_000
        return { ok: true as const, value: { content: [{ type: 'text' as const, text: 'r' }] } }
      }),
      reset: vi.fn(),
      resetAll: vi.fn(),
    }
    const store = createTurnStore({ timeoutMs: () => 600_000 })
    const connectors = createChatConnectors({
      runtime: async () => runtime,
      key: () => KEY,
      hasConnection: async () => true,
      onNeedsReconnect: vi.fn(),
      warmWaitMs: 20,
      turnStore: store,
      now: () => clock,
    })
    const limits = createConnectorTurnBudget({
      contextWindow: null,
      maxOutputTokens: 32_768,
      boundVersion: 1,
      defersFit: false,
    })
    const turn = () =>
      connectors.toolsForTurn(
        ['linear'],
        { conversationId: 'conv', chatTrusted: [], attested: null },
        limits,
      )
    return { runtime, store, limits, turn, advance: (ms: number) => (clock += ms) }
  }

  it('a two-minute wait on a request card spends none of the turn’s tool time', async () => {
    const s = clocked()
    const t = tool(await s.turn())
    for (let i = 0; i < 3; i++) {
      const c = call()
      const pending = t.approval!.request!(c, ctx())
      s.advance(TOOL_TIME_BUDGET_MS - 60_000)
      s.store.answer(`msg:${c.callId}`, 'allow')
      expect(await pending).toBe('allow')
      expect(await t.execute(c, ctx())).toBe('r')
    }
    expect(s.limits.summary().toolMs).toBe(3_000)
    expect(s.limits.available('linear')).toBe(true)
  })

  it('vendor calls past the time budget: the next is not run, as a limit, and the tools withdraw', async () => {
    const s = clocked()
    s.runtime.callTool.mockImplementationOnce(async () => {
      s.advance(TOOL_TIME_BUDGET_MS)
      return { ok: true as const, value: { content: [{ type: 'text' as const, text: 'slow' }] } }
    })
    setConnectorSetting('askBeforeLookup', false)
    const t = tool(await s.turn())
    expect(await t.execute(call(), ctx())).toBe('slow')
    expect(s.limits.available('linear')).toBe(false)
    expect(await t.execute(call(), ctx())).toMatchObject({
      refused: 'limit',
      output: expect.stringContaining('This turn has used its time for connector lookups'),
    })
    expect(s.runtime.callTool).toHaveBeenCalledTimes(1)
  })
})

// Batched cards (v3): the loop opens a round's prompts together, the card
// answers them as one, and each line still settles its own call.
describe('batched rounds, through the round loop', () => {
  const FIRST = { model: 'm', input: [] } as unknown as ResponseCreateParamsStreaming

  type Decide = (card: readonly Prompt[]) => ReadonlyMap<string, PromptAnswer> | null

  /** Answers each card the way the UI does: the whole round at once, after it has opened. */
  function answerer(store: ReturnType<typeof createTurnStore>, decide: Decide) {
    const cards: Array<{ stage: Prompt['stage']; keys: string[] }> = []
    const seen = new Set<string>()
    const unsubscribe = store.subscribe(() => {
      queueMicrotask(() => {
        const open = store.getSnapshot().prompts
        const rounds = new Map<string, Prompt[]>()
        for (const p of open) rounds.set(roundOf(p), [...(rounds.get(roundOf(p)) ?? []), p])
        for (const card of rounds.values()) {
          const id = `${card[0].stage}:${card.map((p) => p.key).join()}`
          if (seen.has(id)) continue
          seen.add(id)
          cards.push({ stage: card[0].stage, keys: card.map((p) => p.key) })
          const answers = decide(card)
          if (answers) store.answerRound(answers)
        }
      })
    })
    return { cards, unsubscribe }
  }

  const all =
    (answer: PromptAnswer): Decide =>
    (card) =>
      new Map(card.map((p) => [p.key, answer]))

  async function loop(
    s: ReturnType<typeof setup>,
    rounds: ClientToolCall[][],
    decide: Decide,
    opts: { vendors?: Array<'linear' | 'notion'>; signal?: AbortSignal; failAt?: number } = {},
  ) {
    const tools = await s.connectors.toolsForTurn(opts.vendors ?? ['linear', 'notion'], {
      conversationId: 'conv',
      chatTrusted: [],
      onTrustChat: s.onTrustChat,
      attested: null,
    })
    const { cards, unsubscribe } = answerer(s.store, decide)
    const decided: Array<[string, CallDecision]> = []
    const bodies: ResponseCreateParamsStreaming[] = []
    let i = 0
    try {
      const result = await runClientToolLoop({
        firstBody: FIRST,
        operatorTools: [],
        offered: new Map(tools.map((t) => [t.definition.name, t])),
        ctx: ctx({ signal: opts.signal }),
        maxRounds: 6,
        runRound: async () => {
          if (i === opts.failAt) throw new Error('the round failed')
          return i < rounds.length
            ? { clientCalls: rounds[i++], answered: false }
            : { clientCalls: [], answered: true }
        },
        onNextRound: (b) => bodies.push(b),
        onCallDecided: (c, d) => decided.push([c.callId, d]),
      })
      return { result, cards, decided, bodies }
    } finally {
      unsubscribe()
    }
  }

  const outputsOf = (b: ResponseCreateParamsStreaming) =>
    Object.fromEntries(
      (b.input as Array<{ type?: string; call_id?: string; output?: string }>)
        .filter((x) => x.type === 'function_call_output')
        .map((x) => [x.call_id, x.output]),
    )

  it('a mixed Linear and Notion round is one card, and both run once allowed', async () => {
    const s = setup()
    const lin = call()
    const not = call('notion__search', '{"query":"roadmap"}')
    const { cards, decided } = await loop(s, [[lin, not]], all('allow'))
    expect(cards).toEqual([{ stage: 'request', keys: [`msg:${lin.callId}`, `msg:${not.callId}`] }])
    expect(s.runtime.callTool.mock.calls.map(([v]) => v)).toEqual(['linear', 'notion'])
    expect(decided).toEqual([])
  })

  it('a partly unchecked round: only that lookup is declined, saved as denied, and spends no vendor slot', async () => {
    const s = setup()
    const round1 = [call(), call(), call()]
    // Six reads of another Linear tool: the vendor's 8 hold them only if the
    // declined lookup gave its slot back (2 + 6).
    const round2 = [...Array(6).keys()].map(() => call('linear__get_issue', '{"id":"ENG-1"}'))
    const { cards, decided, bodies } = await loop(s, [round1, round2], (card) =>
      card[0].callId === round1[0].callId
        ? new Map(card.map((p) => [p.key, p.callId === round1[1].callId ? 'deny' : 'allow']))
        : new Map(card.map((p) => [p.key, 'allow' as const])),
    )
    expect(cards.map((c) => c.keys.length)).toEqual([3, 6])
    expect(decided).toEqual([[round1[1].callId, 'denied']])
    expect(outputsOf(bodies[0])[round1[1].callId]).toBe(CONNECTOR_DECLINED_OUTPUT)
    expect(outputsOf(bodies[0])[round1[0].callId]).toBe(SECRET_RESULT)
    expect(s.runtime.callTool).toHaveBeenCalledTimes(8)
  })

  it('a declined lookup still spends its tool’s own allowance', async () => {
    const s = setup()
    const round1 = [call(), call(), call()]
    // The tool's 8 less the three of round 1 (the declined one counted) leave 5.
    const round2 = [...Array(6).keys()].map(() => call())
    const { cards, bodies } = await loop(
      s,
      [round1, round2],
      (card) => new Map(card.map((p) => [p.key, p.callId === round1[1].callId ? 'deny' : 'allow'])),
    )
    expect(cards.map((c) => c.keys.length)).toEqual([3, 5])
    expect(outputsOf(bodies[1])[round2[5].callId]).toContain('No more Linear lookups')
    expect(s.runtime.callTool).toHaveBeenCalledTimes(7)
  })

  it('a card nobody answers expires as one, and the turn ends with nothing run', async () => {
    vi.useFakeTimers()
    const s = setup()
    const calls = [call(), call('notion__search', '{}')]
    const pending = loop(s, [calls], () => null)
    await vi.advanceTimersByTimeAsync(0)
    const open = s.store.getSnapshot().prompts
    expect(open).toHaveLength(2)
    expect(new Set(open.map((p) => p.deadline)).size).toBe(1)
    await vi.advanceTimersByTimeAsync(60_000)
    const { result, decided } = await pending
    expect(result.endedBy).toBe('expired')
    expect(decided).toEqual(calls.map((c) => [c.callId, 'expired']))
    expect(s.runtime.callTool).not.toHaveBeenCalled()
  })

  it('"for this reply" covers a later round of that connector, and asks again when another joins', async () => {
    const s = setup()
    const r1 = [call(), call()]
    const r2 = [call('linear__get_issue', '{"id":"ENG-1"}')]
    const r3 = [call(), call('notion__search', '{}')]
    const { cards } = await loop(s, [r1, r2, r3], all('always-reply'))
    expect(cards).toEqual([
      { stage: 'request', keys: r1.map((c) => `msg:${c.callId}`) },
      // Round 2 asked nothing; in round 3, only Notion's lookup is on the card.
      { stage: 'request', keys: [`msg:${r3[1].callId}`] },
    ])
    expect(s.runtime.callTool).toHaveBeenCalledTimes(5)
    expect(s.store.getActivity(`msg:${r2[0].callId}`)?.trusted).toBe('reply')
    // Nothing is saved on the chat or the profile.
    expect(s.onTrustChat).not.toHaveBeenCalled()
    expect(getConnectorSettings().trustedEverywhere).toEqual([])
  })

  it('"for this reply" covers only connectors with a checked line', async () => {
    const s = setup()
    const r1 = [call(), call('notion__search', '{}')]
    const r2 = [call(), call('notion__search', '{}')]
    const { cards } = await loop(
      s,
      [r1, r2],
      (card) => new Map(card.map((p) => [p.key, p.vendor === 'notion' ? 'deny' : 'always-reply'])),
    )
    expect(cards.map((c) => c.keys)).toEqual([
      r1.map((c) => `msg:${c.callId}`),
      [`msg:${r2[1].callId}`],
    ])
  })

  it('"for this reply" skips request cards only: a later round still gets its review card', async () => {
    setConnectorSetting('reviewResults', true)
    const s = setup()
    const r1 = [call(), call()]
    const r2 = [call(), call()]
    const { cards } = await loop(
      s,
      [r1, r2],
      (card) => new Map(card.map((p) => [p.key, p.stage === 'request' ? 'always-reply' : 'send'])),
    )
    expect(cards).toEqual([
      { stage: 'request', keys: r1.map((c) => `msg:${c.callId}`) },
      { stage: 'review', keys: r1.map((c) => `msg:${c.callId}`) },
      { stage: 'review', keys: r2.map((c) => `msg:${c.callId}`) },
    ])
  })

  it('"for this reply" ends with the turn: a new turn asks again, after an answer, a Stop or an error', async () => {
    const s = setup()
    const asksAgain = async () =>
      expect(tool(await s.turn()).approval!.request!(call(), ctx())).not.toBeNull()

    // Answered and done.
    await loop(s, [[call()]], all('always-reply'))
    await asksAgain()

    // Stopped at a later card: Linear granted in round 1, Notion's card open in round 2.
    const stop = new AbortController()
    await expect(
      loop(
        s,
        [[call()], [call('notion__search', '{}')]],
        (card) => {
          if (card[0].vendor !== 'notion') return all('always-reply')(card)
          stop.abort()
          return null
        },
        { signal: stop.signal },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' })
    await asksAgain()

    // A round that fails after the grant: the turn throws.
    await expect(loop(s, [[call()], [call()]], all('always-reply'), { failAt: 1 })).rejects.toThrow(
      'the round failed',
    )
    await asksAgain()
  })

  it('a lock mid-turn voids "for this reply" for the rest of that turn', async () => {
    const s = setup()
    const t = tool(await s.turn())
    expect(await answerRequest(s, t, call(), 'always-reply')).toBe('allow')
    expect(t.approval!.request!(call(), ctx())).toBeNull()
    s.store.reset()
    const after = call()
    const pending = t.approval!.request!(after, ctx())
    expect(pending).not.toBeNull()
    // And the executor won't run a call nobody cleared since.
    s.store.reset()
    await pending!.catch(() => {})
    expect(await t.execute(after, ctx())).toBe(CONNECTOR_DECLINED_OUTPUT)
    expect(s.runtime.callTool).not.toHaveBeenCalled()
  })

  it('the executor still refuses a call no card cleared, even with a reply grant for another connector', async () => {
    const s = setup()
    const tools = await s.turn({}, ['linear', 'notion'])
    expect(await answerRequest(s, tool(tools), call(), 'always-reply')).toBe('allow')
    const notion = call('notion__search', '{}')
    expect(await tool(tools, 'notion__search').execute(notion, ctx())).toBe(
      CONNECTOR_DECLINED_OUTPUT,
    )
    expect(s.runtime.callTool).not.toHaveBeenCalled()
  })

  it('"in this chat" from a card of several lines saves the chat once per connector', async () => {
    const s = setup()
    await loop(s, [[call(), call(), call('notion__search', '{}')]], all('always-chat'))
    expect(s.onTrustChat.mock.calls).toEqual([['linear'], ['notion']])
  })
})

describe('pins from the mutation run (batched)', () => {
  it('a request records its key argument, for a denied line', async () => {
    const s = setup()
    const t = tool(await s.turn())
    const c = call()
    await answerRequest(s, t, c, 'deny')
    expect(s.store.getActivity(`msg:${c.callId}`)?.arg).toBe(
      argRows('linear__list_issues', { query: SECRET_ARG })[0].value,
    )
  })

  it('the journal records "for this reply" as such, and the calls it covers', async () => {
    const s = setup()
    const t = tool(await s.turn())
    await answerRequest(s, t, call(), 'always-reply')
    expect(t.approval!.request!(call(), ctx())).toBeNull()
    const scopes = journalMock.mock.calls
      .map(([e]) => e)
      .filter((e) => e.type === 'request:connector-approval')
      .map((e) => [e.payload.decision, e.payload.scope])
    expect(scopes).toEqual([
      ['always', 'reply'],
      ['allow', 'trusted-reply'],
    ])
  })

  it('"for this reply" on one line leaves another open card alone', async () => {
    const s = setup()
    const t = tool(await s.turn())
    const other = call()
    const otherPending = t.approval!.request!(other, ctx())!
    expect(await answerRequest(s, t, call(), 'always-reply')).toBe('allow')
    expect(s.store.getSnapshot().prompts.map((p) => p.key)).toEqual([`msg:${other.callId}`])
    s.store.answer(`msg:${other.callId}`, 'deny')
    expect(await otherPending).toBe('deny')
  })
})
