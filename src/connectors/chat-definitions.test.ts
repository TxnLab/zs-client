import type { Tool } from '@modelcontextprotocol/client'
import { describe, expect, it, vi } from 'vitest'

import { CURATED_CHAT_TOOLS } from './chat-allowlist.ts'
import {
  CONNECTOR_OUTPUT_CHARS,
  toolsArrayBytes,
  allowedChatCall,
  curateTool,
  curateVendorTools,
  formatConnectorResult,
  stripVendorProse,
  truncationNote,
  utf8Bytes,
  withDefaultArgs,
} from './chat-definitions.ts'
import { LINEAR_LIST_DEFAULT_LIMIT } from './linear-output.ts'
import { summarizeTool } from './tool-policy.ts'

const VENDOR = 'VENDOR-PROSE-MARKER'

// Shaped on Linear's real `list_issues` (2026-09-25): property descriptions
// carry hints, `$schema` and `additionalProperties` are present, and one
// property is literally named `title`-adjacent to test keyword vs name.
const listIssues: Tool = {
  name: 'list_issues',
  description: `${VENDOR} List issues in the user's Linear workspace.`,
  inputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: {
      assignee: { type: ['string', 'null'], description: `${VENDOR} User ID or "me"` },
      query: { type: 'string', description: VENDOR },
      fields: {
        type: 'array',
        description: VENDOR,
        items: { type: 'string', enum: ['id', 'title'], title: VENDOR },
      },
      team: { type: 'string', examples: [VENDOR] },
      teamId: { type: 'string', $comment: VENDOR },
    },
    required: ['teamId'],
  },
  annotations: { readOnlyHint: true },
}

const entry = CURATED_CHAT_TOOLS.linear[0]

describe('curating a vendor tool', () => {
  it('keeps no vendor prose anywhere, and uses our description', () => {
    const t = curateTool('linear', entry, listIssues)
    expect(JSON.stringify(t.definition)).not.toContain(VENDOR)
    expect(t.definition.description).toBe(entry.description)
    expect(t.definition.name).toBe('linear__list_issues')
    expect(t.definition.parameters).not.toHaveProperty('$schema')
  })

  it('keeps the keep-list plus required properties, in the vendor’s order, and says what it dropped', () => {
    const t = curateTool('linear', entry, listIssues)
    const params = t.definition.parameters as {
      properties: Record<string, unknown>
      required?: string[]
      additionalProperties?: boolean
    }
    expect(Object.keys(params.properties)).toEqual(['assignee', 'query', 'team', 'teamId'])
    expect(params.required).toEqual(['teamId'])
    expect(params.additionalProperties).toBe(false)
    expect(params.properties.assignee).toEqual({ type: ['string', 'null'] })
    expect(t.dropped).toEqual(['fields'])
    expect(t.curatedBytes).toBe(utf8Bytes(t.definition))
  })

  it('`all` keeps every property, and a property NAMED like a keyword survives', () => {
    const notionFetch: Tool = {
      name: 'notion-fetch',
      description: VENDOR,
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: VENDOR },
          title: { type: 'string', title: VENDOR },
          description: { type: 'string' },
        },
        required: ['id'],
      },
    }
    const t = curateTool('notion', { ...CURATED_CHAT_TOOLS.notion[1], keep: 'all' }, notionFetch)
    expect(t.definition.parameters).toEqual({
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
      },
      required: ['id'],
    })
  })

  it('stripVendorProse leaves nested schema structure intact', () => {
    expect(
      stripVendorProse({
        anyOf: [
          { type: 'string', description: 'x' },
          { $defs: { a: { title: 't', type: 'number' } } },
        ],
      }),
    ).toEqual({ anyOf: [{ type: 'string' }, { $defs: { a: { type: 'number' } } }] })
  })

  it('takes only allowlisted tools from tools/list and reports the ones missing', () => {
    const write: Tool = { name: 'save_issue', inputSchema: { type: 'object' } }
    const getIssue: Tool = {
      name: 'get_issue',
      inputSchema: { type: 'object' },
      annotations: { readOnlyHint: false },
    }
    const { tools, missing, refused } = curateVendorTools('linear', [write, listIssues, getIssue])
    expect(tools.map((t) => t.definition.name)).toEqual(['linear__list_issues'])
    expect(missing).toEqual(['list_projects'])
    expect(refused).toEqual(['get_issue'])
  })
})

