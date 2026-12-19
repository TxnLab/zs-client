import { describe, expect, it, vi } from 'vitest'

import type {
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from '../../chat/worker/extract-protocol.ts'
import {
  createFolderExtractor,
  docxBackend,
  ExtractorUnavailable,
  FOLDER_EXTRACT_TIMEOUT_MS,
  InFlight,
  NestedWorker,
  Stopped,
  WORKER_START_MS,
  workerStarted,
  type ExtractionBackend,
  type ExtractionBackends,
} from './extract.ts'

function backend(run: ExtractionBackend['run']): ExtractionBackend & { kills: number } {
  const b = {
    kills: 0,
    run,
    kill() {
      b.kills++
    },
  }
  return b
}

function backends(over: Partial<ExtractionBackends> = {}) {
  const ok = () => backend(async () => ({ text: 'text' }))
  const all = { pdf: ok(), docx: ok(), html: ok(), ...over }
  return all as ExtractionBackends & Record<keyof ExtractionBackends, { kills: number }>
}

const bytes = () => new ArrayBuffer(4)

describe('createFolderExtractor', () => {
  it('passes the text and any title through, by kind', async () => {
    const b = backends({
      html: backend(async () => ({ text: 'page text', title: 'Page' })),
      pdf: backend(async () => ({ text: 'pdf text' })),
    })
    const x = createFolderExtractor(b, 1_000)
    expect(await x.extract('html', bytes())).toEqual({ ok: true, text: 'page text', title: 'Page' })
    expect(await x.extract('pdf', bytes())).toEqual({ ok: true, text: 'pdf text' })
  })

  it.each([
    ['empty', ''],
    ['whitespace', ' \n\t   '],
    ['punctuation and marks', '— . , ; • \f'],
  ])('calls a document with no letters or digits "notext" (%s)', async (_label, text) => {
    const x = createFolderExtractor(backends({ pdf: backend(async () => ({ text })) }), 1_000)
    expect(await x.extract('pdf', bytes())).toEqual({ ok: false, reason: 'notext' })
  })

  it.each([
    ['a digit', ' 7 '],
    ['a non-Latin letter', ' 東 '],
  ])('keeps a document with %s', async (_label, text) => {
    const x = createFolderExtractor(backends({ pdf: backend(async () => ({ text })) }), 1_000)
    expect(await x.extract('pdf', bytes())).toEqual({ ok: true, text })
  })

  it("says a failure is one, and leaves the backend's worker for the next file", async () => {
    const pdf = backend(async () => {
      throw new Error('Invalid PDF structure')
    })
    const x = createFolderExtractor(backends({ pdf }), 1_000)
    expect(await x.extract('pdf', bytes())).toEqual({ ok: false, reason: 'failed' })
    expect(pdf.kills).toBe(0)
  })

  it('stops a document past its time budget, and stops its worker', async () => {
    vi.useFakeTimers()
    try {
      const docx = backend(() => new Promise(() => {}))
      const x = createFolderExtractor(backends({ docx }))
      const out = x.extract('docx', bytes())
      await vi.advanceTimersByTimeAsync(FOLDER_EXTRACT_TIMEOUT_MS - 1)
      expect(docx.kills).toBe(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(await out).toEqual({ ok: false, reason: 'timeout' })
      expect(docx.kills).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('has a 20 s budget', () => {
    expect(FOLDER_EXTRACT_TIMEOUT_MS).toBe(20_000)
  })

  it('stops every backend on dispose', () => {
    const b = backends()
    createFolderExtractor(b, 1_000).dispose()
    expect([b.pdf.kills, b.docx.kills, b.html.kills]).toEqual([1, 1, 1])
  })
})

describe('InFlight', () => {
  it('settles each tracked extraction with its own outcome', async () => {
    const f = new InFlight()
    await expect(f.track(async () => 'a')).resolves.toBe('a')
    await expect(
      f.track(async () => {
        throw new Error('bad')
      }),
    ).rejects.toThrow('bad')
  })

  it('fails everything still in flight at once, and nothing already settled', async () => {
    const f = new InFlight()
    const done = f.track(async () => 'done')
    await done
    const a = f.track(() => new Promise(() => {}))
    const b = f.track(() => new Promise(() => {}))
    f.rejectAll(new Error('worker stopped'))
    await expect(a).rejects.toThrow('worker stopped')
    await expect(b).rejects.toThrow('worker stopped')
    await expect(done).resolves.toBe('done')
    // A later extraction starts clean: the stop is not remembered.
    await expect(f.track(async () => 'c')).resolves.toBe('c')
  })
})

describe("createFolderExtractor: not the document's fault", () => {
  it('throws, rather than recording a failure, when the extractor cannot run here', async () => {
    const pdf = backend(async () => {
      throw new ExtractorUnavailable('chunk failed to load')
    })
    const x = createFolderExtractor(backends({ pdf }), 1_000)
    await expect(x.extract('pdf', bytes())).rejects.toBeInstanceOf(ExtractorUnavailable)
    expect(pdf.kills).toBe(0)
  })

  it("tries once more when another extraction's timeout stopped this one", async () => {
    let calls = 0
    const pdf = backend(async () => {
      if (++calls === 1) throw new Stopped()
      return { text: 'second try' }
    })
    const x = createFolderExtractor(backends({ pdf }), 1_000)
    expect(await x.extract('pdf', bytes())).toEqual({ ok: true, text: 'second try' })
    expect(calls).toBe(2)
  })

  it('calls it failed when stopped twice', async () => {
    const pdf = backend(async () => {
      throw new Stopped()
    })
    const x = createFolderExtractor(backends({ pdf }), 1_000)
    expect(await x.extract('pdf', bytes())).toEqual({ ok: false, reason: 'failed' })
  })

  it('counts a Word document of images alone as having no text', async () => {
    const docx = backend(async () => ({ text: '[image: a harbour]\n\n[image]' }))
    const x = createFolderExtractor(backends({ docx }), 1_000)
    expect(await x.extract('docx', bytes())).toEqual({ ok: false, reason: 'notext' })
    // Only for Word: other kinds' brackets are text.
    const pdf = backend(async () => ({ text: '[image]' }))
    expect(await createFolderExtractor(backends({ pdf }), 1_000).extract('pdf', bytes())).toEqual({
      ok: true,
      text: '[image]',
    })
  })
})

describe('NestedWorker', () => {
  function harness() {
    const made: Array<{ id: number; ended: boolean; crash: () => void }> = []
    let release: (() => void) | null = null
    let failNext: Error | null = null
    const nested = new NestedWorker(
      async (crashed) => {
        if (failNext) {
          const err = failNext
          failNext = null
          throw err
        }
        const w = { id: made.length + 1, ended: false, crash: crashed }
        made.push(w)
        if (release === null) await new Promise<void>((r) => (release = r))
        return w
      },
      (w) => {
        w.ended = true
      },
    )
    return {
      nested,
      made,
      releaseStart: () => {
        const r = release
        release = () => {}
        r?.()
      },
      startImmediately: () => (release = () => {}),
      failNextStart: (err: Error) => (failNext = err),
    }
  }

  it('starts one worker for runs that ask at the same time', async () => {
    const h = harness()
    const a = h.nested.run(async (w) => w.id)
    const b = h.nested.run(async (w) => w.id)
    await Promise.resolve()
    h.releaseStart()
    expect(await Promise.all([a, b])).toEqual([1, 1])
    expect(h.made).toHaveLength(1)
    expect(await h.nested.run(async (w) => w.id)).toBe(1)
  })

  it('ends a worker that a kill caught still starting, and fails its runs as stopped', async () => {
    const h = harness()
    const a = h.nested.run(async (w) => w.id)
    await Promise.resolve()
    h.nested.kill()
    await expect(a).rejects.toBeInstanceOf(Stopped)
    h.releaseStart()
    await new Promise((r) => setTimeout(r, 0))
    expect(h.made[0].ended).toBe(true)
    // The next run starts a fresh one.
    expect(await h.nested.run(async (w) => w.id)).toBe(2)
    expect(h.made[1].ended).toBe(false)
  })

  it('fails the runs on a worker that crashed, and starts a new one after', async () => {
    const h = harness()
    h.startImmediately()
    let hold!: () => void
    const a = h.nested.run((w) => new Promise((r) => (hold = () => r(w.id))))
    await new Promise((r) => setTimeout(r, 0))
    h.made[0].crash()
    const err = await a.catch((e: unknown) => e)
    expect(err).toMatchObject({ message: 'extraction worker crashed' })
    // A crash is the document's to answer for, not a stop to retry.
    expect(err).not.toBeInstanceOf(Stopped)
    hold()
    expect(h.made[0].ended).toBe(true)
    expect(await h.nested.run(async (w) => w.id)).toBe(2)
  })

  it('ignores a crash report from a worker it already replaced', async () => {
    const h = harness()
    h.startImmediately()
    await h.nested.run(async () => 0)
    const old = h.made[0]
    h.nested.kill()
    await h.nested.run(async () => 0)
    let hold!: () => void
    const b = h.nested.run((w) => new Promise((r) => (hold = () => r(w.id))))
    await new Promise((r) => setTimeout(r, 0))
    old.crash()
    hold()
    expect(await b).toBe(2)
    expect(h.made[1].ended).toBe(false)
  })

  it('reports a start that failed as unavailable, and tries again next time', async () => {
    const h = harness()
    h.startImmediately()
    h.failNextStart(new Error('chunk 404'))
    await expect(h.nested.run(async () => 0)).rejects.toBeInstanceOf(ExtractorUnavailable)
    expect(await h.nested.run(async (w) => w.id)).toBe(1)
  })
})

/** A Worker whose answers the test scripts. */
class FakeWorker extends EventTarget {
  sent: WorkerInboundMessage[] = []
  terminated = false
  constructor(
    private readonly answer: (msg: WorkerInboundMessage) => WorkerOutboundMessage | 'crash' | null,
  ) {
    super()
  }
  postMessage(msg: WorkerInboundMessage, transfer?: Transferable[]) {
    expect(transfer).toBeUndefined()
    this.sent.push(msg)
    queueMicrotask(() => {
      const out = this.answer(msg)
      if (out === 'crash') this.dispatchEvent(new Event('error'))
      else if (out) this.dispatchEvent(new MessageEvent('message', { data: out }))
    })
  }
  terminate() {
    this.terminated = true
  }
}

const docxAnswers = (msg: WorkerInboundMessage): WorkerOutboundMessage | 'crash' | null => {
  if (msg.type === 'ping') return { type: 'pong', requestId: msg.requestId }
  const text = new TextDecoder().decode(msg.buffer)
  if (text === 'CRASH') return 'crash'
  if (text === 'BAD') {
    return {
      type: 'extract:error',
      requestId: msg.requestId,
      error: { name: 'Error', message: 'bad zip' },
    }
  }
  return { type: 'extract:result', requestId: msg.requestId, text: `text of ${text}` }
}

const enc = (t: string) => new TextEncoder().encode(t).buffer as ArrayBuffer

describe('docxBackend', () => {
  it('pings a new worker before its first document, and starts only one for parallel reads', async () => {
    const workers: FakeWorker[] = []
    const b = docxBackend(async () => {
      const w = new FakeWorker(docxAnswers)
      workers.push(w)
      return w as unknown as Worker
    })
    const out = await Promise.all([b.run(enc('a')), b.run(enc('b'))])
    expect(out).toEqual([{ text: 'text of a' }, { text: 'text of b' }])
    expect(workers).toHaveLength(1)
    expect(workers[0].sent.map((m) => m.type)).toEqual(['ping', 'extract', 'extract'])
  })

  it('keeps the bytes it was given, so a retry can send them again', async () => {
    const b = docxBackend(async () => new FakeWorker(docxAnswers) as unknown as Worker)
    const bytes = enc('kept')
    await b.run(bytes)
    expect(bytes.byteLength).toBe(4)
  })

  it("rejects a document the worker couldn't read, and keeps the worker", async () => {
    const workers: FakeWorker[] = []
    const b = docxBackend(async () => {
      const w = new FakeWorker(docxAnswers)
      workers.push(w)
      return w as unknown as Worker
    })
    await expect(b.run(enc('BAD'))).rejects.toThrow('bad zip')
    await expect(b.run(enc('ok'))).resolves.toEqual({ text: 'text of ok' })
    expect(workers).toHaveLength(1)
  })

  it('fails the documents on a crashed worker, not as unavailable, and starts a new one', async () => {
    const workers: FakeWorker[] = []
    const b = docxBackend(async () => {
      const w = new FakeWorker(docxAnswers)
      workers.push(w)
      return w as unknown as Worker
    })
    const err = await b.run(enc('CRASH')).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(ExtractorUnavailable)
    expect(workers[0].terminated).toBe(true)
    await expect(b.run(enc('next'))).resolves.toEqual({ text: 'text of next' })
    expect(workers).toHaveLength(2)
  })

  it('is unavailable when the worker errors before it ever answers', async () => {
    const w = new FakeWorker(() => 'crash')
    const b = docxBackend(async () => w as unknown as Worker)
    await expect(b.run(enc('a'))).rejects.toBeInstanceOf(ExtractorUnavailable)
    expect(w.terminated).toBe(true)
  })

  it('is unavailable when the worker cannot be made', async () => {
    const b = docxBackend(async () => {
      throw new Error('Failed to fetch dynamically imported module')
    })
    await expect(b.run(enc('a'))).rejects.toBeInstanceOf(ExtractorUnavailable)
  })

  it('terminates its worker on kill, and fails what was in flight as stopped', async () => {
    const w = new FakeWorker((m) =>
      m.type === 'ping' ? { type: 'pong', requestId: m.requestId } : null,
    )
    const b = docxBackend(async () => w as unknown as Worker)
    const pending = b.run(enc('slow'))
    await new Promise((r) => setTimeout(r, 0))
    b.kill()
    await expect(pending).rejects.toBeInstanceOf(Stopped)
    expect(w.terminated).toBe(true)
  })
})

describe('workerStarted', () => {
  it('resolves on the first message, and fails as unavailable on an error or silence', async () => {
    const talks = new FakeWorker((m) => ({ type: 'pong', requestId: m.requestId }))
    await expect(
      workerStarted(talks as unknown as Worker, () =>
        talks.postMessage({ type: 'ping', requestId: 'p' }),
      ),
    ).resolves.toBeUndefined()

    const dies = new EventTarget()
    const dying = workerStarted(dies as unknown as Worker)
    dies.dispatchEvent(new Event('error'))
    await expect(dying).rejects.toBeInstanceOf(ExtractorUnavailable)

    vi.useFakeTimers()
    try {
      const silent = workerStarted(new EventTarget() as unknown as Worker)
      const settled = silent.catch((e: unknown) => e)
      await vi.advanceTimersByTimeAsync(WORKER_START_MS)
      expect(await settled).toBeInstanceOf(ExtractorUnavailable)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('createFolderExtractor: more pins', () => {
  it("retries only a stop: any other failure is the document's, tried once", async () => {
    let calls = 0
    const pdf = backend(async () => {
      calls++
      throw new Error('Invalid PDF structure')
    })
    const x = createFolderExtractor(backends({ pdf }), 1_000)
    expect(await x.extract('pdf', bytes())).toEqual({ ok: false, reason: 'failed' })
    expect(calls).toBe(1)
  })

  it('leaves no timer behind once a document is extracted', async () => {
    vi.useFakeTimers()
    try {
      const x = createFolderExtractor(backends())
      await x.extract('pdf', bytes())
      await x.extract('docx', bytes()).catch(() => {})
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads HTML with the real backend, decoding UTF-8', async () => {
    const x = createFolderExtractor()
    const html = new TextEncoder().encode('<title>Menu</title><p>café</p>').buffer as ArrayBuffer
    expect(await x.extract('html', html)).toEqual({ ok: true, text: 'café', title: 'Menu' })
    x.dispose()
  })

  it('counts a Word document of images with odd alt texts as having no text', async () => {
    // As plainDocxMarkdown writes them: one line, no brackets inside.
    const docx = backend(async () => ({ text: '[image: line one line two]\n\n[image: ab c]' }))
    const x = createFolderExtractor(backends({ docx }), 1_000)
    expect(await x.extract('docx', bytes())).toEqual({ ok: false, reason: 'notext' })
  })
})

describe('NestedWorker: a start that failed after a stop', () => {
  it('does not clear the start that replaced it', async () => {
    const starts: Array<{ resolve: (v: number) => void; reject: (e: Error) => void }> = []
    const ended: number[] = []
    const nested = new NestedWorker<number>(
      () => new Promise((resolve, reject) => starts.push({ resolve, reject })),
      (w) => ended.push(w),
    )
    const a = nested.run(async (w) => w)
    await Promise.resolve()
    nested.kill()
    await expect(a).rejects.toBeInstanceOf(Stopped)
    const b = nested.run(async (w) => w)
    await Promise.resolve()
    // The first start fails only now, after the second began.
    starts[0].reject(new Error('late failure'))
    await new Promise((r) => setTimeout(r, 0))
    starts[1].resolve(2)
    expect(await b).toBe(2)
    // Still the second worker: no third was started.
    expect(await nested.run(async (w) => w)).toBe(2)
    expect(starts).toHaveLength(2)
    nested.kill()
    await new Promise((r) => setTimeout(r, 0))
    expect(ended).toEqual([2])
  })
})

describe('the image placeholder, as only plainDocxMarkdown writes it', () => {
  it("leaves a Word document's own text that merely looks like one across a line break", async () => {
    const docx = backend(async () => ({ text: '[image: a\nb]' }))
    const x = createFolderExtractor(backends({ docx }), 1_000)
    expect(await x.extract('docx', bytes())).toEqual({ ok: true, text: '[image: a\nb]' })
  })
})
