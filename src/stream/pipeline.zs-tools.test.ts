import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { createMock, nodeBuiltinToolsMock, nodeModelInfoMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
  nodeBuiltinToolsMock: vi.fn(),
  nodeModelInfoMock: vi.fn(),
}))

vi.mock('./zs-client.ts', async () =>
  (await import('../test/zs-stream.ts')).zsClientModule((body, o) => createMock(body, o)),
)

vi.mock('../operators/catalog-snapshot.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../operators/catalog-snapshot.ts')>()),
  nodeBuiltinTools: nodeBuiltinToolsMock,
  nodeModelInfo: nodeModelInfoMock,
}))

import { runZsStream, type RunStreamOptions, type TokenUsage } from './pipeline.ts'
import type { ResponseItem, ZsToolCallAction } from '../state/conversation/response-item.ts'
import type { ModelInfo } from './operator-details.ts'
import { DEFAULT_MAX_OUTPUT_TOKENS } from './config.ts'
import { setMaxImagesPerRequest } from './image-tool-budget.ts'
import { setWebSearchEnabled } from './web-search-toggle.ts'
import { setDocsToolEnabled } from './docs-tool-toggle.ts'

const TERMINAL_TYPES = new Set([
  'response.completed',
  'response.incomplete',
  'response.failed',
  'error',
])

// A node ends every stream with a terminal frame, and the decoder reads one
// that stops without it as interrupted. Fixtures that write none get one.
function makeStreamMock(raw: Array<{ type: string; [k: string]: unknown }>) {
  const events = raw.some((e) => TERMINAL_TYPES.has(e.type))
    ? raw
    : [...raw, { type: 'response.completed', response: { status: 'completed' } }]
  return {
    [Symbol.asyncIterator]() {
      let i = 0
      return {
        async next() {
          if (i >= events.length) return { value: undefined, done: true }
          return { value: events[i++], done: false }
        },
      }
    },
  }
}

interface RunResult {
  opened: ResponseItem[]
  closed: string[]
  statuses: Array<{
    itemId: string
    status: 'in_progress' | 'completed'
    action?: ZsToolCallAction
  }>
  imageProgress: Array<{ itemId: string; value: number; max: number; node?: string }>
  imagePartial: Array<{ itemId: string; b64: string; mime?: string }>
  annotations: Array<{
    itemId: string
    annotation: {
      url: string
      title: string
      startIndex: number
      endIndex: number
    }
  }>
  sourceIcons: Array<Record<string, string>>
  // The body the node is sent, which carries the image-tool budget counts
  // (`tool_budgets`) the SDK sizes the reserve from.
  body: Record<string, unknown> | null
  // What onError got, unless a test overrode it; null for a clean finish.
  error: unknown
}

async function runWith(
  events: Array<{ type: string; [k: string]: unknown }>,
  zsTools: Array<{
    type: string
    name: string
    description: string
    parameters: unknown
  }>,
  extra: {
    overrides?: Partial<RunStreamOptions>
    // Capability envelope for the bound 'test-model'; supplies image-tool
    // factors. null ⇒ no factors (image tools never offered).
    modelInfo?: ModelInfo | null
    // Per-request image budget written to the localStorage-backed setting
    // before the run. Defaults to 0 (off).
    maxImages?: number
    // Client-executed docs tool. Defaults OFF here so the operator-builtin
    // tool-gating assertions below aren't polluted by the (default-on) docs
    // tool; the docs-specific describe block opts in.
    docsTool?: boolean
  } = {},
): Promise<RunResult> {
  const { overrides = {}, modelInfo = null, maxImages = 0, docsTool = false } = extra
  setDocsToolEnabled(docsTool)
  createMock.mockReset()
  nodeBuiltinToolsMock.mockReset()
  nodeModelInfoMock.mockReset()
  setMaxImagesPerRequest(maxImages)
  nodeBuiltinToolsMock.mockReturnValue(zsTools)
  nodeModelInfoMock.mockReturnValue(modelInfo)
  createMock.mockResolvedValue(makeStreamMock(events))

  const result: RunResult = {
    opened: [],
    closed: [],
    statuses: [],
    imageProgress: [],
    imagePartial: [],
    annotations: [],
    sourceIcons: [],
    body: null,
    error: null,
  }

  const controller = new AbortController()
  await new Promise<void>((resolve) => {
    runZsStream({
      messages: [{ role: 'user', content: 'find me lunch' }],
      signal: controller.signal,
      onItemOpened: ({ item }) => {
        result.opened.push(item)
      },
      onTextDelta: () => {},
      onReasoningDelta: () => {},
      onToolCallDelta: () => {},
      onItemClosed: ({ itemId }) => {
        result.closed.push(itemId)
      },
      onZsToolCallStatus: (s) => {
        result.statuses.push(s)
      },
      onImageProgress: (p) => {
        result.imageProgress.push(p)
      },
      onImagePartial: (p) => {
        result.imagePartial.push(p)
      },
      onAnnotationAdded: ({ itemId, annotation }) => {
        result.annotations.push({ itemId, annotation })
      },
      onSourceIcons: (icons) => {
        result.sourceIcons.push(icons)
      },
      onDone: () => resolve(),
      onError: (err) => {
        result.error = err
        resolve()
      },
      ...overrides,
    })
  })

  // A turn that errored never reached the code after the frame loop, so a
  // test that didn't ask for an error must not pass on one.
  if (!overrides.onError && result.error !== null) throw result.error

  if (createMock.mock.calls.length > 0) {
    result.body = createMock.mock.calls[0][0] as Record<string, unknown>
  }
  return result
}

