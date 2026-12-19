// Documents in the local folder (PDF, Word, HTML) as text, from inside the
// folder worker (or the page, when the engine runs in-process). Each type goes
// through the same extraction a chat attachment does, so a document reads the
// same whichever way it reached the model:
//
// - PDF: pdf.js, parsing in its own nested worker as it does on the page, and
//   the shared text assembly (src/chat/extract-pdf-text.ts). The port is ours,
//   handed to pdf.js per document (`getDocument({ worker })`) rather than set
//   globally: `GlobalWorkerOptions` is shared with the attachment path when
//   this runs on the page. (pdf.js's default route reads `window.location`,
//   which throws in a worker and silently falls back to parsing in-thread.)
// - DOCX: a nested instance of the attachment path's own extraction worker
//   (src/chat/worker/extract.worker.ts), running `extractDocxBuffer`.
// - HTML: `htmlToText` (src/chat/extract-html.ts), in-thread: there is no DOM
//   here, and the parse is linear in a file the walk already capped.
//
// The nested workers are what make the time budget real: on a timeout (or a
// crash, say a zip bomb that exhausts memory) the worker is terminated, the
// file is skipped with its reason, and the next file gets a fresh worker.

import { htmlToText } from '../../chat/extract-html.ts'
import { pdfText } from '../../chat/extract-pdf-text.ts'
import type {
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from '../../chat/worker/extract-protocol.ts'

export type DocumentKind = 'pdf' | 'docx' | 'html'

/** Measured: 243 real PDFs extracted in at most 392 ms each (217 pages); this is headroom, not a target. */
export const FOLDER_EXTRACT_TIMEOUT_MS = 20_000

export type Extracted =
  | { ok: true; text: string; title?: string }
  /**
   * `notext`: nothing a search could match (a scanned PDF: we don't OCR).
   * `failed`: the extractor couldn't read it. `timeout`: past the budget.
   */
  | { ok: false; reason: 'notext' | 'failed' | 'timeout' }

export interface DocumentExtractor {
  extract(kind: DocumentKind, bytes: ArrayBuffer): Promise<Extracted>
  /** Terminate the nested workers; the next extract starts fresh ones. */
  dispose(): void
}

/**
 * One document type's extraction. `kill` fails everything in flight and frees
 * its worker; a backend whose worker dies does the same by itself.
 */
export interface ExtractionBackend {
  run(bytes: ArrayBuffer): Promise<{ text: string; title?: string }>
  kill(): void
}

export type ExtractionBackends = Readonly<Record<DocumentKind, ExtractionBackend>>

/**
 * The extractor itself can't run here: a chunk that won't load (a stale tab
 * after a deploy), no Worker, a worker whose script never started. Not the
 * document's fault, so it is never recorded against one: it fails the index
 * run (the loaded index stays) or the read, and the next attempt tries again.
 */
export class ExtractorUnavailable extends Error {
  override name = 'ExtractorUnavailable'
}

/** Ended by a kill (another extraction's timeout, or dispose), not by this document. */
export class Stopped extends Error {
  override name = 'Stopped'
}

// A Word document's images read as `[image]` / `[image: alt]` (extract-office.ts):
// one holding nothing else has no text to search.
const IMAGE_PLACEHOLDER = /\[image(?:: [^\]\n]*)?\]/g

/** A letter or a digit anywhere: a scan's stray whitespace is not text. */
function hasText(kind: DocumentKind, text: string): boolean {
  return /[\p{L}\p{N}]/u.test(kind === 'docx' ? text.replace(IMAGE_PLACEHOLDER, '') : text)
}

class Timeout extends Error {}

export function createFolderExtractor(
  backends: ExtractionBackends = defaultBackends(),
  timeoutMs = FOLDER_EXTRACT_TIMEOUT_MS,
): DocumentExtractor {
  return {
    async extract(kind, bytes) {
      const backend = backends[kind]
      // Stopped by another extraction's timeout on the same worker: this one
      // did nothing wrong, so it gets one more go on a fresh worker.
      const attempt = () =>
        backend.run(bytes).catch((err: unknown) => {
          if (err instanceof Stopped) return backend.run(bytes)
          throw err
        })
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Timeout()), timeoutMs)
      })
      try {
        const out = await Promise.race([attempt(), deadline])
        if (!hasText(kind, out.text)) return { ok: false, reason: 'notext' }
        return out.title
          ? { ok: true, text: out.text, title: out.title }
          : { ok: true, text: out.text }
      } catch (err) {
        if (err instanceof ExtractorUnavailable) throw err
        if (!(err instanceof Timeout)) return { ok: false, reason: 'failed' }
        // Still parsing, or hung: stop it, so the next file gets a fresh worker.
        backend.kill()
        return { ok: false, reason: 'timeout' }
      } finally {
        clearTimeout(timer)
      }
    },
    dispose() {
      for (const backend of Object.values(backends)) backend.kill()
    },
  }
}

// ─── Nested workers ─────────────────────────────────────────────────

/**
 * What is in flight on one nested worker, so a kill (or the worker dying)
 * settles every extraction on it now rather than at its deadline. Reads can
 * run several at once (the model reads files in parallel).
 */
export class InFlight {
  private readonly rejects = new Set<(err: Error) => void>()

  track<T>(work: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.rejects.add(reject)
      work()
        .then(resolve, reject)
        .finally(() => this.rejects.delete(reject))
    })
  }

  rejectAll(err: Error): void {
    for (const reject of this.rejects) reject(err)
    this.rejects.clear()
  }
}

/** How long a nested worker has to show its script is running. */
export const WORKER_START_MS = 15_000

