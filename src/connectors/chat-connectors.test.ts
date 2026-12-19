import type { Tool } from '@modelcontextprotocol/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { journalMock } = vi.hoisted(() => ({ journalMock: vi.fn() }))
vi.mock('../diagnostics/journal.ts', () => ({ recordJournalEvent: journalMock }))

import type { ClientToolCall, ClientToolContext } from '../stream/client-tools.ts'
import type { ChatVendorId } from './chat-allowlist.ts'
import {
  createChatConnectors,
  type ChatConnectors,
  type ChatConnectorsDeps,
} from './chat-connectors.ts'
import { toolsArrayBytes } from './chat-definitions.ts'
import {
  BOUND_BYTES_PER_CHAR,
  CONNECTOR_TURN_MAX_CALLS,
  CONNECTOR_VENDOR_MAX_CALLS,
  createConnectorTurnBudget,
  PER_CALL_MAX_CHARS,
} from './turn-budget.ts'
import { LINEAR_LIST_DEFAULT_LIMIT } from './linear-output.ts'
import type { ConnectorsKey } from './codec-store.ts'
import type { ConnectorRuntime } from './mcp-runtime.ts'

const SECRET = 'SECRET-WORKSPACE-TEXT'
const KEY = { credentialId: 'cred', codec: {} } as unknown as ConnectorsKey