describe('runZsStream zs_tool_call event seats', () => {
  beforeEach(() => {})
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('translates response.zs_tool_call.in_progress into onItemOpened + onZsToolCallStatus(in_progress)', async () => {
    const result = await runWith(
      [
        {
          type: 'response.zs_tool_call.in_progress',
          item_id: 'hytc_abc',
          output_index: 0,
          tool: 'zs_web_search',
          call_id: 'call_xyz',
        },
        {
          type: 'response.zs_tool_call.completed',
          item_id: 'hytc_abc',
          output_index: 0,
          tool: 'zs_web_search',
          call_id: 'call_xyz',
        },
      ],
      [],
    )

    expect(result.opened).toHaveLength(1)
    expect(result.opened[0]).toEqual({
      type: 'zs_tool_call',
      id: 'hytc_abc',
      callId: 'call_xyz',
      tool: 'zs_web_search',
      status: 'in_progress',
    })
    expect(result.statuses).toEqual([
      { itemId: 'hytc_abc', status: 'in_progress' },
      { itemId: 'hytc_abc', status: 'completed' },
    ])
    expect(result.closed).toEqual(['hytc_abc'])
  })

  // SPEC §5.3.1 `action` (proto 9.4+).
  it('seats action.query from in_progress onto the opened item and the status', async () => {
    const result = await runWith(
      [
        {
          type: 'response.zs_tool_call.in_progress',
          item_id: 'hytc_q',
          output_index: 0,
          tool: 'zs_web_search',
          call_id: 'call_q',
          action: { type: 'search', query: 'algorand tps' },
        },
      ],
      [],
    )

    expect(result.opened[0]).toMatchObject({
      type: 'zs_tool_call',
      id: 'hytc_q',
      action: { type: 'search', query: 'algorand tps' },
    })
    expect(result.statuses[0]).toEqual({
      itemId: 'hytc_q',
      status: 'in_progress',
      action: { type: 'search', query: 'algorand tps' },
    })
  })

  it('seats action.sources from the completed frame', async () => {
    const result = await runWith(
      [
        {
          type: 'response.zs_tool_call.in_progress',
          item_id: 'hytc_s',
          output_index: 0,
          tool: 'zs_web_search',
          call_id: 'call_s',
          action: { type: 'search', query: 'algorand tps' },
        },
        {
          type: 'response.zs_tool_call.completed',
          item_id: 'hytc_s',
          output_index: 0,
          tool: 'zs_web_search',
          call_id: 'call_s',
          action: {
            type: 'search',
            query: 'algorand tps',
            sources: [{ type: 'url', url: 'https://a.example' }],
          },
        },
      ],
      [],
    )

    const completed = result.statuses.find((s) => s.status === 'completed')
    expect(completed?.action?.sources).toEqual([{ url: 'https://a.example' }])
    // The in_progress frame carried no sources and must not gain any.
    const inProgress = result.statuses.find((s) => s.status === 'in_progress')
    expect(inProgress?.action?.sources).toBeUndefined()
  })

  // Back-compat pin: a pre-9.4 node sends no action at all, and neither do
  // rounds with nothing to show. The item must stay identical to today's.
  it('tolerates a zs_tool_call frame with no action', async () => {
    const result = await runWith(
      [
        {
          type: 'response.zs_tool_call.in_progress',
          item_id: 'hytc_none',
          output_index: 0,
          tool: 'zs_web_search',
          call_id: 'call_none',
        },
      ],
      [],
    )

    expect(result.opened[0]).toEqual({
      type: 'zs_tool_call',
      id: 'hytc_none',
      callId: 'call_none',
      tool: 'zs_web_search',
      status: 'in_progress',
    })
    expect((result.opened[0] as { action?: unknown }).action).toBeUndefined()
    expect(result.statuses[0]?.action).toBeUndefined()
  })

  // `action` is untrusted wire input — the query is model-generated and the
  // sources come from a third-party search backend. Anything the parser
  // can't fully vouch for degrades to "no action", not a half-parsed object.
  it.each([
    ['not an object', 'nope'],
    ['null', null],
    ['unknown action type', { type: 'teleport', query: 'x' }],
    ['missing type', { query: 'x' }],
    ['wrong-typed query', { type: 'search', query: 42 }],
    ['empty query', { type: 'search', query: '' }],
    ['bare type with nothing to show', { type: 'search' }],
    ['sources not an array', { type: 'search', sources: 'https://a.example' }],
    ['sources entries malformed', { type: 'search', sources: [{ href: 'https://a.example' }, 7] }],
  ])('ignores a malformed action (%s)', async (_name, action) => {
    const result = await runWith(
      [
        {
          type: 'response.zs_tool_call.in_progress',
          item_id: 'hytc_bad',
          output_index: 0,
          tool: 'zs_web_search',
          call_id: 'call_bad',
          action,
        },
      ],
      [],
    )

    expect(result.statuses[0]?.action).toBeUndefined()
    expect((result.opened[0] as { action?: unknown }).action).toBeUndefined()
  })

  it('keeps the valid entries of a partially malformed sources array', async () => {
    const result = await runWith(
      [
        {
          type: 'response.zs_tool_call.completed',
          item_id: 'hytc_mix',
          output_index: 0,
          tool: 'zs_web_search',
          call_id: 'call_mix',
          action: {
            type: 'search',
            query: 'x',
            sources: [{ url: 'https://good.example' }, { url: '' }, null, { nope: 1 }],
          },
        },
      ],
      [],
    )

    expect(result.statuses[0]?.action?.sources).toEqual([{ url: 'https://good.example' }])
  })

  // SPEC §5.3.1 puts these bounds on the node but tells consumers not to rely
  // on them — the frame arrives from an operator the payer doesn't control.
  // Unbounded, one frame seats thousands of chips and persists into IndexedDB
  // for the life of the conversation.
  it('caps and de-duplicates sources rather than trusting the node bound', async () => {
    const result = await runWith(
      [
        {
          type: 'response.zs_tool_call.completed',
          item_id: 'hytc_flood',
          output_index: 0,
          tool: 'zs_web_search',
          call_id: 'call_flood',
          action: {
            type: 'search',
            query: 'x',
            sources: [
              // A repeat ahead of the flood: it must not consume a slot, and
              // it must not survive to collide as a React key.
              { url: 'https://a.example' },
              { url: 'https://a.example' },
              ...Array.from({ length: 500 }, (_, i) => ({ url: `https://n${i}.example` })),
            ],
          },
        },
      ],
      [],
    )

    const sources = result.statuses[0]?.action?.sources ?? []
    expect(sources).toHaveLength(20)
    expect(new Set(sources.map((s) => s.url)).size).toBe(20)
    expect(sources[0]).toEqual({ url: 'https://a.example' })
  })

  it('clips an over-long query and drops an over-long url', async () => {
    const result = await runWith(
      [
        {
          type: 'response.zs_tool_call.in_progress',
          item_id: 'hytc_big',
          output_index: 0,
          tool: 'zs_web_search',
          call_id: 'call_big',
          action: { type: 'search', query: 'q'.repeat(5000) },
        },
        {
          type: 'response.zs_tool_call.completed',
          item_id: 'hytc_big',
          output_index: 0,
          tool: 'zs_web_read',
          call_id: 'call_big',
          // A clipped URL points at a different resource than was fetched, so
          // it drops entirely rather than truncating — the node's rule too.
          action: { type: 'open_page', url: `https://example.com/${'p'.repeat(5000)}` },
        },
      ],
      [],
    )

    expect(result.statuses[0]?.action?.query).toHaveLength(512)
    expect(result.statuses[1]?.action).toBeUndefined()
  })

  it('seats an open_page action for a completed zs_web_read', async () => {
    const result = await runWith(
      [
        {
          type: 'response.zs_tool_call.completed',
          item_id: 'hytc_read',
          output_index: 0,
          tool: 'zs_web_read',
          call_id: 'call_read',
          action: { type: 'open_page', url: 'https://example.com/doc' },
        },
      ],
      [],
    )

    expect(result.statuses[0]?.action).toEqual({
      type: 'open_page',
      url: 'https://example.com/doc',
    })
  })

  it('translates response.zs_image.progress into onImageProgress between the status pair', async () => {
    const result = await runWith(
      [
        {
          type: 'response.zs_tool_call.in_progress',
          item_id: 'hytc_img',
          output_index: 0,
          tool: 'zs_image_generation',
          call_id: 'call_img',
        },
        {
          type: 'response.zs_image.progress',
          item_id: 'hytc_img',
          value: 5,
          max: 20,
          node: 'KSampler',
        },
        {
          type: 'response.zs_image.progress',
          item_id: 'hytc_img',
          value: 20,
          max: 20,
          node: 'KSampler',
        },
        {
          type: 'response.zs_tool_call.completed',
          item_id: 'hytc_img',
          output_index: 0,
          tool: 'zs_image_generation',
          call_id: 'call_img',
        },
      ],
      [],
    )

    expect(result.imageProgress).toEqual([
      { itemId: 'hytc_img', value: 5, max: 20, node: 'KSampler' },
      { itemId: 'hytc_img', value: 20, max: 20, node: 'KSampler' },
    ])
    // A progress frame is NOT a tool-status transition and must not open a
    // new item or flip status.
    expect(result.statuses).toEqual([
      { itemId: 'hytc_img', status: 'in_progress' },
      { itemId: 'hytc_img', status: 'completed' },
    ])
    expect(result.opened).toHaveLength(1)
  })

  it('ignores a malformed response.zs_image.progress frame (missing numerics)', async () => {
    const result = await runWith(
      [
        { type: 'response.zs_image.progress', item_id: 'hytc_img' },
        { type: 'response.zs_image.progress', value: 5, max: 20 },
      ],
      [],
    )
    expect(result.imageProgress).toEqual([])
  })

  it('translates response.zs_image.partial into onImagePartial', async () => {
    const result = await runWith(
      [
        {
          type: 'response.zs_tool_call.in_progress',
          item_id: 'hytc_img',
          output_index: 0,
          tool: 'zs_image_generation',
          call_id: 'call_img',
        },
        {
          type: 'response.zs_image.partial',
          item_id: 'hytc_img',
          partial_image_b64: 'QUJD',
          mime: 'image/jpeg',
        },
        { type: 'response.zs_image.partial', item_id: 'hytc_img', partial_image_b64: 'REVG' },
        {
          type: 'response.zs_tool_call.completed',
          item_id: 'hytc_img',
          output_index: 0,
          tool: 'zs_image_generation',
          call_id: 'call_img',
        },
      ],
      [],
    )
    expect(result.imagePartial).toEqual([
      { itemId: 'hytc_img', b64: 'QUJD', mime: 'image/jpeg' },
      { itemId: 'hytc_img', b64: 'REVG', mime: undefined },
    ])
  })

  it('ignores a malformed response.zs_image.partial frame (missing b64)', async () => {
    const result = await runWith(
      [{ type: 'response.zs_image.partial', item_id: 'hytc_img', mime: 'image/png' }],
      [],
    )
    expect(result.imagePartial).toEqual([])
  })

  // The OpenAI SDK's `responses.stream(...)` helper wraps each event
  // through a snapshot accumulator that throws if any event arrives
  // before `response.created`. Operators legitimately emit
  // `response.zs_tool_call.in_progress` before `response.created` for
  // tool-first turns (observed live on gemma-4-e4b localnet). The
  // pipeline uses `responses.create({stream: true})` to bypass that
  // accumulator — same approach the Go TUI takes via raw ssestream.
  it('tolerates response.zs_tool_call.in_progress arriving before response.created', async () => {
    const result = await runWith(
      [
        {
          type: 'response.zs_tool_call.in_progress',
          item_id: 'hytc_abc',
          output_index: 0,
          tool: 'zs_web_search',
          call_id: 'call_xyz',
        },
        {
          type: 'response.created',
          response: { id: 'resp_1', model: 'gemma-4-e4b' },
        },
        {
          type: 'response.zs_tool_call.completed',
          item_id: 'hytc_abc',
          output_index: 0,
          tool: 'zs_web_search',
          call_id: 'call_xyz',
        },
      ],
      [],
    )

    expect(result.opened).toHaveLength(1)
    expect(result.statuses).toEqual([
      { itemId: 'hytc_abc', status: 'in_progress' },
      { itemId: 'hytc_abc', status: 'completed' },
    ])
    expect(result.closed).toEqual(['hytc_abc'])
  })
})

