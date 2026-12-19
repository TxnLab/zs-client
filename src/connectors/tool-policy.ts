// Which vendor tools may be called at all. Pure (no SDK at runtime), so the
// chat executor can apply it without pulling the MCP client into the main
// bundle; probe.ts re-exports it for the dev page.

import type { Tool } from '@modelcontextprotocol/client'

export interface ToolSummary {
  name: string
  descriptionLength: number
  /** Serialized size of the whole definition — what a model would be re-billed per round. */
  definitionBytes: number
  readOnlyHint: boolean | null
  destructiveHint: boolean | null
}

export function summarizeTool(tool: Tool): ToolSummary {
  return {
    name: tool.name,
    descriptionLength: tool.description?.length ?? 0,
    definitionBytes: JSON.stringify(tool).length,
    readOnlyHint: tool.annotations?.readOnlyHint ?? null,
    destructiveHint: tool.annotations?.destructiveHint ?? null,
  }
}

/**
 * Read-only is the POC's hard rule, so a call needs positive evidence: the
 * server's own `readOnlyHint`, or the tool being one we named in advance.
 * Absent annotations are not evidence of anything, and a server that marks a
 * named tool destructive or not read-only overrides our naming of it.
 */
export function isCallAllowed(tool: ToolSummary, namedTools: readonly string[]): boolean {
  if (tool.destructiveHint === true || tool.readOnlyHint === false) return false
  return tool.readOnlyHint === true || namedTools.includes(tool.name)
}