const LINEAR_TOOLS: Tool[] = [
  {
    name: 'list_issues',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
  },
  { name: 'get_issue', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
  { name: 'save_issue', inputSchema: { type: 'object' } },
]

function fakeRuntime(): ConnectorRuntime & {
  listTools: ReturnType<typeof vi.fn>
  callTool: ReturnType<typeof vi.fn>
} {
  return {
    listTools: vi.fn(async (vendorId: ChatVendorId) => ({
      ok: true as const,
      value: vendorId === 'linear' ? LINEAR_TOOLS : [],
    })),
    callTool: vi.fn(async () => ({
      ok: true as const,
      value: { content: [{ type: 'text' as const, text: SECRET }] },
    })),
    reset: vi.fn(),
    resetAll: vi.fn(),
  }
}

function setup(over: Partial<ChatConnectorsDeps> = {}) {
  const runtime = fakeRuntime()
  const enabled = new Set<ChatVendorId>(['linear'])
  const connected = new Set<ChatVendorId>(['linear'])
  const onNeedsReconnect = vi.fn()
  const connectors = onFor(
    enabled,
    createChatConnectors({
      runtime: async () => runtime,
      key: () => KEY,
      hasConnection: async (_k, v) => connected.has(v),
      onNeedsReconnect,
      warmWaitMs: 20,
      ...over,
    }),
  )
  return { connectors, runtime, enabled, connected, onNeedsReconnect }
}

// `enabled` stands in for the chat's active set: by default each call asks for
// whatever it holds at that moment, as a turn reads its chat's list.
function onFor(enabled: Set<ChatVendorId>, raw: ChatConnectors) {
  return {
    ...raw,
    toolsForTurn: (
      vendors: readonly ChatVendorId[] = [...enabled],
      ...rest: Parameters<ChatConnectors['toolsForTurn']> extends [unknown, ...infer R] ? R : never
    ) => raw.toolsForTurn(vendors, ...rest),
    offeredBytes: (vendors: readonly ChatVendorId[] = [...enabled]) => raw.offeredBytes(vendors),
    warmAll: () => raw.warm([...enabled]),
  }
}

const ctx: ClientToolContext = { conversationId: 'conv', tables: [] }
const call = (name: string, args = '{"query":"q"}'): ClientToolCall => ({
  name,
  callId: 'call_1',
  itemId: 'fc_1',
  arguments: args,
})

beforeEach(() => {
  journalMock.mockReset()
  // These drive execute directly, as a turn with "Ask before each lookup" off
  // does; the prompts have their own suite (chat-connectors.approvals.test.ts).
  localStorage.setItem('hayai:connectorApprovals:ask', '0')
})
afterEach(() => localStorage.removeItem('hayai:connectorApprovals:ask'))
afterEach(() => vi.useRealTimers())

describe('connector tools for a turn', () => {
  it('offers the curated tools of an enabled, connected vendor, capped and unsaved', async () => {
    const { connectors } = setup()
    const tools = await connectors.toolsForTurn()
    expect(tools.map((t) => t.definition.name)).toEqual([
      'linear__list_issues',
      'linear__get_issue',
    ])
    for (const t of tools) {
      expect(t.maxCalls).toBe(CONNECTOR_VENDOR_MAX_CALLS)
      expect(t.saveOutput).toBe(false)
      expect(t.unansweredReason).toBe('connector-unanswered')
      expect(t.forceAnswer.output).toContain(`Do not call ${t.definition.name} again`)
    }
    expect(
      tools[0].isOffered({ suppressTools: false, modelSupportsTools: true, hasTables: false }),
    ).toBe(true)
    expect(
      tools[0].isOffered({ suppressTools: true, modelSupportsTools: true, hasTables: false }),
    ).toBe(false)
    expect(
      tools[0].isOffered({ suppressTools: false, modelSupportsTools: false, hasTables: false }),
    ).toBe(false)
    // The composer's byte count is exactly the definitions the turn offers.
    expect(connectors.offeredBytes()).toBe(toolsArrayBytes(connectors.view().linear.tools))
    expect(connectors.offeredBytes()).toBeGreaterThan(0)
  })

  it('offers nothing for a vendor switched off or disconnected, and forgets its bytes', async () => {
    const s = setup()
    await s.connectors.toolsForTurn()
    s.connected.delete('linear')
    expect(await s.connectors.toolsForTurn()).toEqual([])
    expect(s.connectors.offeredBytes()).toBe(0)
    s.connected.add('linear')
    s.enabled.delete('linear')
    expect(await s.connectors.toolsForTurn()).toEqual([])
  })

  it('offers only the vendors on for this chat, whatever else is connected and warm', async () => {
    const s = setup()
    s.connected.add('notion')
    await s.connectors.warm(['linear', 'notion'])
    expect(s.connectors.view().notion.status).toBe('ready')
    expect(await s.connectors.toolsForTurn([])).toEqual([])
    expect(s.connectors.offeredBytes([])).toBe(0)
    const linearOnly = await s.connectors.toolsForTurn(['linear'])
    expect(linearOnly.every((t) => t.definition.name.startsWith('linear__'))).toBe(true)
    expect(s.connectors.offeredBytes(['linear'])).toBe(
      toolsArrayBytes(s.connectors.view().linear.tools),
    )
  })

  it('says which of a chat’s vendors are connected here, and remembers what it saw', async () => {
    const s = setup()
    expect(s.connectors.connection('linear')).toBeUndefined()
    expect(await s.connectors.connectedAmong(['linear', 'notion', 'folder'])).toEqual(['linear'])
    expect(s.connectors.connection('linear')).toBe(true)
    expect(s.connectors.connection('notion')).toBe(false)
    // A turn that finds the connection gone updates it too.
    s.connected.delete('linear')
    await s.connectors.toolsForTurn(['linear'])
    expect(s.connectors.connection('linear')).toBe(false)
  })

  it('reports nothing connected before the profile’s key is installed', async () => {
    const s = setup({ key: () => null })
    expect(await s.connectors.connectedAmong(['linear'])).toEqual([])
  })

  // Fails closed: a connection that can't be read is not a connection.
  it('counts a vendor whose connection check throws as not connected', async () => {
    const s = setup({ hasConnection: () => Promise.reject(new Error('idb gone')) })
    expect(await s.connectors.connectedAmong(['linear'])).toEqual([])
    expect(s.connectors.connection('linear')).toBe(false)
  })

  it('forgets what it saw about a vendor when its connection changes', async () => {
    const { notifyConnectionChanged } = await import('./connectors-events.ts')
    const t = setup()
    await t.connectors.connectedAmong(['linear'])
    expect(t.connectors.connection('linear')).toBe(true)
    notifyConnectionChanged('linear')
    await new Promise((r) => setTimeout(r, 0))
    expect(t.connectors.connection('linear')).toBeUndefined()
    t.connectors.reset()
  })

  it('builds the same tools[] whatever order the chat lists its vendors in', async () => {
    const s = setup()
    s.connected.add('notion')
    s.runtime.listTools.mockImplementation(async (v: ChatVendorId) => ({
      ok: true,
      value:
        v === 'linear'
          ? LINEAR_TOOLS
          : [{ name: 'notion-search', inputSchema: { type: 'object' } }],
    }))
    const a = await s.connectors.toolsForTurn(['notion', 'linear'])
    const b = await s.connectors.toolsForTurn(['linear', 'notion'])
    expect(a.map((t) => t.definition.name)).toEqual(b.map((t) => t.definition.name))
    expect(a[0].definition.name).toMatch(/^linear__/)
  })

  it('waits a bounded moment for a cold cache, then goes without the vendor', async () => {
    const s = setup()
    let finish!: () => void
    s.runtime.listTools.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ ok: true, value: LINEAR_TOOLS })
        }),
    )
    expect(await s.connectors.toolsForTurn()).toEqual([])
    expect(journalMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'request:connector-omitted',
        payload: { vendor: 'linear', status: 'warming' },
      }),
    )
    finish()
    await vi.waitFor(() => expect(s.connectors.view().linear.status).toBe('ready'))
    expect((await s.connectors.toolsForTurn()).length).toBe(2)
    expect(s.runtime.listTools).toHaveBeenCalledTimes(1)
  })
})