describe('runZsStream tools[] splice', () => {
  beforeEach(() => {})
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  // SPEC §3d (bare-shape wire rule): the cached descriptor holds the
  // full human-readable metadata (name/description/parameters) for UI
  // surfaces, but the wire payload narrows to `{type}` only. The node's
  // rewrite step is authoritative for the rest.
  it('narrows tools[] to bare {type} on the wire even when the cache holds full descriptors', async () => {
    const entry = {
      type: 'zs_web_search',
      name: 'zs_web_search',
      description: 'Search the web',
      parameters: { type: 'object', properties: {} },
    }
    const result = await runWith([], [entry])
    expect(result.body).not.toBeNull()
    expect(result.body!.tools).toEqual([{ type: 'zs_web_search' }])
  })

  it('narrows multiple advertised entries to bare {type} entries on the wire', async () => {
    const entries = [
      {
        type: 'zs_web_search',
        name: 'zs_web_search',
        description: 'Search the web',
        parameters: { type: 'object' },
      },
      {
        type: 'zs_image_gen',
        name: 'zs_image_gen',
        description: 'Generate an image',
        parameters: { type: 'object' },
      },
    ]
    const result = await runWith([], entries)
    expect(result.body).not.toBeNull()
    expect(result.body!.tools).toEqual([{ type: 'zs_web_search' }, { type: 'zs_image_gen' }])
  })

  it('omits tools[] entirely when the catalog is empty', async () => {
    const result = await runWith([], [])
    expect(result.body).not.toBeNull()
    expect(result.body).not.toHaveProperty('tools')
  })

  // tool_use is tri-state (true / false / unknown). A model the operator
  // marked tool_use:false can't fire any built-in tool (they're all
  // upstream function-call tools), so the client suppresses the whole
  // tools[] — even tools the node advertises.
  const webTool = {
    type: 'zs_web_search',
    name: 'zs_web_search',
    description: 'Search the web',
    parameters: { type: 'object' },
  }

  it('omits tools[] when the chosen model declares tool_use:false, even with an advertised catalog', async () => {
    const result = await runWith([], [webTool], {
      modelInfo: { inputModalities: ['text'], outputModalities: ['text'], toolUse: false },
    })
    expect(result.body).not.toBeNull()
    expect(result.body).not.toHaveProperty('tools')
  })

  it('still offers tools when the model declares tool_use:true', async () => {
    const result = await runWith([], [webTool], {
      modelInfo: { inputModalities: ['text'], outputModalities: ['text'], toolUse: true },
    })
    expect(result.body!.tools).toEqual([{ type: 'zs_web_search' }])
  })

  it('still offers tools when tool_use is unknown (undefined ≠ false)', async () => {
    const result = await runWith([], [webTool], {
      modelInfo: { inputModalities: ['text'], outputModalities: ['text'] },
    })
    expect(result.body!.tools).toEqual([{ type: 'zs_web_search' }])
  })
})

