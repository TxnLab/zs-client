// The connect flow behind a Settings → Connectors row: a popup the user
// signs in through, with a way out that never leaves the row spinning. Cancel
// is always there; two minutes with no answer returns the row to "Try again".
//
// A closed popup is NOT treated as an answer: a COOP-severed popup reads as
// closed while the user is still signing in (oauth-callback.ts), so watching
// `popup.closed` would abort the very flows its second channel exists to save.
// Cancel and the timeout cover a popup the user really closed.

import { useCallback, useEffect, useRef, useState } from 'react'

import type { EncryptionCodec } from '../../persistence/codec.ts'
import { saveConnectorConnection } from '../connection-store.ts'
import { notifyConnectionChanged } from '../connectors-events.ts'
import { connectorRedirectUrl, waitForOAuthCallback } from '../oauth-callback.ts'
import type { ConnectorVendor } from '../vendors.ts'

export const CONNECT_TIMEOUT_MS = 2 * 60_000

export type ConnectPhase = 'idle' | 'waiting' | 'failed' | 'blocked'

export interface ConnectorConnect {
  phase: ConnectPhase
  /** Must run inside the click: the popup is opened synchronously. */
  connect: () => void
  cancel: () => void
}

export function useConnectorConnect(
  vendor: ConnectorVendor,
  key: { credentialId: string; codec: EncryptionCodec } | null,
): ConnectorConnect {
  const [phase, setPhase] = useState<ConnectPhase>('idle')
  const abort = useRef<AbortController | null>(null)

  useEffect(() => () => abort.current?.abort(), [])

  const cancel = useCallback(() => {
    abort.current?.abort()
    abort.current = null
    setPhase('idle')
  }, [])

  const connect = useCallback(() => {
    if (!key) return
    // Opened synchronously inside the click, blank: discovery and registration
    // run first, and a window.open after those awaits is a popup the browser
    // blocks. The provider navigates this window once it has the URL.
    const popup = window.open(
      'about:blank',
      `zs-connect-${vendor.id}`,
      'popup,width=520,height=720',
    )
    if (!popup) {
      setPhase('blocked')
      return
    }
    abort.current?.abort()
    const controller = new AbortController()
    abort.current = controller
    setPhase('waiting')
    void (async () => {
      try {
        const probe = await import('../probe.ts')
        await probe.connectVendor(
          {
            vendor,
            redirectUrl: connectorRedirectUrl(),
            emit: () => {},
            persist: (c) => saveConnectorConnection(key.credentialId, c, key.codec),
          },
          {
            popup,
            awaitCallback: (state) =>
              waitForOAuthCallback({
                popup,
                state,
                signal: controller.signal,
                timeoutMs: CONNECT_TIMEOUT_MS,
              }),
          },
        )
        if (controller.signal.aborted) return
        notifyConnectionChanged(vendor.id)
        setPhase('idle')
      } catch {
        if (!controller.signal.aborted) setPhase('failed')
      } finally {
        if (!popup.closed) popup.close()
        if (abort.current === controller) abort.current = null
      }
    })()
  }, [vendor, key])

  return { phase, connect, cancel }
}