// Warm-ups follow the chats: a connection change re-warms only a vendor some
// chat in this tab asked for, so a user who never turns one on pays nothing.
describe('re-warming on a connection change', () => {
  async function change(v: ChatVendorId) {
    const { notifyConnectionChanged } = await import('./connectors-events.ts')
    notifyConnectionChanged(v)
    await new Promise((r) => setTimeout(r, 0))
  }

  it('leaves a vendor no chat asked for cold', async () => {
    const load = vi.fn<ChatConnectorsDeps['runtime']>(async () => fakeRuntime())
    const s = setup({ runtime: load })
    // Listening, with nothing asked for linear.
    await s.connectors.connectedAmong([])
    await change('linear')
    expect(load).not.toHaveBeenCalled()
    s.connectors.reset()
  })

  it('re-warms a vendor a chat asked for, once', async () => {
    const runtime = fakeRuntime()
    const s = setup({ runtime: async () => runtime })
    await s.connectors.warm(['linear'])
    expect(runtime.listTools).toHaveBeenCalledTimes(1)
    await change('linear')
    await vi.waitFor(() => expect(runtime.listTools).toHaveBeenCalledTimes(2))
    s.connectors.reset()
  })

  it('re-warms a vendor a turn asked for', async () => {
    const runtime = fakeRuntime()
    const s = setup({ runtime: async () => runtime })
    await s.connectors.toolsForTurn(['linear'])
    const before = runtime.listTools.mock.calls.length
    await change('linear')
    await vi.waitFor(() => expect(runtime.listTools.mock.calls.length).toBe(before + 1))
    s.connectors.reset()
  })

  it('forgets what the last profile asked for on reset', async () => {
    const runtime = fakeRuntime()
    const s = setup({ runtime: async () => runtime })
    await s.connectors.warm(['linear'])
    s.connectors.reset()
    // Listening again, for the next profile, which asked for nothing.
    await s.connectors.connectedAmong([])
    const before = runtime.listTools.mock.calls.length
    await change('linear')
    expect(runtime.listTools.mock.calls.length).toBe(before)
    s.connectors.reset()
  })
})

describe('loading a runtime', () => {
  it('retries a runtime chunk that failed to load, instead of caching the failure', async () => {
    const runtime = fakeRuntime()
    const load = vi
      .fn<ChatConnectorsDeps['runtime']>()
      .mockRejectedValueOnce(new Error('chunk 404'))
      .mockResolvedValue(runtime)
    const s = setup({ runtime: load })
    expect(await s.connectors.toolsForTurn()).toEqual([])
    expect((await s.connectors.toolsForTurn()).map((t) => t.definition.name)).toContain(
      'linear__list_issues',
    )
    expect(load).toHaveBeenCalledTimes(2)
  })
})

describe('warm-up races', () => {
  it('a warm-up that finishes after a disconnect does not bring the tools back', async () => {
    const s = setup()
    let finish!: () => void
    s.runtime.listTools.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ ok: true, value: LINEAR_TOOLS })
        }),
    )
    const warming = s.connectors.warmAll()
    await vi.waitFor(() => expect(s.connectors.view().linear.status).toBe('warming'))
    s.connected.delete('linear')
    expect(await s.connectors.toolsForTurn()).toEqual([])
    finish()
    await warming
    expect(s.connectors.view().linear.status).toBe('idle')
    expect(s.connectors.offeredBytes()).toBe(0)
  })

  it('never offers an allowlisted tool the server marks destructive', async () => {
    const s = setup()
    s.runtime.listTools.mockResolvedValueOnce({
      ok: true,
      value: [LINEAR_TOOLS[0], { ...LINEAR_TOOLS[1], annotations: { destructiveHint: true } }],
    })
    expect((await s.connectors.toolsForTurn()).map((t) => t.definition.name)).toEqual([
      'linear__list_issues',
    ])
    expect(s.connectors.view().linear.missing).toEqual(['list_projects', 'get_issue'])
  })
})