// The Web search toggle (Settings) gates the three outbound-web built-in tools
// (zs_web_search / zs_web_read / zs_image_search) together. Default ON preserves
// the pre-toggle behavior; Off drops just those from tools[] while leaving other
// advertised tools (and the image tools) untouched.
describe('runZsStream web-search toggle', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    // Restore the default (on) so other blocks that assume web tools ride pass.
    setWebSearchEnabled(true)
  })

  const webSearch = {
    type: 'zs_web_search',
    name: 'zs_web_search',
    description: 'Search the web',
    parameters: { type: 'object' },
  }
  const webRead = {
    type: 'zs_web_read',
    name: 'zs_web_read',
    description: 'Read a URL',
    parameters: { type: 'object' },
  }
  const imageSearch = {
    type: 'zs_image_search',
    name: 'zs_image_search',
    description: 'Search for images',
    parameters: { type: 'object' },
  }
  const otherTool = {
    type: 'zs_some_other_tool',
    name: 'zs_some_other_tool',
    description: 'A non-web operator tool',
    parameters: { type: 'object' },
  }

  it('splices all three web tools when the toggle is on (default)', async () => {
    setWebSearchEnabled(true)
    const result = await runWith([], [webSearch, webRead, imageSearch, otherTool])
    expect(result.body!.tools).toEqual([
      { type: 'zs_web_search' },
      { type: 'zs_web_read' },
      { type: 'zs_image_search' },
      { type: 'zs_some_other_tool' },
    ])
  })

  it('drops all three web tools when the toggle is off, keeping non-web tools', async () => {
    setWebSearchEnabled(false)
    const result = await runWith([], [webSearch, webRead, imageSearch, otherTool])
    expect(result.body!.tools).toEqual([{ type: 'zs_some_other_tool' }])
  })

  it('omits tools[] entirely when web tools were the only ones and the toggle is off', async () => {
    setWebSearchEnabled(false)
    const result = await runWith([], [webSearch, webRead, imageSearch])
    expect(result.body).not.toHaveProperty('tools')
  })

  it('does not touch the image tools when web search is off', async () => {
    setWebSearchEnabled(false)
    const modelInfo: ModelInfo = {
      inputModalities: ['text'],
      outputModalities: ['text'],
      imageToolRateMicroUsdc: 100,
    }
    const genTool = {
      type: 'zs_image_generation',
      name: 'zs_image_generation',
      description: 'Generate an image',
      parameters: { type: 'object' },
    }
    const result = await runWith([], [webSearch, genTool], { maxImages: 2, modelInfo })
    expect(result.body!.tools).toEqual([{ type: 'zs_image_generation' }])
  })
})