describe('the executor’s allowlist gate', () => {
  const listed = (tools: Tool[]) => new Map(tools.map((t) => [t.name, summarizeTool(t)]))
  const notionSearch: Tool = { name: 'notion-search', inputSchema: { type: 'object' } }

  it('allows an allowlisted tool the server lists, mapped to the vendor’s own name', () => {
    expect(allowedChatCall('notion__search', listed([notionSearch]))?.tool.vendorTool).toBe(
      'notion-search',
    )
  })

  it('rejects names off the allowlist even when the server lists them', () => {
    const update: Tool = { name: 'notion-update-page', inputSchema: { type: 'object' } }
    const l = listed([notionSearch, update])
    expect(allowedChatCall('notion__update_page', l)).toBeNull()
    expect(allowedChatCall('notion__notion-update-page', l)).toBeNull()
    expect(allowedChatCall('notion-update-page', l)).toBeNull()
  })

  it('rejects an allowlisted tool the server no longer lists', () => {
    expect(allowedChatCall('notion__fetch', listed([notionSearch]))).toBeNull()
  })

  it('rejects an allowlisted tool the server marks destructive or not read-only', () => {
    const destructive = { ...notionSearch, annotations: { destructiveHint: true } }
    const writes = { ...notionSearch, annotations: { readOnlyHint: false } }
    expect(allowedChatCall('notion__search', listed([destructive]))).toBeNull()
    expect(allowedChatCall('notion__search', listed([writes]))).toBeNull()
  })
})

describe('formatting a result', () => {
  it('joins text blocks and keeps resource links readable', () => {
    expect(
      formatConnectorResult('Notion', {
        content: [
          { type: 'text', text: 'Page A' },
          { type: 'resource_link', name: 'Spec', uri: 'https://notion.so/x' },
          { type: 'image', data: 'AAAA' },
        ],
      }),
    ).toBe('Page A\nSpec https://notion.so/x\n[image]')
  })

  it('falls back to structured content, and frames a vendor error', () => {
    expect(formatConnectorResult('Linear', { structuredContent: { n: 1 } })).toBe('{"n":1}')
    expect(
      formatConnectorResult('Linear', {
        content: [{ type: 'text', text: 'bad id' }],
        isError: true,
      }),
    ).toBe('Linear returned an error for this call: bad id')
  })

  it(`caps output at ${CONNECTOR_OUTPUT_CHARS} characters with an explicit note`, () => {
    const long = 'x'.repeat(CONNECTOR_OUTPUT_CHARS + 500)
    const out = formatConnectorResult('Notion', { content: [{ type: 'text', text: long }] })
    expect(out).toBe(
      `${'x'.repeat(CONNECTOR_OUTPUT_CHARS)}\n\n[Output truncated: showing the first 12,000 of 12,500 characters. Narrow the query (filters, a smaller limit) to see the rest.]`,
    )
    // Never split a surrogate pair at the cut.
    const emoji = 'x'.repeat(CONNECTOR_OUTPUT_CHARS - 1) + '😀' + 'z'.repeat(10)
    const cut = formatConnectorResult('Notion', { content: [{ type: 'text', text: emoji }] })
    expect(cut.startsWith(`${'x'.repeat(CONNECTOR_OUTPUT_CHARS - 1)}\n\n`)).toBe(true)
    const exact = 'y'.repeat(CONNECTOR_OUTPUT_CHARS)
    expect(formatConnectorResult('Notion', { content: [{ type: 'text', text: exact }] })).toBe(
      exact,
    )
  })

  // The review card's "Full result is the exact payload" holds only if the
  // cap cuts the projection, not the raw text the projection was made from.
  it('projects before the cap: the cut text is a prefix of the projection', () => {
    const raw = 'r'.repeat(CONNECTOR_OUTPUT_CHARS + 50)
    const projected = 'p'.repeat(CONNECTOR_OUTPUT_CHARS - 10)
    const text = { content: [{ type: 'text', text: raw }] }
    expect(formatConnectorResult('Linear', text, { project: () => projected })).toBe(projected)
    const long = 'q'.repeat(CONNECTOR_OUTPUT_CHARS + 1)
    const cut = formatConnectorResult('Linear', text, { project: () => long })
    expect(cut).toBe(
      `${'q'.repeat(CONNECTOR_OUTPUT_CHARS)}\n\n${truncationNote(CONNECTOR_OUTPUT_CHARS, long.length)}`,
    )
  })

  it('projects a result that came as structured content only', () => {
    expect(
      formatConnectorResult(
        'Linear',
        { structuredContent: { issues: [] } },
        { project: () => 'P' },
      ),
    ).toBe('P')
  })

  it('never projects a vendor error', () => {
    const project = vi.fn((t: string) => `projected:${t}`)
    const out = formatConnectorResult(
      'Linear',
      { content: [{ type: 'text', text: 'bad id' }], isError: true },
      { project },
    )
    expect(out).toBe('Linear returned an error for this call: bad id')
    expect(project).not.toHaveBeenCalled()
  })
})

