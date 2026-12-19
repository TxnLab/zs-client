// What the connectors surfaces (Settings → Connectors, the composer's + menu)
// need to know about each connector: is it connected, and does it need
// reconnecting. Read from where each fact lives — the sealed connection store
// for the hosted vendors, the Drive session for Google Drive, the folder
// controller for the local folder, and the chat's definitions cache for a
// grant the vendor refused mid-session.
//
// Reached only through the lazily loaded connector UI, behind the literal flag.

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'

import { CHAT_VENDOR_IDS, type ChatVendorId } from '../chat-allowlist.ts'
import { CONNECTOR_LABELS, connectorToolsStore } from '../chat-connectors.ts'
import { connectorsKey, subscribeConnectorsKey, type ConnectorsKey } from '../codec-store.ts'
import { hasConnectorConnection } from '../connection-store.ts'
import { onConnectionChanged } from '../connectors-events.ts'
import { driveSession } from '../drive/session.ts'
import { folderController } from '../folder/folder.ts'
import { folderSummary } from '../folder/summary.ts'

export interface ConnectorEntry {
  vendorId: ChatVendorId
  label: string
  /** The local folder's leaf name; the hosted vendors have none to show. */
  name: string | null
  /** The local folder's one-line summary once indexed (folderSummary); null otherwise. */
  detail: string | null
  /** A sealed connection (or a picked folder) exists for this profile. */
  connected: boolean
  /** Connected, but the grant lapsed: sign-in expired, or folder access after a restart. */
  needsReconnect: boolean
}

export interface ConnectorConnections {
  /** False until the first read of every store has come back. */
  loaded: boolean
  entries: Readonly<Record<ChatVendorId, ConnectorEntry>>
  key: ConnectorsKey | null
}

export function useConnectorsKey(): ConnectorsKey | null {
  return useSyncExternalStore(subscribeConnectorsKey, connectorsKey, connectorsKey)
}

const HOSTED: readonly ChatVendorId[] = ['linear', 'notion']

export function useConnectorConnections(): ConnectorConnections {
  const key = useConnectorsKey()
  const credentialId = key?.credentialId ?? null
  const [hosted, setHosted] = useState<Partial<Record<ChatVendorId, boolean>> | null>(null)
  const controller = folderController()
  const subscribeFolder = useMemo(() => controller.subscribe.bind(controller), [controller])
  const folder = useSyncExternalStore(subscribeFolder, () => controller.view())
  const tools = useSyncExternalStore(connectorToolsStore.subscribe, connectorToolsStore.getView)
  const drive = driveSession()
  const subscribeDrive = useMemo(() => drive.subscribe.bind(drive), [drive])
  const driveView = useSyncExternalStore(subscribeDrive, () => drive.view())

  useEffect(() => {
    if (credentialId === null) {
      setHosted(null)
      // Signed out: forget the last profile's picked files (names included).
      void drive.refresh()
      return
    }
    let cancelled = false
    const read = () =>
      void Promise.all(
        HOSTED.map((v) => hasConnectorConnection(credentialId, v).catch(() => false)),
      ).then((found) => {
        if (!cancelled) setHosted(Object.fromEntries(HOSTED.map((v, i) => [v, found[i]])))
      })
    read()
    // Folder name, permission and stats; no walk, no index load.
    void controller.refresh()
    // Google Drive's picked set; no request to Google.
    void drive.refresh()
    const off = onConnectionChanged(() => {
      read()
      void controller.refresh()
      void drive.refresh()
    })
    return () => {
      cancelled = true
      off()
    }
  }, [credentialId, controller, drive])

  return useMemo(() => {
    const entry = (v: ChatVendorId): ConnectorEntry => {
      if (v === 'folder') {
        const connected = folder.name !== null
        return {
          vendorId: v,
          label: CONNECTOR_LABELS[v],
          name: folder.name,
          detail: folder.stats ? folderSummary(folder.stats) : null,
          connected,
          needsReconnect:
            connected &&
            (folder.phase === 'needs-permission' ||
              (folder.permission !== null && folder.permission !== 'granted') ||
              tools.folder.status === 'needs-reconnect'),
        }
      }
      if (v === 'drive') {
        // Not configured means never connected: nothing to offer or switch on.
        const connected = driveView.configured && driveView.connected
        return {
          vendorId: v,
          label: CONNECTOR_LABELS[v],
          name: null,
          // The + menu row is the name alone; Settings lists the files.
          detail: null,
          connected,
          // A token that ran out isn't "needs reconnecting" yet: the next Send
          // re-issues it. Only a refusal the chat met says so.
          needsReconnect: connected && tools.drive.status === 'needs-reconnect',
        }
      }
      const connected = hosted?.[v] === true
      return {
        vendorId: v,
        label: CONNECTOR_LABELS[v],
        name: null,
        detail: null,
        connected,
        needsReconnect: connected && tools[v].status === 'needs-reconnect',
      }
    }
    return {
      loaded: hosted !== null,
      entries: Object.fromEntries(CHAT_VENDOR_IDS.map((v) => [v, entry(v)])) as Record<
        ChatVendorId,
        ConnectorEntry
      >,
      key,
    }
  }, [hosted, folder, driveView, tools, key])
}
