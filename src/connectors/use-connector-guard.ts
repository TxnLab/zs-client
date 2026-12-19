// The composer's copy of the connector guardrails decision (guardrails.ts):
// what the next turn's wire body will look like, for the spend estimate, and
// what the composer's surfaces say about it — the + menu, the chips, the Tools
// popover. The pipeline re-decides per attempt against the node it actually
// seals to; this predicts from the selection.
//
// guardrails.ts is reached by dynamic import and the hook is chosen from the
// literal build flag, as in use-connector-tools.ts: a static import from the
// composer's graph would carry connector modules into builds without them.

import { useEffect, useMemo, useReducer, useState } from 'react'

import { getCatalogSnapshot } from '../operators/dispatch-candidates.ts'
import { connectorVerdictForNode, useTeeAttestationVersion } from '../operators/tee-attestation.ts'
import type { ChatVendorId } from './chat-allowlist.ts'
import { messagesRanConnectors, messagesUseConnectors } from './connector-name.ts'
import type { ConnectorsUnavailable } from './guardrails.ts'

export interface ConnectorGuardParams {
  /** The connectors on in this chat (or a new chat's pending + menu choices). */
  activeConnectors: readonly ChatVendorId[]
  /** Every message, compacted-out ones included. */
  allMessages: ReadonlyArray<{ items: ReadonlyArray<{ type: string; name?: string }> }>
  autoMode: boolean
  modelId: string | null
  modelSupportsTools: boolean
  /** The node the selection binds to; null when unresolved (or in Auto). */
  node: { operatorId: bigint; nodeId: bigint; recipient: string } | null
  webSearchEnabled: boolean
  /** The node advertises the web tools (the estimate's builtin list). */
  webToolsAdvertised: boolean
  connectorToolBytes: number
}

export interface ConnectorGuard {
  gatesPass: boolean
  webToolsSuppressed: boolean
  /** The chat executed a connector call: web search stays off for good. */
  tainted: boolean
  /** Why connectors can't run on the next turn's model or node, if they can't. */
  unavailable: ConnectorsUnavailable | null
  /** Status-block bytes the next turn carries (guardrails.ts), for the estimate. */
  statusBytes: number
  /** Some attested node could run connectors (the refusal card says which case it is). */
  privateNodeAvailable: boolean
}

/**
 * The node the next turn would seal to, as far as the composer knows: the
 * manual selection's node and verified ephemeral. Null in Auto (the router
 * picks at send time) and while the selection has no live ephemeral, which the
 * gate reads as a missing verdict.
 */
export function guardNodeFor(
  autoMode: boolean,
  sel: {
    operator: { id: bigint; nodeId: bigint } | null
    ephemeralRecipient?: string
  },
): ConnectorGuardParams['node'] {
  if (autoMode || !sel.operator || !sel.ephemeralRecipient) return null
  return {
    operatorId: sel.operator.id,
    nodeId: sel.operator.nodeId,
    recipient: sel.ephemeralRecipient,
  }
}

const NO_GUARD: ConnectorGuard = {
  gatesPass: true,
  webToolsSuppressed: false,
  tainted: false,
  unavailable: null,
  statusBytes: 0,
  privateNodeAvailable: false,
}

type GuardrailsModule = typeof import('./guardrails.ts')
type ToolsModule = typeof import('./chat-connectors.ts')

function useLiveConnectorGuard(params: ConnectorGuardParams): ConnectorGuard {
  const [mods, setMods] = useState<{ guard: GuardrailsModule; tools: ToolsModule } | null>(null)
  const [tick, bump] = useReducer((n: number) => n + 1, 0)
  const teeVersion = useTeeAttestationVersion()

  useEffect(() => {
    let cancelled = false
    void Promise.all([import('./guardrails.ts'), import('./chat-connectors.ts')]).then(
      ([guard, tools]) => {
        if (!cancelled) setMods({ guard, tools })
      },
    )
    return () => {
      cancelled = true
    }
  }, [])
  useEffect(() => {
    if (!mods) return
    const offGuard = mods.guard.subscribeGuard(bump)
    // A vendor found to need reconnecting changes the status line.
    const offTools = mods.tools.connectorToolsStore.subscribe(bump)
    return () => {
      offGuard()
      offTools()
    }
  }, [mods])

  const tainted = useMemo(() => messagesUseConnectors(params.allMessages), [params.allMessages])
  const connectorHistory = useMemo(
    () => messagesRanConnectors(params.allMessages),
    [params.allMessages],
  )
  const { autoMode, modelId, modelSupportsTools, node, activeConnectors } = params
  const { webSearchEnabled, webToolsAdvertised, connectorToolBytes } = params

  return useMemo(() => {
    // Until the modules land, predict the web rule from the taint alone so the
    // estimate doesn't price web tools a tainted turn will never carry.
    if (!mods) return { ...NO_GUARD, tainted, webToolsSuppressed: tainted }
    void tick
    void teeVersion
    const catalog = getCatalogSnapshot()
    const verdict = node ? connectorVerdictForNode(catalog, node) : 'missing'
    const store = mods.tools.connectorToolsStore
    const view = store.getView()
    // As the pipeline does: a vendor on in the chat but known not to be
    // connected here asks for nothing. Unknown counts as connected until the
    // chat's warm-up has checked, which errs toward pricing more.
    const active = activeConnectors.filter((v) => store.connection(v) !== false)
    const available = mods.guard.privateNodeAvailable(catalog)
    const guardView = mods.guard.composerGuardView({
      switches: mods.guard.getGuardSwitches(),
      requested: active.length > 0,
      tainted,
      autoMode,
      modelId,
      modelSupportsTools,
      verdict,
      connectorToolsLoaded: connectorToolBytes > 0,
      webSearchEnabled,
      webToolsAdvertised,
      reconnectNeeded: active.some((v) => view[v].status === 'needs-reconnect'),
      privateNodeAvailable: available,
      connectorHistory,
    })
    return { ...guardView, tainted, privateNodeAvailable: available }
  }, [
    mods,
    tick,
    teeVersion,
    tainted,
    connectorHistory,
    activeConnectors,
    autoMode,
    modelId,
    modelSupportsTools,
    node,
    webSearchEnabled,
    webToolsAdvertised,
    connectorToolBytes,
  ])
}

export const useConnectorGuard: (params: ConnectorGuardParams) => ConnectorGuard =
  import.meta.env.VITE_ZS_CONNECTORS === '1' ? useLiveConnectorGuard : () => NO_GUARD
