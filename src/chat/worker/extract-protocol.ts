// Message protocol shared between the main-thread extraction dispatcher
// (src/chat/extract-document.ts) and the dedicated Web Worker that owns the
// heavy pure-JS document parsers — mammoth (DOCX) and SheetJS (XLSX).
//
// Profiling (see the rung-1 worker plan) showed those two paths block the main
// thread for hundreds of ms on realistic multi-MB files — a 13 MB workbook
// freezes input for ~400 ms — so they move off-thread. PDF already parses
// off-main via pdf.js's own worker; HTML/TXT/MD/CSV stay on main (DOMParser is
// unavailable in a worker and the native parse is fast).
//
// Every request carries a `requestId` so concurrent extractions (a user pasting
// two documents at once) correlate their responses without collision. The
// document bytes ride as a transferable `ArrayBuffer` — zero-copy, so the only
// main-thread cost is the postMessage dispatch.

/** The MIME types handled inside the worker — the DOCX + XLSX subset of
 *  `DocumentMime`. PDF and the text paths never reach the worker. */
export type WorkerDocumentMime =
  | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  | 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

export interface WorkerExtractMessage {
  type: 'extract'
  requestId: string
  mime: WorkerDocumentMime
  /** Transferred (not cloned) — neutered on the main thread after postMessage. */
  buffer: ArrayBuffer
}

/**
 * Answered with `pong` as soon as the worker's script is running: the local
 * folder's indexer asks before its first document, so a worker whose script
 * never loaded (a stale tab after a deploy) is told apart from one that
 * crashed on a document.
 */
export interface WorkerPingMessage {
  type: 'ping'
  requestId: string
}

export type WorkerInboundMessage = WorkerExtractMessage | WorkerPingMessage

export type WorkerOutboundMessage =
  | { type: 'extract:result'; requestId: string; text: string }
  | { type: 'extract:error'; requestId: string; error: { name: string; message: string } }
  | { type: 'pong'; requestId: string }
