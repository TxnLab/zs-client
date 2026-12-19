// The composer's view of the connector-tools cache (chat-connectors.ts): the
// UTF-8 bytes of the definitions the next turn would put in `tools[]`, which
// the reserve's input bound counts, so the estimate counts them too.
// Only the vendors on
// in this chat count: that is all the turn will offer.
//
// The cache is reached by dynamic import and the hook is chosen from the
// literal build flag: a static import from here (the composer and the model
// picker's graph) would carry connector modules into the app's startup chunks
// even in builds without connectors.

import { useEffect, useState } from 'react'
import { useSelector } from 'react-redux'

import { selectActiveConnectorsForView } from '../state/conversation/slice.ts'
import type { ChatVendorId } from './chat-allowlist.ts'

function useLiveConnectorToolBytes(): number {
  const vendors = useSelector(selectActiveConnectorsForView)
  const [bytes, setBytes] = useState(0)
  // A stable key, so a fresh array with the same vendors doesn't resubscribe.
  const key = vendors.join(',')
  useEffect(() => {
    const on = key === '' ? [] : (key.split(',') as ChatVendorId[])
    if (on.length === 0) {
      setBytes(0)
      return
    }
    let cancelled = false
    let unsubscribe: (() => void) | undefined
    void import('./chat-connectors.ts').then(({ connectorToolsStore: store }) => {
      if (cancelled) return
      const apply = () => setBytes(store.getBytes(on))
      apply()
      unsubscribe = store.subscribe(apply)
    })
    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [key])
  return bytes
}

/** The definition bytes of the connectors on in the chat being viewed. */
export const useConnectorToolDefinitionBytes: () => number =
  import.meta.env.VITE_ZS_CONNECTORS === '1' ? useLiveConnectorToolBytes : () => 0

// Loads the definitions of the connectors on in the chat being viewed, so the
// next turn's round 1 doesn't wait on a vendor's initialize + tools/list. Re-runs
// when a switch changes and when the connectors key arrives after sign-in.
function useLiveWarmConnectorTools(): void {
  const vendors = useSelector(selectActiveConnectorsForView)
  const key = vendors.join(',')
  useEffect(() => {
    if (key === '') return
    const on = key.split(',') as ChatVendorId[]
    let cancelled = false
    let unsubscribe: (() => void) | undefined
    void Promise.all([import('./chat-connectors.ts'), import('./codec-store.ts')]).then(
      ([tools, codec]) => {
        if (cancelled) return
        const warm = () => {
          if (codec.connectorsKey()) void tools.warmConnectorTools(on)
        }
        warm()
        unsubscribe = codec.subscribeConnectorsKey(warm)
      },
    )
    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [key])
}

export const useWarmConnectorTools: () => void =
  import.meta.env.VITE_ZS_CONNECTORS === '1' ? useLiveWarmConnectorTools : () => {}
