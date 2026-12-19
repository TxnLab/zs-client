// Dedicated Web Worker that owns the heavy office-document parsers.
//
// Spawned lazily by the main-thread dispatcher (src/chat/extract-document.ts)
// via Vite's `?worker` import on the first DOCX/XLSX attach. mammoth and SheetJS
// are pure-JS CPU work; profiling showed they block the main thread for hundreds
// of ms on realistic multi-MB files, so they run here instead. The dispatcher
// transfers the document `ArrayBuffer` in (zero-copy) and correlates the reply
// by `requestId`. Mirrors the embedding router's worker pattern
// (src/router/worker/router.worker.ts) — raw postMessage, no comlink.

import { extractDocxBuffer, extractXlsxBuffer } from '../extract-office'
import type { WorkerInboundMessage, WorkerOutboundMessage } from './extract-protocol'

function post(msg: WorkerOutboundMessage): void {
  ;(self as unknown as Worker).postMessage(msg)
}

function toErrorPayload(err: unknown): { name: string; message: string } {
  if (err instanceof Error) {
    return { name: err.name, message: err.message }
  }
  return { name: 'UnknownError', message: String(err) }
}

self.addEventListener('message', (event: MessageEvent<WorkerInboundMessage>) => {
  const msg = event.data
  if (msg.type === 'ping') {
    post({ type: 'pong', requestId: msg.requestId })
    return
  }
  if (msg.type !== 'extract') return
  const extract =
    msg.mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      ? extractDocxBuffer
      : extractXlsxBuffer
  extract(msg.buffer)
    .then((text) => {
      post({ type: 'extract:result', requestId: msg.requestId, text })
    })
    .catch((err: unknown) => {
      post({ type: 'extract:error', requestId: msg.requestId, error: toErrorPayload(err) })
    })
})
