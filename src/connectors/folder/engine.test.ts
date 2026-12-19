import { afterEach, describe, expect, it } from 'vitest'

import { createFakeFs } from '../../persistence/mirror/test-helpers.ts'
import { LocalFolderEngine, NOT_LOADED, PROGRESS_INTERVAL_MS } from './engine-core.ts'
import {
  createFolderEngine,
  setFolderWorkerFactory,
  type FolderWorkerReply,
  type FolderWorkerRequest,
} from './engine.ts'
import type { DocumentExtractor } from './extract.ts'
import type { FolderDirectory } from './walk.ts'

/** A Worker whose replies the test scripts, to pin the proxy's error mapping. */
class ScriptedWorker extends EventTarget {
  sent: FolderWorkerRequest[] = []
  constructor(private readonly reply: (req: FolderWorkerRequest) => FolderWorkerReply | 'crash') {
    super()
  }
  postMessage(req: FolderWorkerRequest) {
    this.sent.push(req)
    queueMicrotask(() => {
      const out = this.reply(req)
      if (out === 'crash') this.dispatchEvent(new Event('error'))
      else this.dispatchEvent(new MessageEvent('message', { data: out }))
    })
  }
  terminate() {}
}

afterEach(() => setFolderWorkerFactory(null))

describe('notes engine proxy', () => {
  it('keeps a DOMException name across the worker boundary', async () => {
    setFolderWorkerFactory(
      () =>
        new ScriptedWorker((req) => ({
          type: 'zs-folder-engine',
          requestId: req.requestId,
          ok: false,
          name: 'NotAllowedError',
          message: 'permission lapsed',
        })) as unknown as Worker,
    )
    const err = await createFolderEngine()
      .read('a.md')
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DOMException)
    expect((err as DOMException).name).toBe('NotAllowedError')
  })

  it('reports a lost index by name, so the controller can reload it', async () => {
    setFolderWorkerFactory(
      () =>
        new ScriptedWorker((req) => ({
          type: 'zs-folder-engine',
          requestId: req.requestId,
          ok: false,
          name: NOT_LOADED,
          message: 'folder index not loaded',
        })) as unknown as Worker,
    )
    const err = await createFolderEngine()
      .search('x')
      .catch((e: unknown) => e)
    expect((err as Error).name).toBe(NOT_LOADED)
  })

  it('rejects in-flight calls when the worker crashes', async () => {
    setFolderWorkerFactory(() => new ScriptedWorker(() => 'crash') as unknown as Worker)
    await expect(createFolderEngine().search('x')).rejects.toThrow('crashed')
  })

  // A worker whose script never loads (a stale tab after a deploy) errors
  // after construction; respawning it every call would fail every call.
  it('falls back in-process when the worker dies before ever answering', async () => {
    let spawned = 0
    setFolderWorkerFactory(() => {
      spawned++
      return new ScriptedWorker(() => 'crash') as unknown as Worker
    })
    const engine = createFolderEngine()
    await expect(engine.isLoaded()).rejects.toThrow('crashed')
    await expect(engine.isLoaded()).resolves.toBe(false)
    await expect(engine.isLoaded()).resolves.toBe(false)
    expect(spawned).toBe(1)
  })

  it('respawns a worker that had been answering', async () => {
    let spawned = 0
    let calls = 0
    setFolderWorkerFactory(() => {
      spawned++
      return new ScriptedWorker((req) =>
        ++calls === 2
          ? 'crash'
          : { type: 'zs-folder-engine', requestId: req.requestId, ok: true, result: true },
      ) as unknown as Worker
    })
    const engine = createFolderEngine()
    await expect(engine.isLoaded()).resolves.toBe(true)
    await expect(engine.isLoaded()).rejects.toThrow('crashed')
    await expect(engine.isLoaded()).resolves.toBe(true)
    expect(spawned).toBe(2)
  })

  it('runs in-process when a Worker cannot be constructed', async () => {
    setFolderWorkerFactory(() => {
      throw new Error('no workers here')
    })
    const fs = createFakeFs('Vault')
    fs.write('a.md', '# Alpha\nthe zeppelin note')
    const engine = createFolderEngine()
    const res = await engine.index(fs.root as unknown as FolderDirectory, 'full')
    expect(res.report.notes).toBe(1)
    expect(res.json).not.toBeNull()
    expect(await engine.search('zeppelin')).toContain('path: a.md')
  })
})