describe('executing a connector call', () => {
  async function tool(s: ReturnType<typeof setup>) {
    const tools = await s.connectors.toolsForTurn()
    return tools[0]
  }

  it('runs an allowlisted call under the vendor’s own tool name and returns the result', async () => {
    const s = setup()
    const t = await tool(s)
    const signal = new AbortController().signal
    expect(await t.execute(call('linear__list_issues'), { ...ctx, signal })).toBe(SECRET)
    expect(s.runtime.callTool).toHaveBeenCalledWith(
      'linear',
      'list_issues',
      { query: 'q', limit: LINEAR_LIST_DEFAULT_LIMIT },
      // A call outside a sized turn gets the per-call ceiling, within the floor budget.
      { signal, timeoutMs: 30_000, maxChars: PER_CALL_MAX_CHARS },
    )
  })

  // Linear's own default page (50) is ~60–125 KB, several times the output cap.
  it('sends the tool’s default limit only when the model gives none', async () => {
    const s = setup()
    const t = await tool(s)
    await t.execute(call('linear__list_issues', '{"limit":5}'), ctx)
    expect(s.runtime.callTool.mock.calls[0][2]).toEqual({ limit: 5 })
  })

  it('refuses names off the allowlist, or not listed by the server, without calling the vendor', async () => {
    const s = setup()
    const t = await tool(s)
    for (const name of ['linear__save_issue', 'linear__list_projects', 'query_table']) {
      expect(await t.execute(call(name), ctx)).toBe(
        `${name} is not an allowed read-only connector tool, so this call was not run.`,
      )
    }
    // A vendor not on for this chat says so, and isn't called either.
    expect(await t.execute(call('notion__search'), ctx)).toContain(
      'The Notion connector is not connected or is turned off for this chat',
    )
    expect(s.runtime.callTool).not.toHaveBeenCalled()
  })

  it('a refused refresh returns the reconnect text, marks the vendor, and surfaces it once', async () => {
    const s = setup()
    const t = await tool(s)
    s.runtime.callTool.mockResolvedValue({ ok: false, failure: 'reauthorize' })
    const out = await t.execute(call('linear__list_issues'), ctx)
    expect(out).toBe(
      'The Linear connector needs reconnecting (its sign-in expired or was revoked), so this call ' +
        'was not run. Tell the user to reconnect Linear, and answer without it.',
    )
    expect(s.connectors.view().linear.status).toBe('needs-reconnect')
    expect(s.onNeedsReconnect).toHaveBeenCalledWith('linear', 'Linear')
    // A second call the same turn says the same, without reaching the vendor.
    expect(await t.execute(call('linear__get_issue', '{"id":"X"}'), ctx)).toBe(out)
    expect(s.runtime.callTool).toHaveBeenCalledTimes(1)
    expect(s.onNeedsReconnect).toHaveBeenCalledTimes(1)
    // Not offered again, and not re-listed every turn, until a reconnect.
    expect(await s.connectors.toolsForTurn()).toEqual([])
    expect(s.runtime.listTools).toHaveBeenCalledTimes(1)
  })

  it('every other failure comes back as text, and nothing throws', async () => {
    const s = setup()
    // A fresh turn (and budget) per call: this is about the texts, not the cap.
    const t = {
      execute: async (c: ClientToolCall, x: ClientToolContext) => (await tool(s)).execute(c, x),
    }
    const cases: Array<[unknown, string]> = [
      [{ ok: false, failure: 'timeout' }, 'Linear did not respond in time'],
      [{ ok: false, failure: 'network' }, 'Linear could not be reached'],
      [{ ok: false, failure: 'vendor-error' }, 'Linear returned an error for this call'],
      [
        { ok: true, value: { content: [{ type: 'text', text: 'no' }], isError: true } },
        'Linear returned an error for this call: no',
      ],
    ]
    for (const [result, text] of cases) {
      s.runtime.callTool.mockResolvedValueOnce(result)
      expect(await t.execute(call('linear__list_issues'), ctx)).toContain(text)
    }
    s.runtime.callTool.mockRejectedValueOnce(new Error('boom'))
    expect(await t.execute(call('linear__list_issues'), ctx)).toContain('failed unexpectedly')
    expect(await t.execute(call('linear__list_issues', 'not json'), ctx)).toContain(
      'were not a JSON object',
    )
    // Disconnected after the round was built.
    const offered = await tool(s)
    s.connected.delete('linear')
    expect(await offered.execute(call('linear__list_issues'), ctx)).toContain('not connected')
  })

  it(`allows ${CONNECTOR_VENDOR_MAX_CALLS} calls per connector a turn, then refuses without calling, as a limit`, async () => {
    const s = setup()
    const [list, get] = await s.connectors.toolsForTurn()
    for (let i = 0; i < CONNECTOR_VENDOR_MAX_CALLS / 2; i++) {
      expect(await list.execute(call('linear__list_issues'), ctx)).toBe(SECRET)
      expect(await get.execute(call('linear__get_issue', '{"id":"X"}'), ctx)).toBe(SECRET)
    }
    const refused = await list.execute(call('linear__list_issues'), ctx)
    expect(refused).toEqual({
      refused: 'limit',
      output:
        `The limit of ${CONNECTOR_VENDOR_MAX_CALLS} Linear lookups per turn is reached, so this ` +
        "linear__list_issues call was not run. Don't call Linear tools again this turn. Answer " +
        'the user now from the results already returned, and say in your answer what you ' +
        "couldn't check.",
    })
    expect(s.runtime.callTool).toHaveBeenCalledTimes(CONNECTOR_VENDOR_MAX_CALLS)
    // The next turn has its own budget.
    const [next] = await s.connectors.toolsForTurn()
    expect(await next.execute(call('linear__list_issues'), ctx)).toBe(SECRET)
  })

  it('journals shape only: never arguments, results or tokens', async () => {
    const s = setup()
    const t = await tool(s)
    await t.execute(call('linear__list_issues', `{"query":"${SECRET}"}`), ctx)
    const events = journalMock.mock.calls.map((c) => c[0])
    expect(JSON.stringify(events)).not.toContain(SECRET)
    expect(events.find((e) => e.type === 'request:connector-call')).toEqual({
      category: 'request',
      type: 'request:connector-call',
      conversationId: 'conv',
      payload: {
        vendor: 'linear',
        tool: 'linear__list_issues',
        outcome: 'ok',
        ms: expect.any(Number),
        bytes: SECRET.length,
      },
    })
  })

  // The executor reads the call's name, not the tool it came through, so a
  // model can name any vendor's tool. Only the vendors this turn was built for
  // run, however connected and warm another one is.
  it('never calls a vendor that is not on for the turn, and clears a disconnected cache', async () => {
    const s = setup()
    s.connected.add('notion')
    await s.connectors.warm(['notion'])
    const t = await tool(s)
    expect(await t.execute(call('notion__search'), ctx)).toContain('turned off for this chat')
    s.connected.delete('linear')
    expect(await t.execute(call('linear__list_issues'), ctx)).toContain('not connected')
    expect(s.runtime.callTool).not.toHaveBeenCalled()
    expect(s.connectors.view().linear.status).toBe('idle')
    expect(s.connectors.offeredBytes()).toBe(0)
  })

  it('empty arguments are {}, non-object JSON is refused, and a missing key is "disconnected"', async () => {
    const s = setup()
    const t = await tool(s)
    await t.execute(call('linear__list_issues', ''), ctx)
    // {} plus the tool's defaults.
    expect(s.runtime.callTool.mock.calls[0][2]).toEqual({ limit: LINEAR_LIST_DEFAULT_LIMIT })
    for (const args of ['[]', '5', 'null']) {
      expect(await t.execute(call('linear__list_issues', args), ctx)).toContain(
        'were not a JSON object',
      )
    }
    expect(s.runtime.callTool).toHaveBeenCalledTimes(1)
    // The profile locks after the round was built: no key, no call.
    let key: ConnectorsKey | null = KEY
    const locking = setup({ key: () => key })
    const [offered] = await locking.connectors.toolsForTurn()
    key = null
    expect(await offered.execute(call('linear__list_issues'), ctx)).toContain('not connected')
    expect(locking.runtime.callTool).not.toHaveBeenCalled()
  })
})

