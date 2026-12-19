// Turning a vendor's `tools/list` into the definitions chat offers, and a
// vendor's `tools/call` result into the text the model reads. Pure: the SDK is
// referenced for types only, so this can sit on the chat path.

import type { Tool } from '@modelcontextprotocol/client'

import type { ClientTool } from '../stream/client-tools.ts'
import {
  CURATED_CHAT_TOOLS,
  connectorToolName,
  parseConnectorToolName,
  type ChatVendorId,
  type CuratedChatTool,
  type ParsedConnectorToolName,
} from './chat-allowlist.ts'
import { isCallAllowed, summarizeTool, type ToolSummary } from './tool-policy.ts'

export type ConnectorDefinition = ClientTool['definition']

// JSON Schema keywords that carry prose (or, for $schema, nothing a model
// needs). Vendor-written text must not reach the prompt, and property-level
// descriptions are as much vendor text as the tool's own.
const PROSE_KEYWORDS = new Set(['description', 'title', 'examples', '$comment', '$schema'])
// Keywords whose value maps NAMES to subschemas: a property called `title` is
// a real parameter, not the `title` keyword, so its key survives.
const NAME_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions'])

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export function stripVendorProse(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(stripVendorProse)
  if (!isRecord(schema)) return schema
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema)) {
    if (PROSE_KEYWORDS.has(key)) continue
    out[key] =
      NAME_MAPS.has(key) && isRecord(value)
        ? Object.fromEntries(Object.entries(value).map(([n, s]) => [n, stripVendorProse(s)]))
        : stripVendorProse(value)
  }
  return out
}

/** UTF-8 bytes, which is what the reserve's input bound counts. */
export function utf8Bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

export interface CuratedTool {
  vendorId: ChatVendorId
  entry: CuratedChatTool
  definition: ConnectorDefinition
  /** The vendor's own tool as the server listed it, for the executor's annotation check. */
  summary: ToolSummary
  /** The vendor definition as a model would have seen it, untrimmed. */
  vendorBytes: number
  curatedBytes: number
  kept: string[]
  dropped: string[]
}

export function curateTool(
  vendorId: ChatVendorId,
  entry: CuratedChatTool,
  listed: Tool,
): CuratedTool {
  const schema = stripVendorProse(listed.inputSchema ?? { type: 'object' }) as Record<
    string,
    unknown
  >
  const properties = isRecord(schema.properties) ? schema.properties : {}
  const required = Array.isArray(schema.required)
    ? schema.required.filter((r): r is string => typeof r === 'string')
    : []
  const names = Object.keys(properties)
  // A required property is never dropped: the server would reject every call.
  const kept = names.filter(
    (n) => entry.keep === 'all' || entry.keep.includes(n) || required.includes(n),
  )
  const keptRequired = required.filter((r) => kept.includes(r))
  const parameters: Record<string, unknown> = {
    ...schema,
    properties: Object.fromEntries(kept.map((n) => [n, properties[n]])),
  }
  if (keptRequired.length > 0) parameters.required = keptRequired
  else delete parameters.required
  const definition: ConnectorDefinition = {
    type: 'function',
    name: connectorToolName(vendorId, entry.local),
    description: entry.description,
    parameters,
  }
  return {
    vendorId,
    entry,
    definition,
    summary: summarizeTool(listed),
    vendorBytes: utf8Bytes({
      type: 'function',
      name: listed.name,
      description: listed.description ?? '',
      parameters: listed.inputSchema,
    }),
    curatedBytes: utf8Bytes(definition),
    kept,
    dropped: names.filter((n) => !kept.includes(n)),
  }
}

/** UTF-8 bytes the curated definitions add to a request's `tools[]`, commas included. */
export function toolsArrayBytes(tools: readonly CuratedTool[]): number {
  return tools.reduce((n, t) => n + t.curatedBytes + 1, 0)
}

export interface CuratedVendorTools {
  tools: CuratedTool[]
  /** Allowlisted tools the server didn't list (renamed or removed upstream). */
  missing: string[]
  /** Allowlisted tools the server marks destructive or not read-only: never offered. */
  refused: string[]
}

/**
 * The allowlisted subset of a vendor's `tools/list`, in allowlist order. A tool
 * the executor would refuse (allowedChatCall) isn't offered either, so its
 * definition is never billed for a call that can't run.
 */