describe('indexing progress', () => {
  it('routes progress to the index call and resolves on the reply', async () => {
    let worker: ScriptedWorker | null = null
    setFolderWorkerFactory(() => {
      worker = new ScriptedWorker((req) => {
        // Progress first, on the same request id, then the reply.
        worker!.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'zs-folder-engine',
              requestId: req.requestId,
              progress: { done: 1, total: 2 },
            },
          }),
        )
        return { type: 'zs-folder-engine', requestId: req.requestId, ok: true, result: 'built' }
      })
      return worker as unknown as Worker
    })
    const seen: Array<[number, number]> = []
    const fs = createFakeFs('Vault')
    const res = await createFolderEngine().index(
      fs.root as unknown as FolderDirectory,
      'full',
      (done, total) => seen.push([done, total]),
    )
    expect(res).toBe('built')
    expect(seen).toEqual([[1, 2]])
  })

  async function progressWith(clock: () => number): Promise<number[]> {
    const fs = createFakeFs('Vault')
    for (let i = 0; i < 6; i++) fs.write(`n${i}.md`, `note ${i}`)
    const seen: number[] = []
    await new LocalFolderEngine(clock).index(fs.root as unknown as FolderDirectory, 'full', (d) =>
      seen.push(d),
    )
    return seen
  }

  it('reports the first file, then no more often than PROGRESS_INTERVAL_MS, and always the last', async () => {
    // A clock that never moves: only the first report and the last.
    expect(await progressWith(() => 0)).toEqual([0, 6])
    // A clock that moves a full interval on every read: every file.
    let t = 0
    expect(await progressWith(() => (t += PROGRESS_INTERVAL_MS))).toEqual([0, 1, 2, 3, 4, 5, 6])
    // One short of it: suppressed.
    let u = 0
    expect(await progressWith(() => (u += 1))).toEqual([0, 6])
    expect(PROGRESS_INTERVAL_MS).toBe(250)
  })
})

describe('extractors', () => {
  function counting() {
    const made: Array<{ disposed: number; calls: number }> = []
    const make = (): DocumentExtractor => {
      const rec = { disposed: 0, calls: 0 }
      made.push(rec)
      return {
        async extract() {
          rec.calls++
          return { ok: true, text: 'document text' }
        },
        dispose() {
          rec.disposed++
        },
      }
    }
    return { made, make }
  }

  it('gives each index run its own extractor and disposes it when the run ends', async () => {
    const { made, make } = counting()
    const fs = createFakeFs('Vault')
    fs.write('a.pdf', 'pdf bytes')
    const engine = new LocalFolderEngine(undefined, make)
    await engine.index(fs.root as unknown as FolderDirectory, 'full')
    await engine.index(fs.root as unknown as FolderDirectory, 'full')
    expect(made).toEqual([
      { disposed: 1, calls: 1 },
      { disposed: 1, calls: 1 },
    ])
  })

  it('disposes an index run whose walk failed', async () => {
    const { made, make } = counting()
    const fs = createFakeFs('Vault')
    fs.unmount()
    const engine = new LocalFolderEngine(undefined, make)
    await expect(engine.index(fs.root as unknown as FolderDirectory, 'full')).rejects.toThrow()
    expect(made.map((m) => m.disposed)).toEqual([1])
  })

  it('reads with one extractor of its own, kept across reads and disposed on clear', async () => {
    const { made, make } = counting()
    const fs = createFakeFs('Vault')
    fs.write('a.pdf', 'pdf bytes')
    const engine = new LocalFolderEngine(undefined, make)
    await engine.index(fs.root as unknown as FolderDirectory, 'full')
    expect((await engine.read('a.pdf')).ok).toBe(true)
    expect((await engine.read('a.pdf')).ok).toBe(true)
    // The index run's, then the reads' one.
    expect(made).toEqual([
      { disposed: 1, calls: 1 },
      { disposed: 0, calls: 2 },
    ])
    await engine.clear()
    expect(made[1].disposed).toBe(1)
    // A later read after a reload gets a fresh one.
    await engine.index(fs.root as unknown as FolderDirectory, 'full')
    await engine.read('a.pdf')
    expect(made).toHaveLength(4)
  })
})
