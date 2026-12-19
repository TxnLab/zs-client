/// <reference lib="webworker" />
/**
 * SharedWorker entry: registers each connected port and routes messages into
 * the shared handleMessage() dispatcher. All same-origin tabs that connect
 * here see the same in-memory sk_session.
 */

// Order-sensitive: polyfill-shim first (shims global + process as
// statements, no imports), then buffer-shim (imports the Buffer polyfill
// which needs the globals already in place), then the rest.
import './polyfill-shim'
import './buffer-shim'
import { registerPort, handleMessage } from './worker-protocol'
;(self as unknown as SharedWorkerGlobalScope).onconnect = (event) => {
  const port = event.ports[0]!
  registerPort(port)
  port.onmessage = (ev: MessageEvent) => handleMessage(port, ev.data)
  port.start()
  port.postMessage({ type: 'hello' })
}