describe('the local folder through the same façade', () => {
  // The folder runtime's real listing: our schemas, read-only annotations.
  async function folderSetup(enabledFolder = true) {
    const { FOLDER_TOOLS } = await import('./folder/runtime.ts')
    const mcp = fakeRuntime()
    const folder = fakeRuntime()
    folder.listTools.mockImplementation(async () => ({ ok: true, value: [...FOLDER_TOOLS] }))
    const runtimeFor = vi.fn(async (v: ChatVendorId) => (v === 'folder' ? folder : mcp))
    const hasConnection = vi.fn(async (_k: ConnectorsKey, v: ChatVendorId) => v !== 'notion')
    const enabled = new Set<ChatVendorId>(enabledFolder ? ['linear', 'folder'] : ['linear'])
    const onNeedsReconnect = vi.fn()
    const connectors = onFor(
      enabled,
      createChatConnectors({
        runtime: runtimeFor,
        key: () => KEY,
        hasConnection,
        onNeedsReconnect,
        warmWaitMs: 20,
      }),
    )
    return { connectors, mcp, folder, runtimeFor, hasConnection, enabled, onNeedsReconnect }
  }

  it('offers folder__list, folder__search and folder__read, capped and unsaved, next to the MCP vendors', async () => {
    const s = await folderSetup()
    const tools = await s.connectors.toolsForTurn()
    expect(tools.map((t) => t.definition.name)).toEqual([
      'linear__list_issues',
      'linear__get_issue',
      'folder__list',
      'folder__search',
      'folder__read',
    ])
    const folderTools = tools.filter((t) => t.definition.name.startsWith('folder__'))
    for (const t of folderTools) {
      expect(t.saveOutput).toBe(false)
      expect(t.definition.description).not.toBe('')
    }
    // Our own descriptions, from the allowlist.
    const [list, search, read] = folderTools.map((t) => t.definition.description)
    // "Summarize my folder": list first, then several reads in one round.
    expect(list).toContain('overview')
    expect(list).toContain('several at once')
    expect(search).toContain("user's local folder")
    expect(read).toContain('`startLine` / `endLine`')
    // A linked note can be read straight from a read's link list: summarising
    // a note and its links fits the round cap without a search first.
    expect(read).toContain("listed under a read's links")
    expect(read).toContain('without searching')
  })

  // "Summarise my vault" reads several notes; a vendor's calls share its limit,
  // and every vendor shares the turn's.
  it(`gives every tool its vendor's limit, and stops the turn at ${CONNECTOR_TURN_MAX_CALLS} calls`, async () => {
    const s = await folderSetup()
    const tools = await s.connectors.toolsForTurn()
    const byName = (n: string) => tools.find((t) => t.definition.name === n)!
    for (const n of ['folder__read', 'folder__search', 'folder__list', 'linear__get_issue']) {
      expect(byName(n).maxCalls).toBe(CONNECTOR_VENDOR_MAX_CALLS)
    }
    s.folder.callTool.mockResolvedValue({
      ok: true,
      value: { content: [{ type: 'text', text: 'n' }] },
    })
    for (let i = 0; i < CONNECTOR_VENDOR_MAX_CALLS; i++) {
      expect(
        await byName('folder__read').execute(call('folder__read', `{"path":"n${i}.md"}`), ctx),
      ).toContain('n')
    }
    expect(s.folder.callTool).toHaveBeenCalledTimes(CONNECTOR_VENDOR_MAX_CALLS)
    // The folder's limit is spent, whichever of its tools asks.
    expect(
      await byName('folder__search').execute(call('folder__search', '{"query":"x"}'), ctx),
    ).toMatchObject({ refused: 'limit', output: expect.stringContaining('Local folder lookups') })
    for (let i = 0; i < CONNECTOR_TURN_MAX_CALLS - CONNECTOR_VENDOR_MAX_CALLS; i++) {
      expect(
        await byName('linear__get_issue').execute(call('linear__get_issue', '{"id":"X"}'), ctx),
      ).toBe(SECRET)
    }
    // Linear has calls left, but the turn doesn't.
    expect(
      await byName('linear__list_issues').execute(call('linear__list_issues'), ctx),
    ).toMatchObject({
      refused: 'limit',
      output: expect.stringContaining(`The limit of ${CONNECTOR_TURN_MAX_CALLS} connector lookups`),
    })
  })

  it('counts the folder definitions in the composer estimate, and drops them when switched off', async () => {
    const s = await folderSetup()
    await s.connectors.toolsForTurn()
    const view = s.connectors.view()
    expect(view.folder.status).toBe('ready')
    const both = toolsArrayBytes(view.linear.tools) + toolsArrayBytes(view.folder.tools)
    expect(s.connectors.offeredBytes()).toBe(both)
    expect(toolsArrayBytes(view.folder.tools)).toBeGreaterThan(0)
    s.enabled.delete('folder')
    const offered = await s.connectors.toolsForTurn()
    expect(offered.some((t) => t.definition.name.startsWith('folder__'))).toBe(false)
  })

  it('costs nothing while its switch is off: no runtime load, no folder lookup', async () => {
    const s = await folderSetup(false)
    await s.connectors.warmAll()
    await s.connectors.toolsForTurn()
    expect(s.runtimeFor).not.toHaveBeenCalledWith('folder')
    expect(s.hasConnection.mock.calls.some(([, v]) => v === 'folder')).toBe(false)
  })

  it('routes each vendor to its own runtime', async () => {
    const s = await folderSetup()
    const tools = await s.connectors.toolsForTurn()
    const byName = (n: string) => tools.find((t) => t.definition.name === n)!
    await byName('folder__read').execute(call('folder__read', '{"path":"Home.md"}'), ctx)
    await byName('linear__get_issue').execute(call('linear__get_issue', '{"id":"X-1"}'), ctx)
    expect(s.folder.callTool).toHaveBeenCalledWith(
      'folder',
      'read',
      { path: 'Home.md' },
      expect.anything(),
    )
    expect(s.mcp.callTool).toHaveBeenCalledWith(
      'linear',
      'get_issue',
      { id: 'X-1' },
      expect.anything(),
    )
    expect(s.folder.callTool).toHaveBeenCalledTimes(1)
    expect(s.mcp.callTool).toHaveBeenCalledTimes(1)
  })

  it('a lapsed folder permission says "the local folder needs reconnecting" and toasts once', async () => {
    const s = await folderSetup()
    const tools = await s.connectors.toolsForTurn()
    const read = tools.find((t) => t.definition.name === 'folder__read')!
    s.folder.callTool.mockResolvedValue({ ok: false, failure: 'reauthorize' })
    const out = await read.execute(call('folder__read', '{"path":"a.md"}'), ctx)
    expect(out).toContain('The local folder needs reconnecting')
    expect(out).not.toContain('sign-in')
    expect(s.connectors.view().folder.status).toBe('needs-reconnect')
    // Still refused, without calling, and no second toast.
    const again = await read.execute(call('folder__read', '{"path":"a.md"}'), ctx)
    expect(again).toContain('The local folder needs reconnecting')
    expect(s.folder.callTool).toHaveBeenCalledTimes(1)
    expect(s.onNeedsReconnect).toHaveBeenCalledTimes(1)
    expect(s.onNeedsReconnect).toHaveBeenCalledWith('folder', 'Local folder')
  })

  it('a folder that needs reconnecting at warm-up is not offered at all', async () => {
    const s = await folderSetup()
    s.folder.listTools.mockResolvedValue({ ok: false, failure: 'reauthorize' })
    const tools = await s.connectors.toolsForTurn()
    expect(tools.some((t) => t.definition.name.startsWith('folder__'))).toBe(false)
    expect(s.connectors.offeredBytes()).toBe(toolsArrayBytes(s.connectors.view().linear.tools))
  })

  it('a folder change resets the folder runtime only', async () => {
    const { notifyConnectionChanged } = await import('./connectors-events.ts')
    const s = await folderSetup()
    await s.connectors.toolsForTurn()
    notifyConnectionChanged('folder')
    await new Promise((r) => setTimeout(r, 0))
    expect(s.folder.reset).toHaveBeenCalledWith('folder')
    expect(s.mcp.reset).not.toHaveBeenCalled()
    s.connectors.reset()
  })

  it('keeps the MCP reconnect wording unchanged', async () => {
    const s = await folderSetup()
    const tools = await s.connectors.toolsForTurn()
    s.mcp.callTool.mockResolvedValue({ ok: false, failure: 'reauthorize' })
    const out = await tools[0].execute(call('linear__list_issues'), ctx)
    expect(out).toBe(
      'The Linear connector needs reconnecting (its sign-in expired or was revoked), so this ' +
        'call was not run. Tell the user to reconnect Linear, and answer without it.',
    )
  })
})