describe('runZsStream response.output_text.annotation.added seat', () => {
  beforeEach(() => {})
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  // The SDK's typed event union does
  // not include URL citations, so the pipeline matches the type string
  // before the typed switch. Synthesize the event and assert the
  // listener seat receives the translated Annotation.
  it('translates response.output_text.annotation.added into onAnnotationAdded with the wire payload', async () => {
    const result = await runWith(
      [
        {
          type: 'response.output_text.annotation.added',
          item_id: 'msg_1',
          output_index: 0,
          content_index: 0,
          annotation_index: 0,
          annotation: {
            type: 'url_citation',
            url: 'https://example.com/article',
            title: 'Example Article',
            start_index: 0,
            end_index: 0,
          },
        },
      ],
      [],
    )

    expect(result.annotations).toEqual([
      {
        itemId: 'msg_1',
        annotation: {
          url: 'https://example.com/article',
          title: 'Example Article',
          startIndex: 0,
          endIndex: 0,
        },
      },
    ])
  })

  it('skips the annotation event when item_id is missing or url is not a string', async () => {
    const result = await runWith(
      [
        {
          type: 'response.output_text.annotation.added',
          annotation: {
            type: 'url_citation',
            url: 'https://example.com/no-item-id',
            title: 'orphan',
            start_index: 0,
            end_index: 0,
          },
        },
        {
          type: 'response.output_text.annotation.added',
          item_id: 'msg_1',
          annotation: {
            type: 'url_citation',
            title: 'no-url',
            start_index: 0,
            end_index: 0,
          },
        },
      ],
      [],
    )

    expect(result.annotations).toEqual([])
  })
})

