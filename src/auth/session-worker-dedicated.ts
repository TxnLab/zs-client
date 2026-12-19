/// <reference lib="webworker" />
/**
 * Dedicated Worker entry: fallback for browsers without SharedWorker.
 *
 * Each tab spawns its own instance, so sk_session lives per-tab. Cross-tab
 * coordination in fallback mode is handled by the client through
 * BroadcastChannel + the IDB ciphertext (shared substrate).
 */

// Order-sensitive: polyfill-shim first (shims global + process as
// statements, no imports), then buffer-shim (imports the Buffer polyfill
// which needs the globals already in place), then the rest.
import './polyfill-shim'
import './buffer-shim'
import { registerPort, handleMessage } from './worker-protocol'

const scope = self as unknown as DedicatedWorkerGlobalScope
const port = { postMessage: (msg: unknown) => scope.postMessage(msg) }

registerPort(port)

scope.onmessage = (ev: MessageEvent) => {
  handleMessage(port, ev.data)
}

scope.postMessage({ type: 'hello' })
