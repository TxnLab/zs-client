import { afterEach, describe, expect, it, vi } from 'vitest'
import { extractDocumentText, setExtractWorkerFactory } from './extract-document'
import type { WorkerExtractMessage, WorkerOutboundMessage } from './worker/extract-protocol'

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' as const
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' as const

// A fake Worker that speaks the extract protocol: it decodes the transferred
// buffer and replies via the `message` listener, asynchronously like a real
// worker. `respond` lets each test shape the reply (result vs error).
class FakeWorker {
  postedTransfers: Transferable[][] = []
  private messageListeners: ((e: MessageEvent<WorkerOutboundMessage>) => void)[] = []

  constructor(
    private respond: (msg: WorkerExtractMessage, text: string) => WorkerOutboundMessage,
  ) {}

  addEventListener(type: string, cb: EventListener): void {
    if (type === 'message') {
      this.messageListeners.push(cb as (e: MessageEvent<WorkerOutboundMessage>) => void)
    }
  }
  removeEventListener(): void {}
  terminate(): void {}

  postMessage(msg: WorkerExtractMessage, transfer?: Transferable[]): void {
    this.postedTransfers.push(transfer ?? [])
    const text = new TextDecoder().decode(msg.buffer)
    queueMicrotask(() => {
      const out = this.respond(msg, text)
      for (const cb of this.messageListeners) {
        cb({ data: out } as MessageEvent<WorkerOutboundMessage>)
      }
    })
  }
}

function blob(content: string, type: string): Blob {
  return new Blob([content], { type })
}

afterEach(() => {
  setExtractWorkerFactory(null)
})

describe('extractDocumentText — DOCX/XLSX worker proxy', () => {
  it('routes DOCX/XLSX through the worker and resolves with its text', async () => {
    let fake: FakeWorker | null = null
    setExtractWorkerFactory(() => {
      // Echo "<mime-tag>: <decoded content>" so we can assert the right branch.
      fake = new FakeWorker((msg, text) => ({
        type: 'extract:result',
        requestId: msg.requestId,
        text: `${msg.mime === DOCX ? 'docx' : 'xlsx'}:${text}`,
      }))
      return fake as unknown as Worker
    })

    expect(await extractDocumentText(blob('hello', DOCX), DOCX)).toBe('docx:hello')
    expect(await extractDocumentText(blob('grid', XLSX), XLSX)).toBe('xlsx:grid')
    // Bytes were transferred, not cloned (one transferable per call).
    expect(fake!.postedTransfers.every((t) => t.length === 1)).toBe(true)
  })

  it('rejects with the worker error message/name preserved (chip contract)', async () => {
    setExtractWorkerFactory(
      () =>
        new FakeWorker((msg) => ({
          type: 'extract:error',
          requestId: msg.requestId,
          error: { name: 'ZipError', message: 'corrupt archive' },
        })) as unknown as Worker,
    )

    await expect(extractDocumentText(blob('bad', XLSX), XLSX)).rejects.toThrowError(
      'corrupt archive',
    )
  })

  it('correlates concurrent in-flight extractions by requestId (no crosstalk)', async () => {
    // Reply on a delay that inverts arrival order: the second request resolves
    // first. Correct correlation means each call still gets its own payload.
    let n = 0
    setExtractWorkerFactory(() => {
      const fake = new FakeWorker((msg, text) => ({
        type: 'extract:result',
        requestId: msg.requestId,
        text: `out:${text}`,
      }))
      // Override postMessage to vary the reply delay per call.
      const orig = fake.postMessage.bind(fake)
      fake.postMessage = (msg: WorkerExtractMessage, transfer?: Transferable[]) => {
        const delay = n++ === 0 ? 20 : 1
        setTimeout(() => orig(msg, transfer), delay)
      }
      return fake as unknown as Worker
    })

    const [a, b] = await Promise.all([
      extractDocumentText(blob('alpha', DOCX), DOCX),
      extractDocumentText(blob('beta', XLSX), XLSX),
    ])
    expect(a).toBe('out:alpha')
    expect(b).toBe('out:beta')
  })

  it('rejects in-flight requests and tears down the worker when one crashes', async () => {
    const terminate = vi.fn()
    setExtractWorkerFactory(() => {
      const fake = new FakeWorker((msg) => ({
        type: 'extract:result',
        requestId: msg.requestId,
        text: 'never',
      }))
      fake.terminate = terminate
      // Swallow the reply and instead fire an `error` event to simulate a crash.
      let errorCb: EventListener | null = null
      const addEventListener = fake.addEventListener.bind(fake)
      fake.addEventListener = (type: string, cb: EventListener) => {
        if (type === 'error') errorCb = cb
        else addEventListener(type, cb)
      }
      fake.postMessage = () => {
        queueMicrotask(() => errorCb?.(new Event('error')))
      }
      return fake as unknown as Worker
    })

    await expect(extractDocumentText(blob('x', DOCX), DOCX)).rejects.toThrow(/crashed/)
    expect(terminate).toHaveBeenCalled()
  })
})
