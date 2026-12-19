// The shared façade's own wiring (chatConnectors()), which the other suites
// replace with injected deps: `folder` must reach the local-folder runtime and
// folder store, never the MCP ones, and vice versa.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  const runtime = (tools: Array<{ name: string }>) => ({
    listTools: vi.fn(async () => ({ ok: true as const, value: tools })),
    callTool: vi.fn(),
    reset: vi.fn(),
    resetAll: vi.fn(),
  })
  return {
    folderRt: runtime([
      { name: 'search', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
    ] as never),
    mcpRt: runtime([{ name: 'list_issues', inputSchema: { type: 'object' } }] as never),
    hasFolder: vi.fn(async () => true),
    hasConnectorConnection: vi.fn(async () => true),
  }
})
vi.mock('../diagnostics/journal.ts', () => ({ recordJournalEvent: vi.fn() }))
vi.mock('./folder/runtime.ts', () => ({ folderRuntime: () => h.folderRt }))
vi.mock('./folder/store.ts', () => ({ hasFolder: h.hasFolder }))
vi.mock('./mcp-runtime.ts', () => ({ connectorRuntime: () => h.mcpRt }))
vi.mock('./connection-store.ts', () => ({ hasConnectorConnection: h.hasConnectorConnection }))

import { connectorToolsForTurn, resetConnectorTools } from './chat-connectors.ts'
import { dropConnectorsCodec, installConnectorsCodec } from './codec-store.ts'
import type { EncryptionCodec } from '../persistence/codec.ts'

beforeEach(() => {
  localStorage.clear()
  installConnectorsCodec({} as EncryptionCodec, 'cred')
})
afterEach(() => {
  resetConnectorTools()
  dropConnectorsCodec()
})

describe('the shared connector façade', () => {
  it('sends the folder to the local-folder runtime and store, and Linear to MCP', async () => {
    const tools = await connectorToolsForTurn(['folder', 'linear'])
    expect(tools.map((t) => t.definition.name).sort()).toEqual([
      'folder__search',
      'linear__list_issues',
    ])
    expect(h.folderRt.listTools).toHaveBeenCalledWith('folder', expect.anything())
    expect(h.folderRt.listTools).not.toHaveBeenCalledWith('linear', expect.anything())
    expect(h.mcpRt.listTools).toHaveBeenCalledWith('linear', expect.anything())
    expect(h.mcpRt.listTools).not.toHaveBeenCalledWith('folder', expect.anything())
    expect(h.hasFolder).toHaveBeenCalledWith('cred')
    expect(h.hasConnectorConnection.mock.calls.some((c) => (c as unknown[])[1] === 'folder')).toBe(
      false,
    )
  })
})