describe('Google Drive through the same façade', () => {
  async function driveSetup() {
    const { DRIVE_TOOLS } = await import('./drive/runtime.ts')
    const mcp = fakeRuntime()
    const drive = fakeRuntime()
    drive.listTools.mockImplementation(async () => ({ ok: true, value: [...DRIVE_TOOLS] }))
    const runtimeFor = vi.fn(async (v: ChatVendorId) => (v === 'drive' ? drive : mcp))
    const enabled = new Set<ChatVendorId>(['drive', 'linear'])
    const onNeedsReconnect = vi.fn()
    const connectors = onFor(
      enabled,
      createChatConnectors({
        runtime: runtimeFor,
        key: () => KEY,
        hasConnection: async (_k, v) => v === 'drive' || v === 'linear',
        onNeedsReconnect,
        warmWaitMs: 20,
      }),
    )
    return { connectors, mcp, drive, runtimeFor, onNeedsReconnect }
  }

  it('offers drive__list and drive__read in the fixed vendor order, our descriptions, unsaved', async () => {
    const s = await driveSetup()
    const tools = await s.connectors.toolsForTurn()
    expect(tools.map((t) => t.definition.name)).toEqual([
      'linear__list_issues',
      'linear__get_issue',
      'drive__list',
      'drive__read',
    ])
    const [list, read] = tools.filter((t) => t.definition.name.startsWith('drive__'))
    expect(list.definition.description).toContain('files the user picked')
    expect(read.definition.description).toContain('`startLine` / `endLine`')
    expect(list.saveOutput).toBe(false)
    expect(read.maxCalls).toBe(CONNECTOR_VENDOR_MAX_CALLS)
    expect(s.runtimeFor).toHaveBeenCalledWith('drive')
  })

  it('calls the Drive runtime with the allowlist name, never the model string', async () => {
    const s = await driveSetup()
    const tools = await s.connectors.toolsForTurn()
    const read = tools.find((t) => t.definition.name === 'drive__read')!
    await read.execute(call('drive__read', '{"id":"f1"}'), ctx)
    expect(s.drive.callTool).toHaveBeenCalledWith('drive', 'read', { id: 'f1' }, expect.anything())
    expect(s.mcp.callTool).not.toHaveBeenCalled()
  })

  it('an expired Google sign-in says "Google Drive needs reconnecting" and toasts once', async () => {
    const s = await driveSetup()
    const tools = await s.connectors.toolsForTurn()
    const read = tools.find((t) => t.definition.name === 'drive__read')!
    s.drive.callTool.mockResolvedValue({ ok: false, failure: 'reauthorize' })
    const out = await read.execute(call('drive__read', '{"id":"f1"}'), ctx)
    expect(out).toContain('Google Drive needs reconnecting')
    expect(s.connectors.view().drive.status).toBe('needs-reconnect')
    expect(s.onNeedsReconnect).toHaveBeenCalledWith('drive', 'Google Drive')
  })
})

