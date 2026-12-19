import type { DocumentMime } from '../state/conversation/response-item'
import { extractHtml } from './extract-html'
import { extractDocxBuffer, extractXlsxBuffer } from './extract-office'
import { pdfText, PDFJS_DOCUMENT_ERRORS } from './extract-pdf-text'
import type {
  WorkerDocumentMime,
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from './worker/extract-protocol'
import ExtractWorker from './worker/extract.worker.ts?worker'

// Client-side document text extraction for the rung-1 "bypass" tier. The privacy
// thesis forces extraction in-browser — the server never sees raw document
// bytes, only the extracted text that rides the wire as a framed `input_text`
// part. No search / index / embeddings here: text in, text out.
//
// This module is the main-thread dispatcher. The heavy paths run off-main:
// pdf.js parses in its own bundled worker; DOCX (mammoth) and XLSX (SheetJS) —
// profiled blocking the main thread for hundreds of ms on realistic multi-MB
// files — run in a dedicated extraction worker (./worker/extract.worker.ts),
// keeping the composer responsive while the `extracting` chip is shown. HTML is
// stripped via the main-thread `DOMParser` (unavailable in a worker, and the
// native parse is fast); TXT/MD/CSV are a raw passthrough. Throws on failure —
// callers surface the message through the existing attachment-error channel.

// Re-exported so the unit test and any other importer keep the original path;
// the canonical definition now lives in ./extract-sheets so the worker can
// import it without pulling this module's DOMParser / pdf.js paths into its bundle.
export { serializeSheetsCsv } from './extract-sheets'

async function parsePdf(blob: Blob): Promise<string> {
  // `pdfjs-dist` stays pinned at 6.0.227: newer releases break extraction on
  // older iOS Safari. The script-execution advisory on that range
  // (GHSA-hq66-cqwq-w95j) needs pdf.js's viewer with scripting on; this only
  // extracts text, so no PDF script ever runs.
  const pdfjs = await import('pdfjs-dist')
  // `?url` resolves to the emitted asset URL at build time; pdf.js loads it as
  // its parsing worker. Kept inside the lazy path so nothing pdf-related lands
  // in the initial chunk.
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

  const data = new Uint8Array(await blob.arrayBuffer())
  const task = pdfjs.getDocument({ data })
  const doc = await task.promise
  try {
    return await pdfText(doc)
  } finally {
    await task.destroy()
  }
}

async function extractPdf(blob: Blob): Promise<string> {
  try {
    return await parsePdf(blob)
  } catch (err) {
    // Log the ORIGINAL error before it is replaced — the chip only ever shows a
    // one-line message, and a minified cross-browser failure string ("undefined
    // is not a function (near '...e of t...')") is unactionable on its own. Note
    // pdf.js's BaseException never captures a stack, hence the fallback.
    console.error('[extract-pdf] extraction failed', {
      name: err instanceof Error ? err.name : typeof err,
      message: err instanceof Error ? err.message : String(err),
      stack: (err instanceof Error && err.stack) || '(no stack)',
      raw: String(err),
      userAgent: typeof navigator === 'undefined' ? '(no navigator)' : navigator.userAgent,
    })
    if (err instanceof Error && PDFJS_DOCUMENT_ERRORS.has(err.name)) throw err
    throw new Error("couldn't read this PDF on this device — try another browser or device", {
      cause: err,
    })
  }
}

// --- DOCX / XLSX off-main-thread proxy -------------------------------------
// A lazily-spawned singleton worker, with replies correlated by `requestId` so
// concurrent extractions (a user pasting two documents at once) don't collide.
// Mirrors the embedding router's proxy pattern (src/router/embedding-router.ts):
// raw postMessage, no comlink, an injectable factory for tests.

interface PendingExtraction {
  resolve: (text: string) => void
  reject: (err: Error) => void
}

let createWorker: () => Worker = () => new ExtractWorker()
let worker: Worker | null = null
const pending = new Map<string, PendingExtraction>()

function handleMessage(event: MessageEvent<WorkerOutboundMessage>): void {
  const msg = event.data
  const entry = pending.get(msg.requestId)
  if (!entry) return
  pending.delete(msg.requestId)
  if (msg.type === 'extract:result') {
    entry.resolve(msg.text)
  } else if (msg.type === 'extract:error') {
    // Reconstruct the Error so the chip's error text matches the in-worker
    // failure verbatim (the `extracting → error` contract is unchanged).
    const err = new Error(msg.error.message)
    err.name = msg.error.name
    entry.reject(err)
  }
}

function handleError(): void {
  // Terminal worker failure: reject everything in flight and tear down so the
  // next attach respawns (or falls back if construction throws).
  for (const entry of pending.values()) {
    entry.reject(new Error('document extraction worker crashed'))
  }
  pending.clear()
  worker?.terminate()
  worker = null
}

function ensureWorker(): Worker {
  if (worker) return worker
  const w = createWorker()
  w.addEventListener('message', handleMessage as EventListener)
  w.addEventListener('error', handleError)
  worker = w
  return w
}

async function extractOfficeViaWorker(blob: Blob, mime: WorkerDocumentMime): Promise<string> {
  const buffer = await blob.arrayBuffer()
  let w: Worker
  try {
    w = ensureWorker()
  } catch {
    // No Worker support (locked-down / ancient env) — run on the main thread so
    // behavior stays correct (just janky in this rare case).
    return mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      ? extractDocxBuffer(buffer)
      : extractXlsxBuffer(buffer)
  }
  const requestId = crypto.randomUUID()
  return new Promise<string>((resolve, reject) => {
    pending.set(requestId, { resolve, reject })
    const msg: WorkerInboundMessage = { type: 'extract', requestId, mime, buffer }
    // Transfer (not clone) the bytes — zero-copy, so the only main-thread cost
    // is the postMessage dispatch.
    w.postMessage(msg, [buffer])
  })
}

/** Test seam: swap the worker factory (e.g. for a fake Worker). Passing `null`
 *  restores the default `?worker` import. Tears down any live worker and
 *  rejects in-flight requests so each test starts clean. */
export function setExtractWorkerFactory(factory: (() => Worker) | null): void {
  worker?.terminate()
  worker = null
  for (const entry of pending.values()) {
    entry.reject(new Error('extraction worker factory reset'))
  }
  pending.clear()
  createWorker = factory ?? (() => new ExtractWorker())
}

export async function extractDocumentText(blob: Blob, mime: DocumentMime): Promise<string> {
  switch (mime) {
    case 'application/pdf':
      return extractPdf(blob)
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return extractOfficeViaWorker(blob, mime)
    case 'text/html':
      return extractHtml(await blob.text())
    case 'text/markdown':
    case 'text/plain':
    case 'text/csv':
      return (await blob.text()).trim()
  }
}