describe('default arguments', () => {
  const tool = CURATED_CHAT_TOOLS.linear.find((t) => t.local === 'list_issues')!

  it('fills a missing limit for Linear list_issues, and the model’s own value wins', () => {
    expect(withDefaultArgs(tool, { assignee: 'me' })).toEqual({
      assignee: 'me',
      limit: LINEAR_LIST_DEFAULT_LIMIT,
    })
    expect(withDefaultArgs(tool, { limit: 5 })).toEqual({ limit: 5 })
  })

  it('leaves a tool without defaults untouched', () => {
    const getIssue = CURATED_CHAT_TOOLS.linear.find((t) => t.local === 'get_issue')!
    const args = { id: 'TST-1' }
    expect(withDefaultArgs(getIssue, args)).toBe(args)
    expect(getIssue.project).toBeUndefined()
  })
})

describe('definition bytes and schema edge cases', () => {
  const tool = (name: string, extra: Record<string, unknown> = {}): Tool => ({
    name,
    inputSchema: { type: 'object', properties: { q: { type: 'string', ...extra } } },
  })

  it('counts UTF-8 bytes, not UTF-16 length', () => {
    const t = curateTool(
      'notion',
      { ...CURATED_CHAT_TOOLS.notion[0], keep: 'all' },
      tool('notion-search', { enum: ['café'] }),
    )
    expect(t.curatedBytes).toBe(new TextEncoder().encode(JSON.stringify(t.definition)).length)
    expect(t.curatedBytes).toBe(JSON.stringify(t.definition).length + 1)
  })

  it('toolsArrayBytes is exactly what the definitions add to a tools[] array', () => {
    const tools = curateVendorTools('linear', [
      {
        name: 'list_issues',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      },
      {
        name: 'get_issue',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      },
      { name: 'list_projects', inputSchema: { type: 'object' } },
    ]).tools
    const docs = { type: 'function', name: 'zerosignal_docs' }
    expect(tools).toHaveLength(3)
    expect(toolsArrayBytes(tools)).toBe(
      utf8Bytes([docs, ...tools.map((t) => t.definition)]) - utf8Bytes([docs]),
    )
  })

  it('every name map keeps its names, even ones that are keywords', () => {
    expect(
      stripVendorProse({
        $defs: { description: { type: 'string', description: 'x' } },
        definitions: { title: { type: 'number' } },
        patternProperties: { '^examples$': { type: 'string', examples: ['x'] } },
      }),
    ).toEqual({
      $defs: { description: { type: 'string' } },
      definitions: { title: { type: 'number' } },
      patternProperties: { '^examples$': { type: 'string' } },
    })
  })

  it('emits no required list when nothing required survives, and never a phantom name', () => {
    const none = curateTool('linear', CURATED_CHAT_TOOLS.linear[2], {
      name: 'list_projects',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: [] },
    })
    expect(none.definition.parameters).not.toHaveProperty('required')
    const phantom = curateTool('linear', CURATED_CHAT_TOOLS.linear[1], {
      name: 'get_issue',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id', 'ghost'],
      },
    })
    expect((phantom.definition.parameters as { required: string[] }).required).toEqual(['id'])
  })
})

describe('the Notion curation', () => {
  it('offers search and fetch with only the properties chat needs', () => {
    const search: Tool = {
      name: 'notion-search',
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(
          [
            'query',
            'query_type',
            'data_source_url',
            'page_url',
            'teamspace_id',
            'filters',
            'sort',
            'page_size',
            'max_highlight_length',
          ].map((n) => [n, { type: 'string' }]),
        ),
        required: ['query'],
      },
    }
    const fetch: Tool = {
      name: 'notion-fetch',
      inputSchema: {
        type: 'object',
        properties: { id: {}, include_transcript: {}, include_discussions: {} },
        required: ['id'],
      },
    }
    const { tools } = curateVendorTools('notion', [search, fetch])
    expect(tools.map((t) => [t.definition.name, t.kept, t.dropped])).toEqual([
      [
        'notion__search',
        ['query', 'query_type', 'data_source_url', 'page_url', 'page_size'],
        ['teamspace_id', 'filters', 'sort', 'max_highlight_length'],
      ],
      ['notion__fetch', ['id'], ['include_transcript', 'include_discussions']],
    ])
  })
})