export function curateVendorTools(
  vendorId: ChatVendorId,
  listed: readonly Tool[],
): CuratedVendorTools {
  const allowlist = CURATED_CHAT_TOOLS[vendorId].map((t) => t.vendorTool)
  const tools: CuratedTool[] = []
  const missing: string[] = []
  const refused: string[] = []
  for (const entry of CURATED_CHAT_TOOLS[vendorId]) {
    const found = listed.find((t) => t.name === entry.vendorTool)
    if (!found) missing.push(entry.vendorTool)
    else if (!isCallAllowed(summarizeTool(found), allowlist)) refused.push(entry.vendorTool)
    else tools.push(curateTool(vendorId, entry, found))
  }
  return { tools, missing, refused }
}

/**
 * The executor's own gate, independent of what the round offered: the name
 * must be on the allowlist, the server must list the tool, and the server must
 * not mark it destructive or not read-only. For Notion, whose token can write,
 * this is the only thing between a model's call and a write tool.
 */
export function allowedChatCall(
  wireName: string,
  listed: ReadonlyMap<string, ToolSummary>,
): ParsedConnectorToolName | null {
  const parsed = parseConnectorToolName(wireName)
  if (!parsed) return null
  const summary = listed.get(parsed.tool.vendorTool)
  if (!summary) return null
  const allowlist = CURATED_CHAT_TOOLS[parsed.vendorId].map((t) => t.vendorTool)
  return isCallAllowed(summary, allowlist) ? parsed : null
}

/** The arguments the vendor is called with: the model's, over the tool's defaults. */
export function withDefaultArgs(
  tool: CuratedChatTool,
  args: Record<string, unknown>,
): Record<string, unknown> {
  return tool.defaultArgs ? { ...tool.defaultArgs, ...args } : args
}

// ─── Results ───────────────────────────────────────────────────────

/** Per call. Unsaved, but it rides every later round of the turn. */
export const CONNECTOR_OUTPUT_CHARS = 12_000

/** The parts of an MCP `CallToolResult` the model is shown. */
export interface ConnectorCallResult {
  content?: ReadonlyArray<{ type: string; [k: string]: unknown }>
  structuredContent?: unknown
  isError?: boolean
}

function blockText(block: { type: string; [k: string]: unknown }): string {
  if (block.type === 'text' && typeof block.text === 'string') return block.text
  if (block.type === 'resource_link') {
    return [block.name, block.uri].filter((v) => typeof v === 'string').join(' ')
  }
  if (block.type === 'resource' && isRecord(block.resource)) {
    const r = block.resource
    if (typeof r.text === 'string') return r.text
    if (typeof r.uri === 'string') return `[resource ${r.uri}]`
  }
  return `[${block.type}]`
}

export function truncationNote(shown: number, total: number): string {
  const n = (v: number) => v.toLocaleString('en-US')
  return (
    `[Output truncated: showing the first ${n(shown)} of ${n(total)} characters. ` +
    'Narrow the query (filters, a smaller limit) to see the rest.]'
  )
}

export function formatConnectorResult(
  vendorLabel: string,
  result: ConnectorCallResult,
  opts: { project?: CuratedChatTool['project']; cap?: number } = {},
): string {
  const { project, cap = CONNECTOR_OUTPUT_CHARS } = opts
  const blocks = result.content ?? []
  let text =
    blocks.length > 0
      ? blocks.map(blockText).join('\n')
      : JSON.stringify(result.structuredContent ?? {})
  // Before the cap, so the capped text (what the review card shows and the
  // model is sent) is a prefix of the projection, not of the raw result. An
  // error is the vendor's message, not a result shape: never projected.
  if (result.isError) text = `${vendorLabel} returned an error for this call: ${text}`
  else if (project) text = project(text)
  if (text.length <= cap) return text
  // The cap is on the vendor's text; the note rides after it. Never cut
  // between the halves of a surrogate pair.
  const code = text.charCodeAt(cap - 1)
  const cut = code >= 0xd800 && code <= 0xdbff ? cap - 1 : cap
  return `${text.slice(0, cut)}\n\n${truncationNote(cut, text.length)}`
}
