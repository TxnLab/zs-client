// "A connection changed" — connect, disconnect, token refresh — for this tab's
// listeners and every other tab's. The chat runtime drops its session and
// definitions for the vendor and re-warms; nothing about the change itself
// (tokens, ids) travels in the message.

const CHANNEL = 'zs-connectors'
const LOCAL_EVENT = 'zs:connectors-changed'

let channel: BroadcastChannel | null = null

function sharedChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null
  channel ??= new BroadcastChannel(CHANNEL)
  return channel
}

/**
 * `thisTab: false` tells only the other tabs: for a change that leaves this
 * tab's tools as they are (the local folder re-indexed in place), where a
 * local reset would drop them mid-turn for nothing.
 */
export function notifyConnectionChanged(
  vendorId: string,
  { thisTab = true }: { thisTab?: boolean } = {},
): void {
  sharedChannel()?.postMessage({ vendorId })
  if (thisTab && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(LOCAL_EVENT, { detail: { vendorId } }))
  }
}

export function onConnectionChanged(fn: (vendorId: string) => void): () => void {
  const ch = sharedChannel()
  const fromChannel = (e: MessageEvent<{ vendorId?: unknown }>) => {
    if (typeof e.data?.vendorId === 'string') fn(e.data.vendorId)
  }
  const fromTab = (e: Event) => {
    const vendorId = (e as CustomEvent<{ vendorId?: unknown }>).detail?.vendorId
    if (typeof vendorId === 'string') fn(vendorId)
  }
  ch?.addEventListener('message', fromChannel)
  window.addEventListener(LOCAL_EVENT, fromTab)
  return () => {
    ch?.removeEventListener('message', fromChannel)
    window.removeEventListener(LOCAL_EVENT, fromTab)
  }
}