describe('runZsStream image-tool budgets', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    setMaxImagesPerRequest(0)
  })

  const genTool = {
    type: 'zs_image_generation',
    name: 'zs_image_generation',
    description: 'Generate an image',
    parameters: { type: 'object' },
  }
  const editTool = {
    type: 'zs_image_edit',
    name: 'zs_image_edit',
    description: 'Edit an image',
    parameters: { type: 'object' },
  }
  const webTool = {
    type: 'zs_web_search',
    name: 'zs_web_search',
    description: 'Search the web',
    parameters: { type: 'object' },
  }
  // The bound test model declares both tool factors.
  const modelInfo: ModelInfo = {
    inputModalities: ['text'],
    outputModalities: ['text'],
    imageToolRateMicroUsdc: 100,
    imageEditToolRateMicroUsdc: 250,
  }

  it('offers both image tools and carries the budgets in the body when budgeted + priced', async () => {
    const result = await runWith([], [webTool, genTool, editTool], { maxImages: 2, modelInfo })
    // Image tools join the splice (alongside the always-on web search).
    expect(result.body!.tools).toEqual([
      { type: 'zs_web_search' },
      { type: 'zs_image_generation' },
      { type: 'zs_image_edit' },
    ])
    // Raw budgets ride the body, where the SDK sizes the reserve from them;
    // nothing is folded into max_output_tokens (the node adds max_n × cap to
    // MaxPrice additively from the counts).
    expect(result.body!.tool_budgets).toEqual({
      zs_image_generation: { max_n: 2 },
      zs_image_edit: { max_n: 2 },
    })
    // The request itself is pinned to the bound node (setup-env's 1:0) with no
    // SDK-side failover: the dispatch loop owns failover.
    const request = (createMock.mock.calls[0][1] as { request: { body: string } }).request
    expect(JSON.parse(request.body).provider).toEqual({ only: ['1:0'], allow_fallbacks: false })
    // The chat-body output ceiling stays at the base — image tool budgets are
    // never folded into it.
    expect(result.body!.max_output_tokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS)
  })

  it('drops image tools and reserves no headroom when the budget is Off (0)', async () => {
    const result = await runWith([], [webTool, genTool, editTool], { maxImages: 0, modelInfo })
    expect(result.body!.tools).toEqual([{ type: 'zs_web_search' }])
    // No budgeted tool, so no budgets at all.
    expect(result.body).not.toHaveProperty('tool_budgets')
  })

  it('drops an image tool the model does not price even when advertised + budgeted', async () => {
    // Model publishes only the generation factor — the edit tool can't be
    // sized, so it's not offered and contributes no budget.
    const genOnly: ModelInfo = {
      inputModalities: ['text'],
      outputModalities: ['text'],
      imageToolRateMicroUsdc: 100,
    }
    const result = await runWith([], [genTool, editTool], { maxImages: 3, modelInfo: genOnly })
    expect(result.body!.tools).toEqual([{ type: 'zs_image_generation' }])
    // The unpriced edit tool's zero budget is omitted, not sent as 0.
    expect(result.body!.tool_budgets).toEqual({ zs_image_generation: { max_n: 3 } })
  })

  it('drops image tools when the operator does not advertise them, even if budgeted', async () => {
    const result = await runWith([], [webTool], { maxImages: 4, modelInfo })
    expect(result.body!.tools).toEqual([{ type: 'zs_web_search' }])
    expect(result.body).not.toHaveProperty('tool_budgets')
  })

  it('renders generated images from a zs_image_generation_call output_item.done marker', async () => {
    const result = await runWith(
      [
        {
          type: 'response.output_item.done',
          item: {
            type: 'zs_image_generation_call',
            id: 'img_call_1',
            status: 'completed',
            result: 'AAA',
            results: ['AAA', 'BBB'],
            output_format: 'image/png',
          },
        },
      ],
      [genTool],
      { maxImages: 2, modelInfo },
    )
    const images = result.opened
      .filter((it) => it.type === 'image')
      .map((it) =>
        it.type === 'image' ? { mime: it.mime, dataUrl: it.dataUrl, source: it.source } : null,
      )
    expect(images).toEqual([
      { mime: 'image/png', dataUrl: 'data:image/png;base64,AAA', source: 'generated' },
      { mime: 'image/png', dataUrl: 'data:image/png;base64,BBB', source: 'generated' },
    ])
    // The marker never opened a streaming seat, so it must NOT be closed
    // like a normal output item.
    expect(result.closed).not.toContain('img_call_1')
  })

  it('emits a single sdk usage on an image-tool turn, raw counts passing through untouched', async () => {
    // Guards the usage path for image-tool turns: a produced-image marker in
    // the stream must not perturb the single onUsage emission, and the raw
    // upstream counts forward verbatim (the retired token_factor /
    // syntheticImageTokens model used to mutate completionTokens here).
    const usages: Array<{ usage: TokenUsage; source: string | undefined }> = []
    const result = await runWith(
      [
        {
          type: 'response.output_item.done',
          item: {
            type: 'zs_image_generation_call',
            id: 'img_call_1',
            status: 'completed',
            results: ['AAA', 'BBB'],
            output_format: 'image/png',
          },
        },
        {
          type: 'response.completed',
          response: { usage: { input_tokens: 12, output_tokens: 999, total_tokens: 1011 } },
        },
      ],
      [genTool],
      {
        maxImages: 2,
        modelInfo,
        overrides: {
          onUsage: (usage, source) => {
            usages.push({ usage, source })
          },
        },
      },
    )
    // Sanity: the marker really ran (two generated images opened), so this is a
    // genuine image-tool turn, not a bare text turn.
    expect(result.opened.filter((it) => it.type === 'image')).toHaveLength(2)
    // Exactly one emission, from the SDK response.completed, carrying only the
    // raw upstream counts (toEqual is exact, so it also asserts no leftover
    // synthetic field).
    expect(usages).toHaveLength(1)
    expect(usages[0].source).toBe('sdk')
    expect(usages[0].usage).toEqual({ promptTokens: 12, completionTokens: 999, totalTokens: 1011 })
  })

  it('falls back to `result` and defaults the mime when output_format is absent/unknown', async () => {
    const result = await runWith(
      [
        {
          type: 'response.output_item.done',
          item: {
            type: 'zs_image_edit_call',
            id: 'img_call_2',
            status: 'completed',
            result: 'ZZZ',
            output_format: 'image/tiff', // not in the slice's accepted set
          },
        },
      ],
      [editTool],
      { maxImages: 1, modelInfo },
    )
    const images = result.opened
      .filter((it) => it.type === 'image')
      .map((it) => (it.type === 'image' ? { mime: it.mime, dataUrl: it.dataUrl } : null))
    expect(images).toEqual([{ mime: 'image/png', dataUrl: 'data:image/png;base64,ZZZ' }])
  })
})