/**
 * One nested worker, started once however many extractions ask at the same
 * time, and never left running unowned: a stop while it is still starting
 * ends it as soon as it has started. `start` gets `crashed`, to call if the
 * worker dies later (the extractions on it fail, the next one starts afresh).
 */
export class NestedWorker<T> {
  private starting: Promise<T> | null = null
  private generation = 0
  private readonly inFlight = new InFlight()

  constructor(
    private readonly start: (crashed: () => void) => Promise<T>,
    private readonly end: (worker: T) => void,
  ) {}

  run<R>(work: (worker: T) => Promise<R>): Promise<R> {
    return this.inFlight.track(async () => {
      const generation = this.generation
      const worker = await this.ensure()
      if (generation !== this.generation) throw new Stopped('stopped while starting')
      return work(worker)
    })
  }

  private ensure(): Promise<T> {
    if (!this.starting) {
      const generation = this.generation
      const started = this.start(() => {
        if (generation === this.generation) this.stop(new Error('extraction worker crashed'))
      }).catch((err: unknown) => {
        if (this.starting === started) this.starting = null
        throw err instanceof ExtractorUnavailable
          ? err
          : new ExtractorUnavailable('document extraction could not start', { cause: err })
      })
      this.starting = started
    }
    return this.starting
  }

  /** Fail what is in flight with `err`, and end the worker (now, or once started). */
  stop(err: Error): void {
    this.generation++
    this.inFlight.rejectAll(err)
    const started = this.starting
    this.starting = null
    started?.then(this.end, () => {})
  }

  kill(): void {
    this.stop(new Stopped('extraction worker stopped'))
  }
}

/**
 * Resolves on the worker's first message (`ping`, if given, asks for one),
 * and fails as unavailable on an error first, or on silence.
 */
export function workerStarted(
  worker: Worker,
  ping?: () => void,
  timeoutMs = WORKER_START_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (err?: Error) => {
      clearTimeout(timer)
      worker.removeEventListener('message', onMessage)
      worker.removeEventListener('error', onError)
      if (err) reject(err)
      else resolve()
    }
    const onMessage = () => done()
    const onError = () => done(new ExtractorUnavailable('extraction worker failed to load'))
    const timer = setTimeout(
      () => done(new ExtractorUnavailable('extraction worker did not start')),
      timeoutMs,
    )
    worker.addEventListener('message', onMessage)
    worker.addEventListener('error', onError)
    ping?.()
  })
}

// ─── The real backends ──────────────────────────────────────────────

function defaultBackends(): ExtractionBackends {
  return { pdf: pdfBackend(), docx: docxBackend(), html: htmlBackend() }
}

function pdfBackend(): ExtractionBackend {
  const nested = new NestedWorker(
    async (crashed) => {
      const pdfjs = await import('pdfjs-dist')
      const url = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default
      const port = new Worker(url, { type: 'module' })
      try {
        // pdf.js's worker says `ready` once its script runs.
        await workerStarted(port)
      } catch (err) {
        port.terminate()
        throw err
      }
      port.addEventListener('error', crashed)
      return { pdfjs, port, worker: pdfjs.PDFWorker.create({ port }) }
    },
    ({ port, worker }) => {
      worker.destroy()
      port.terminate()
    },
  )
  return {
    run: (bytes) =>
      nested.run(async ({ pdfjs, worker }) => {
        // A copy: pdf.js may take the buffer over, and a retry needs it.
        const task = pdfjs.getDocument({ data: new Uint8Array(bytes.slice(0)), worker })
        try {
          return { text: await pdfText(await task.promise) }
        } finally {
          // Not awaited: after a kill the port is gone and nothing would answer.
          void task.destroy().catch(() => {})
        }
      }),
    kill: () => nested.kill(),
  }
}

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

/** `makeWorker`: a test seam; the attachment path's own extraction worker otherwise. */
export function docxBackend(
  makeWorker: () => Promise<Worker> = async () => {
    const { default: ExtractWorker } = await import('../../chat/worker/extract.worker.ts?worker')
    return new ExtractWorker()
  },
): ExtractionBackend {
  const nested = new NestedWorker(
    async (crashed) => {
      const w = await makeWorker()
      try {
        const ping: WorkerInboundMessage = { type: 'ping', requestId: crypto.randomUUID() }
        await workerStarted(w, () => w.postMessage(ping))
      } catch (err) {
        w.terminate()
        throw err
      }
      w.addEventListener('error', crashed)
      return w
    },
    (w) => w.terminate(),
  )
  return {
    run: (bytes) =>
      nested.run(async (w) => {
        const requestId = crypto.randomUUID()
        const text = await new Promise<string>((resolve, reject) => {
          const onMessage = (e: MessageEvent<WorkerOutboundMessage>) => {
            if (e.data?.requestId !== requestId) return
            w.removeEventListener('message', onMessage as EventListener)
            if (e.data.type === 'extract:result') resolve(e.data.text)
            else if (e.data.type === 'extract:error') reject(new Error(e.data.error.message))
          }
          w.addEventListener('message', onMessage as EventListener)
          // Copied, not transferred: a retry after a stop needs the bytes.
          const msg: WorkerInboundMessage = {
            type: 'extract',
            requestId,
            mime: DOCX_MIME,
            buffer: bytes,
          }
          w.postMessage(msg)
        })
        return { text }
      }),
    kill: () => nested.kill(),
  }
}

/**
 * In-thread: parse5 is synchronous, so this can't be preempted and holds the
 * folder worker (not the page) for the parse; the walk's 5 MiB cap bounds it.
 * Decoded as UTF-8, like the attachment path's `blob.text()`.
 */
function htmlBackend(): ExtractionBackend {
  return {
    run: (bytes) => htmlToText(new TextDecoder().decode(bytes)),
    kill() {},
  }
}