describe('the turn budget at the façade', () => {
  async function sized(window: number | null = 1_000_000) {
    const s = setup()
    const limits = createConnectorTurnBudget({
      contextWindow: window,
      maxOutputTokens: 32_768,
      boundVersion: 1,
      defersFit: false,
    })
    const tools = await s.connectors.toolsForTurn(['linear'], undefined, limits)
    return { ...s, limits, list: tools[0], get: tools[1] }
  }

  it('hands the vendor call its allowance, and cuts the result to it', async () => {
    const s = await sized()
    s.runtime.callTool.mockResolvedValueOnce({
      ok: true,
      value: { content: [{ type: 'text', text: 'x'.repeat(PER_CALL_MAX_CHARS + 5_000) }] },
    })
    const out = (await s.list.execute(call('linear__list_issues'), ctx)) as string
    expect(s.runtime.callTool.mock.calls[0][3]).toMatchObject({ maxChars: PER_CALL_MAX_CHARS })
    expect(out.startsWith('x'.repeat(PER_CALL_MAX_CHARS))).toBe(true)
    expect(out).toContain('[Output truncated: showing the first 40,000 of 45,000 characters.')
    expect(s.limits.summary().resultChars).toBe(out.length)
  })

  it('admits at plan time what the budget allows, refusing the rest without asking or calling', async () => {
    const s = await sized()
    for (let i = 0; i < CONNECTOR_VENDOR_MAX_CALLS; i++) {
      expect(s.list.admit!(call('linear__list_issues'), ctx)).toBeNull()
    }
    expect(s.get.admit!(call('linear__get_issue', '{"id":"X"}'), ctx)).toEqual({
      refused: 'limit',
      output: expect.stringContaining(`The limit of ${CONNECTOR_VENDOR_MAX_CALLS} Linear lookups`),
    })
    expect(s.runtime.callTool).not.toHaveBeenCalled()
  })

  // Its own refusals (not on for this chat, off the allowlist) keep their wording.
  it('admits a call the executor would refuse anyway, so its own refusal is said', async () => {
    const s = await sized()
    expect(s.list.admit!(call('notion__search'), ctx)).toBeNull()
  })

  it('a rate limit is one clear failure with the wait, then the vendor is refused and withdrawn', async () => {
    const s = await sized()
    s.runtime.callTool.mockResolvedValueOnce({
      ok: false,
      failure: 'rate-limited',
      retryAfterSec: 30,
    })
    const first = await s.list.execute(call('linear__list_issues'), ctx)
    // Kept as not run (a limit), so a reload doesn't show it as done.
    expect(first).toMatchObject({ refused: 'limit' })
    const text = (first as { output: string }).output
    expect(text).toContain('Linear is limiting requests right now')
    expect(text).toContain('it asks to wait 30 seconds')
    expect(text).toContain("Don't call Linear again this turn")
    expect(s.list.available!()).toBe(false)
    expect(await s.get.execute(call('linear__get_issue', '{"id":"X"}'), ctx)).toMatchObject({
      refused: 'limit',
    })
    expect(s.runtime.callTool).toHaveBeenCalledTimes(1)
  })

  // Siblings admitted in the same phase already hold slots: the rate limit
  // one of them meets must still stop the rest.
  it('a rate limit met in a phase stops the siblings admitted with it', async () => {
    const s = await sized()
    await s.limits.beginPhase(
      { model: 'm', stream: true, input: [{ role: 'user', content: 'q' }] } as never,
      1,
      6,
    )
    s.runtime.callTool.mockResolvedValue({ ok: false, failure: 'rate-limited' })
    const calls = [1, 2, 3].map(() => call('linear__list_issues'))
    for (const c of calls) expect(s.list.admit!(c, ctx)).toBeNull()
    const results = []
    for (const c of calls) results.push(await s.list.execute(c, ctx))
    expect(s.runtime.callTool).toHaveBeenCalledTimes(1)
    for (const r of results) expect(r).toMatchObject({ refused: 'limit' })
    expect((results[1] as { output: string }).output).toContain(
      'Linear is limiting requests right now',
    )
  })

  it('counts a refusal’s text against the bound like any other', async () => {
    const s = await sized(128_000)
    await s.limits.beginPhase(
      {
        model: 'm',
        stream: true,
        input: [{ role: 'system', content: 'x'.repeat(170_000) }],
      } as never,
      1,
      6,
    )
    s.limits.admit('linear')
    s.limits.markRateLimited('linear')
    const before = s.limits.allowance()
    const refused = (await s.list.execute(call('linear__list_issues'), ctx)) as {
      output: string
    }
    const after = s.limits.allowance()
    if (!before.ok || !after.ok) throw new Error('expected room')
    const framed =
      (new TextEncoder().encode(JSON.stringify(refused.output)).length + 96) / BOUND_BYTES_PER_CHAR
    expect(Math.abs(before.chars - after.chars - framed)).toBeLessThanOrEqual(1)
  })

  it('counts every text a call returns against the node’s bound, not just results', async () => {
    const s = await sized(128_000)
    await s.limits.beginPhase(
      { model: 'm', stream: true, input: [{ role: 'user', content: 'q' }] } as never,
      1,
      6,
    )
    const before = s.limits.allowance()
    s.runtime.callTool.mockResolvedValue({ ok: false, failure: 'vendor-error' })
    await s.list.execute(call('linear__list_issues'), ctx)
    expect(s.limits.summary().resultChars).toBe(0)
    const after = s.limits.allowance()
    expect(before.ok && after.ok).toBe(true)
    if (before.ok && after.ok) expect(after.chars).toBeLessThanOrEqual(before.chars)
  })

  it('counts a failure’s text once against the bound, and a result once as reading', async () => {
    const s = await sized(128_000)
    await s.limits.beginPhase(
      {
        model: 'm',
        stream: true,
        input: [{ role: 'system', content: 'x'.repeat(170_000) }],
      } as never,
      1,
      6,
    )
    const room = () => {
      const a = s.limits.allowance()
      if (!a.ok) throw new Error('expected room')
      return a.chars
    }
    const framed = (text: string) =>
      (new TextEncoder().encode(JSON.stringify(text)).length + 96) / BOUND_BYTES_PER_CHAR
    const r0 = room()
    s.runtime.callTool.mockResolvedValueOnce({ ok: false, failure: 'vendor-error' })
    const failure = (await s.list.execute(call('linear__list_issues'), ctx)) as string
    const r1 = room()
    expect(Math.abs(r0 - r1 - framed(failure))).toBeLessThanOrEqual(1)
    const ok = (await s.list.execute(call('linear__list_issues'), ctx)) as string
    expect(Math.abs(r1 - room() - framed(ok))).toBeLessThanOrEqual(1)
    expect(s.limits.summary().resultChars).toBe(ok.length)
  })

  it('a call to a connector not on for the chat keeps its own refusal and takes no slot', async () => {
    const s = await sized()
    await s.limits.beginPhase(
      { model: 'm', stream: true, input: [{ role: 'user', content: 'q' }] } as never,
      1,
      6,
    )
    for (let i = 0; i < CONNECTOR_VENDOR_MAX_CALLS * 2; i++) {
      expect(s.list.admit!(call('notion__search'), ctx)).toBeNull()
    }
    // Had those held slots, the turn would be full.
    expect(s.list.admit!(call('linear__list_issues'), ctx)).toBeNull()
    expect(await s.list.execute(call('notion__search'), ctx)).toContain('not connected')
  })

  it('refuses a read once the reading budget is spent, as the budget', async () => {
    // A 64K window's budget is gone after a couple of full reads.
    const s = await sized(64_000)
    await s.limits.beginPhase(
      { model: 'm', stream: true, input: [{ role: 'user', content: 'q' }] } as never,
      1,
      6,
    )
    s.runtime.callTool.mockResolvedValue({
      ok: true,
      value: { content: [{ type: 'text', text: 'x'.repeat(PER_CALL_MAX_CHARS) }] },
    })
    let out: unknown
    for (let i = 0; i < 6; i++) out = await s.list.execute(call('linear__list_issues'), ctx)
    expect(out).toEqual({
      refused: 'budget',
      output: expect.stringContaining("This turn's reading budget is used up"),
    })
    expect(s.list.available!()).toBe(false)
  })
})