// A minimal valid PNG payload — the shape check is on the base64 alphabet and
// the declared mime, so the bytes only need to encode cleanly.
const ICON_B64 = btoa('\x89PNG\r\n\x1a\n\x00\x01\x02\x03')

function completedWithIcons(icons: unknown) {
  return {
    type: 'response.zs_tool_call.completed',
    item_id: 'hytc_abc',
    output_index: 0,
    tool: 'zs_web_search',
    call_id: 'call_xyz',
    action: {
      type: 'search',
      query: 'algorand tps',
      sources: [{ type: 'url', url: 'https://algorand.co/a' }],
      icons,
    },
  }
}

describe('runZsStream action.icons', () => {
  it('routes icons to onSourceIcons as data URLs and keeps them OFF the action', async () => {
    const result = await runWith(
      [completedWithIcons({ 'algorand.co': { mime: 'image/png', data_b64: ICON_B64 } })],
      [],
    )

    expect(result.sourceIcons).toEqual([{ 'algorand.co': `data:image/png;base64,${ICON_B64}` }])

    // The action the reducer sees must be shaped exactly as before icons
    // existed: items are persisted verbatim, so an icon riding the action
    // would write every researched host into IndexedDB.
    //
    // This half is a REGRESSION PIN, not a test of new code —
    // parseZsToolCallAction is an allowlist that builds a fresh object, so it
    // has never copied unknown fields and this passed before icons existed.
    // It is here so that a future "just spread the wire action" simplification
    // fails loudly instead of quietly persisting browsing history.
    const action = result.statuses.at(-1)?.action
    expect(action).toEqual({
      type: 'search',
      query: 'algorand tps',
      sources: [{ url: 'https://algorand.co/a' }],
    })
    expect(action).not.toHaveProperty('icons')
  })

  it('drops an image/svg+xml icon while keeping the rest of the batch', async () => {
    const result = await runWith(
      [
        completedWithIcons({
          'evil.example': { mime: 'image/svg+xml', data_b64: btoa('<svg onload=alert(1)>') },
          'algorand.co': { mime: 'image/png', data_b64: ICON_B64 },
        }),
      ],
      [],
    )

    const seated = result.sourceIcons.at(-1) ?? {}
    expect(seated['evil.example']).toBeUndefined()
    // The discriminator: without it, "drops everything" would also pass.
    expect(seated['algorand.co']).toBe(`data:image/png;base64,${ICON_B64}`)
  })

  it('drops a payload outside the base64 alphabet', async () => {
    // A data URI is built by concatenation, so anything but base64 in the
    // payload must never reach the string.
    const result = await runWith(
      [
        completedWithIcons({
          'a.example': { mime: 'image/png', data_b64: 'not base64!! <script>' },
          'b.example': { mime: 'image/png', data_b64: ICON_B64 },
        }),
      ],
      [],
    )
    const seated = result.sourceIcons.at(-1) ?? {}
    expect(seated['a.example']).toBeUndefined()
    expect(seated['b.example']).toBeDefined()
  })

  it('drops an over-cap payload', async () => {
    const huge = 'A'.repeat(Math.ceil((16 * 1024) / 3) * 4 + 4)
    const result = await runWith(
      [
        completedWithIcons({
          'big.example': { mime: 'image/png', data_b64: huge },
          'ok.example': { mime: 'image/png', data_b64: ICON_B64 },
        }),
      ],
      [],
    )
    const seated = result.sourceIcons.at(-1) ?? {}
    expect(seated['big.example']).toBeUndefined()
    expect(seated['ok.example']).toBeDefined()
  })

  it('tolerates a malformed icons field without losing the action', async () => {
    for (const bad of [null, 'nope', 42, [], { 'a.example': 'not-an-object' }]) {
      const result = await runWith([completedWithIcons(bad)], [])
      expect(result.sourceIcons).toEqual([])
      // The rest of the frame still seats — a bad icon must not cost the query.
      expect(result.statuses.at(-1)?.action?.query).toBe('algorand tps')
    }
  })

  it('emits nothing when a frame carries no icons at all (pre-9.4 nodes)', async () => {
    const result = await runWith(
      [
        {
          type: 'response.zs_tool_call.completed',
          item_id: 'hytc_abc',
          output_index: 0,
          tool: 'zs_web_search',
          call_id: 'call_xyz',
          action: { type: 'search', query: 'algorand tps' },
        },
      ],
      [],
    )
    expect(result.sourceIcons).toEqual([])
    expect(result.statuses.at(-1)?.action?.query).toBe('algorand tps')
  })
})
