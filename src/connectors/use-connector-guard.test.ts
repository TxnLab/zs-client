import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { connectorVerdictForNodeMock, store } = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  const store = {
    status: {} as Record<string, string>,
    set(next: Record<string, string>) {
      store.status = next
      for (const l of listeners) l()
    },
    connected: {} as Record<string, boolean | undefined>,
    connectorToolsStore: {
      connection: (id: string) => store.connected[id],
      subscribe: (l: () => void) => {
        listeners.add(l)
        return () => listeners.delete(l)
      },
      getView: () => {
        const v = (id: string) => ({ status: store.status[id] ?? 'ready', tools: [], missing: [] })
        return { linear: v('linear'), notion: v('notion'), folder: v('folder') }
      },
    },
  }
  return { connectorVerdictForNodeMock: vi.fn(), store }
})
vi.mock('../operators/tee-attestation.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../operators/tee-attestation.ts')>()
  return { ...actual, connectorVerdictForNode: connectorVerdictForNodeMock }
})
vi.mock('./chat-connectors.ts', () => ({ connectorToolsStore: store.connectorToolsStore }))

import { setGuardSwitch } from './guardrails.ts'
import { guardNodeFor, type ConnectorGuardParams } from './use-connector-guard.ts'

const tainted = [{ items: [{ type: 'tool_call', name: 'linear__list_issues' }] }]

function params(over: Partial<ConnectorGuardParams> = {}): ConnectorGuardParams {
  return {
    activeConnectors: [],
    allMessages: [],
    autoMode: false,
    modelId: 'deepseek/deepseek-v4.1-flash',
    modelSupportsTools: true,
    node: null,
    webSearchEnabled: true,
    webToolsAdvertised: true,
    connectorToolBytes: 2000,
    ...over,
  }
}

// The hook is chosen from the flag at module load, so each case imports fresh.
async function load(flag: string) {
  vi.resetModules()
  vi.stubEnv('VITE_ZS_CONNECTORS', flag)
  return (await import('./use-connector-guard.ts')).useConnectorGuard
}

beforeEach(() => {
  localStorage.clear()
  store.status = {}
  store.connected = {}
  connectorVerdictForNodeMock.mockReset()
  connectorVerdictForNodeMock.mockReturnValue('missing')
})
afterEach(() => {
  vi.unstubAllEnvs()
  localStorage.clear()
})

describe('the composer’s connector guard', () => {
  it('is inert in a build without connectors', async () => {
    const useConnectorGuard = await load('')
    const { result } = renderHook(() => useConnectorGuard(params({ allMessages: tainted })))
    expect(result.current).toEqual({
      gatesPass: true,
      webToolsSuppressed: false,
      tainted: false,
      unavailable: null,
      statusBytes: 0,
      privateNodeAvailable: false,
    })
  })

  it('holds web search off in a conversation that used connectors, none on', async () => {
    const useConnectorGuard = await load('1')
    const { result } = renderHook(() => useConnectorGuard(params({ allMessages: tainted })))
    // Before the modules land it already predicts the taint, so the estimate
    // never prices web tools the turn won't carry.
    expect(result.current.webToolsSuppressed).toBe(true)
    expect(result.current.tainted).toBe(true)
    await waitFor(() => expect(result.current.statusBytes).toBeGreaterThan(0))
    expect(result.current.webToolsSuppressed).toBe(true)
  })

  it('follows the chat’s connectors as they change', async () => {
    const useConnectorGuard = await load('1')
    const { result, rerender } = renderHook((p: ConnectorGuardParams) => useConnectorGuard(p), {
      initialProps: params(),
    })
    await waitFor(() => expect(result.current.gatesPass).toBe(false))
    expect(result.current.statusBytes).toBe(0)
    rerender(params({ activeConnectors: ['linear'] }))
    await waitFor(() => expect(result.current.gatesPass).toBe(true))
    expect(result.current.webToolsSuppressed).toBe(true)
  })

  it('says the model is unavailable before anything is on', async () => {
    const useConnectorGuard = await load('1')
    const { result } = renderHook(() =>
      useConnectorGuard(params({ modelId: 'google/gemini-3.8-flash' })),
    )
    await waitFor(() => expect(result.current.unavailable).toBe('model'))
  })

  it('counts the reconnect line once a connector on in the chat needs it', async () => {
    const useConnectorGuard = await load('1')
    const { result } = renderHook(() =>
      useConnectorGuard(params({ activeConnectors: ['folder'], webSearchEnabled: false })),
    )
    // The modules load by dynamic import; give that room on a busy runner.
    // `gatesPass` alone can't show they landed, since the placeholder before
    // them passes too. The web suppression a connector on brings does.
    await waitFor(() => expect(result.current.webToolsSuppressed).toBe(true), { timeout: 5000 })
    const before = result.current.statusBytes
    act(() => store.set({ folder: 'needs-reconnect' }))
    await waitFor(() => expect(result.current.statusBytes).toBeGreaterThan(before), {
      timeout: 5000,
    })
  })
})

describe('connectors not connected here', () => {
  it('ask for nothing once the chat’s warm-up finds them disconnected', async () => {
    const useConnectorGuard = await load('1')
    store.connected = { linear: false }
    const { result } = renderHook(() =>
      useConnectorGuard(
        params({ activeConnectors: ['linear'], modelId: 'google/gemini-3.8-flash' }),
      ),
    )
    await waitFor(() => expect(result.current.unavailable).toBe('model'))
    // No status line for a chat whose only connector isn't connected here.
    expect(result.current.statusBytes).toBe(0)
    expect(result.current.gatesPass).toBe(false)
  })
})

describe('the node the composer judges', () => {
  it('is the manual selection’s node and verified ephemeral', () => {
    expect(
      guardNodeFor(false, { operator: { id: 3n, nodeId: 9n }, ephemeralRecipient: 'age1x' }),
    ).toEqual({ operatorId: 3n, nodeId: 9n, recipient: 'age1x' })
  })

  it('is unknown in Auto, with no selection, or with no live ephemeral', () => {
    const sel = { operator: { id: 3n, nodeId: 9n }, ephemeralRecipient: 'age1x' }
    expect(guardNodeFor(true, sel)).toBeNull()
    expect(guardNodeFor(false, { ...sel, operator: null })).toBeNull()
    expect(guardNodeFor(false, { ...sel, ephemeralRecipient: undefined })).toBeNull()
  })

  it('gates connectors on that node’s connector verdict', async () => {
    const useConnectorGuard = await load('1')
    setGuardSwitch('attestedOnly', true)
    const node = { operatorId: 3n, nodeId: 9n, recipient: 'age1x' }
    connectorVerdictForNodeMock.mockImplementation((_rows, t: typeof node) =>
      t.operatorId === 3n && t.nodeId === 9n && t.recipient === 'age1x'
        ? 'sealed-local'
        : 'not-attested',
    )
    const attested = renderHook(() =>
      useConnectorGuard(params({ node, activeConnectors: ['linear'] })),
    )
    await waitFor(() => expect(attested.result.current.gatesPass).toBe(true))
    expect(attested.result.current.unavailable).toBeNull()
    const elsewhere = renderHook(() =>
      useConnectorGuard(params({ node: { ...node, nodeId: 8n }, activeConnectors: ['linear'] })),
    )
    await waitFor(() => expect(elsewhere.result.current.unavailable).toBe('private-no-node'))
    expect(elsewhere.result.current.gatesPass).toBe(false)
  })
})
