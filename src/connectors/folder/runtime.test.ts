import { beforeEach, describe, expect, it, vi } from 'vitest'

const { journalMock } = vi.hoisted(() => ({ journalMock: vi.fn() }))
vi.mock('../../diagnostics/journal.ts', () => ({ recordJournalEvent: journalMock }))

import { createFakeFs, type FakeFs } from '../../persistence/mirror/test-helpers.ts'
import type { ConnectorsKey } from '../codec-store.ts'
import { LocalFolderEngine, type FolderEngine } from './engine-core.ts'
import type { DocumentExtractor } from './extract.ts'
import { FolderController, type FolderStore } from './folder.ts'
import { createFolderRuntime, FOLDER_TOOLS } from './runtime.ts'
import type { FolderStats } from './store.ts'

const KEY = { credentialId: 'cred', codec: {} } as unknown as ConnectorsKey
const SECRET_PATH = 'Private/Diagnosis.md'
const SECRET_TEXT = 'the biopsy came back clear'

/** The store without IndexedDB or a codec: the sealing is store.test.ts's business. */
function memoryStore() {
  const db = new Map<string, Map<string, unknown>>()
  const of = (cid: string) => db.get(cid) ?? db.set(cid, new Map()).get(cid)!
  // Mirrors store.ts: a write lands only for the pick it was built for, and
  // never recreates a deleted database.
  const current = (cid: string, gen: string) => db.get(cid)?.get('gen') === gen
  let n = 0
  const store: FolderStore & { rows: typeof of } = {
    rows: of,
    loadFolder: async (cid) => {
      const handle = db.get(cid)?.get('folder') as FileSystemDirectoryHandle | undefined
      return handle ? { handle, gen: (of(cid).get('gen') as string) ?? null } : null
    },
    saveFolder: async (cid, handle) => {
      const gen = `gen-${++n}`
      of(cid).clear()
      of(cid).set('folder', handle)
      of(cid).set('gen', gen)
      return gen
    },
    loadIndex: async (key) => {
      const json = db.get(key.credentialId)?.get('index') as string | undefined
      return json === undefined
        ? null
        : { json, rev: (of(key.credentialId).get('rev') as string) ?? null }
    },
    saveIndex: async (key, json, gen) => {
      if (!current(key.credentialId, gen)) return null
      const rev = `rev-${++n}`
      of(key.credentialId).set('index', json)
      of(key.credentialId).set('rev', rev)
      return { bytes: json.length, rev }
    },
    saveStats: async (key, stats, gen) => {
      if (!current(key.credentialId, gen)) return false
      of(key.credentialId).set('stats', stats)
      return true
    },
    loadStats: async (key) => (db.get(key.credentialId)?.get('stats') as FolderStats) ?? null,
    loadRev: async (cid) => (db.get(cid)?.get('rev') as string) ?? null,
    deleteDb: async (cid) => void db.delete(cid),
  }
  return store
}

function setup(
  opts: { store?: ReturnType<typeof memoryStore>; fs?: FakeFs; engine?: FolderEngine } = {},
) {
  const fs = opts.fs ?? createFakeFs('Vault')
  if (!opts.fs) {
    fs.write('Home.md', '# Home\nWelcome. See [[Garden]].')
    fs.write('Garden.md', '# Tomatoes\nWater the tomatoes every morning.')
    fs.write(SECRET_PATH, `# Results\n${SECRET_TEXT}`)
  }
  const handle = fs.root as unknown as FileSystemDirectoryHandle
  const store = opts.store ?? memoryStore()
  const engine = opts.engine ?? new LocalFolderEngine()
  const spyEngine = {
    load: vi.fn(engine.load.bind(engine)),
    index: vi.fn(engine.index.bind(engine)),
    search: vi.fn(engine.search.bind(engine)),
    read: vi.fn(engine.read.bind(engine)),
    list: vi.fn(engine.list.bind(engine)),
    isLoaded: vi.fn(engine.isLoaded.bind(engine)),
    clear: vi.fn(engine.clear.bind(engine)),
  }
  const notify = vi.fn()
  const permission = vi.fn(async (h: FileSystemDirectoryHandle, request: boolean) => {
    const dir = h as unknown as {
      queryPermission(): Promise<PermissionState>
      requestPermission(): Promise<PermissionState>
    }
    return request ? dir.requestPermission() : dir.queryPermission()
  })
  const controller = new FolderController({
    key: () => KEY,
    engine: spyEngine,
    store,
    permission,
    pick: async () => handle,
    capability: () => ({ supported: true }),
    notify,
  })
  const runtime = createFolderRuntime(controller)
  return { fs, store, engine: spyEngine, controller, runtime, notify, permission }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

async function textOf(
  res: Awaited<ReturnType<ReturnType<typeof createFolderRuntime>['callTool']>>,
) {
  expect(res.ok).toBe(true)
  if (!res.ok) throw new Error('not ok')
  const block = res.value.content[0] as { text: string }
  return { text: block.text, isError: res.value.isError === true }
}

beforeEach(() => journalMock.mockReset())

describe('listing: tools are offered only while the folder is readable', () => {
  it('is disconnected with no folder, and touches nothing', async () => {
    const s = setup()
    expect(await s.runtime.listTools('folder')).toEqual({ ok: false, failure: 'disconnected' })
    expect(await s.runtime.callTool('folder', 'search', { query: 'x' })).toEqual({
      ok: false,
      failure: 'disconnected',
    })
    expect(s.engine.index).not.toHaveBeenCalled()
    expect(s.engine.load).not.toHaveBeenCalled()
  })

  it('offers our two read-only tools once a folder is picked and indexed', async () => {
    const s = setup()
    await s.controller.connect()
    expect(s.notify).toHaveBeenCalledTimes(1)
    const res = await s.runtime.listTools('folder')
    expect(res).toEqual({ ok: true, value: [...FOLDER_TOOLS] })
    for (const t of FOLDER_TOOLS) expect(t.annotations?.readOnlyHint).toBe(true)
  })

  it.each(['prompt', 'denied'] as const)(
    'asks for reconnecting when permission is %s, without walking or reading',
    async (state) => {
      const s = setup()
      await s.controller.connect()
      s.engine.index.mockClear()
      s.fs.setPermission(state)
      s.fs.resetStats()
      expect(await s.runtime.listTools('folder')).toEqual({ ok: false, failure: 'reauthorize' })
      expect(await s.runtime.callTool('folder', 'read', { path: 'Home.md' })).toEqual({
        ok: false,
        failure: 'reauthorize',
      })
      expect(await s.runtime.callTool('folder', 'search', { query: 'home' })).toEqual({
        ok: false,
        failure: 'reauthorize',
      })
      expect(s.fs.stats()).toMatchObject({ reads: 0, stats: 0 })
      expect(s.engine.index).not.toHaveBeenCalled()
      expect(s.controller.view().phase).toBe('needs-permission')
    },
  )

  it('never asks the user for permission on the chat path (that needs a click)', async () => {
    const s = setup()
    await s.controller.connect()
    s.fs.setPermission('prompt')
    await s.runtime.listTools('folder')
    await s.runtime.callTool('folder', 'search', { query: 'x' })
    expect(s.permission.mock.calls.every(([, request]) => request === false)).toBe(true)
  })

  it('comes back after Reconnect, and tells the façade so it re-warms', async () => {
    const s = setup()
    await s.controller.connect()
    s.fs.setPermission('prompt')
    expect(await s.runtime.listTools('folder')).toEqual({ ok: false, failure: 'reauthorize' })
    s.notify.mockClear()
    await s.controller.reconnect()
    expect(s.notify).toHaveBeenCalled()
    expect((await s.runtime.listTools('folder')).ok).toBe(true)
  })

  it('stays refused after a denied Reconnect', async () => {
    const s = setup()
    await s.controller.connect()
    s.fs.setPermission('denied')
    await s.controller.reconnect()
    expect(await s.runtime.listTools('folder')).toEqual({ ok: false, failure: 'reauthorize' })
  })

  it('answers only for the folder vendor', async () => {
    const s = setup()
    await s.controller.connect()
    expect(await s.runtime.listTools('linear')).toEqual({ ok: false, failure: 'disconnected' })
    expect(await s.runtime.callTool('notion', 'read', { path: 'Home.md' })).toEqual({
      ok: false,
      failure: 'disconnected',
    })
  })
})

describe('calls', () => {
  it('searches and reads, following a link by the path the read listed', async () => {
    const s = setup()
    await s.controller.connect()
    const search = await textOf(await s.runtime.callTool('folder', 'search', { query: 'tomatoes' }))
    expect(search.text).toContain('path: Garden.md')
    const home = await textOf(await s.runtime.callTool('folder', 'read', { path: 'Home.md' }))
    expect(home.text).toContain('- [[Garden]] → Garden.md')
    const garden = await textOf(await s.runtime.callTool('folder', 'read', { path: 'Garden.md' }))
    expect(garden.text).toContain('Water the tomatoes')
  })

  // The turn budget's allowance sets how much one read shows (read-window.ts).
  it('shows as much of a long note as the call is allowed', async () => {
    const fs = createFakeFs('Vault')
    fs.write(
      'Long.md',
      Array.from({ length: 3_000 }, (_, i) => `line ${i + 1} of the note`).join('\n'),
    )
    const s = setup({ fs })
    await s.controller.connect()
    const shown = async (maxChars?: number) => {
      const out = await textOf(
        await s.runtime.callTool('folder', 'read', { path: 'Long.md' }, { maxChars }),
      )
      return Number(/\[This is only part of the file: lines 1–(\d+) of 3000/.exec(out.text)![1])
    }
    const today = await shown()
    expect(await shown(12_000)).toBe(today)
    const wide = await shown(40_000)
    expect(wide).toBeGreaterThan(today * 3)
    expect(s.engine.read).toHaveBeenLastCalledWith('Long.md', {}, 39_000)
  })

  it.each([
    ['an unindexed path', { path: 'Elsewhere.md' }],
    ['a traversal', { path: '../Vault/Home.md' }],
    ['a non-string path', { path: ['Home.md'] }],
    ['no path', {}],
  ])('refuses %s without reading any file', async (_label, args) => {
    const s = setup()
    await s.controller.connect()
    s.fs.resetStats()
    const out = await textOf(await s.runtime.callTool('folder', 'read', args))
    expect(out.isError).toBe(true)
    expect(s.fs.stats().reads).toBe(0)
  })

  it('refuses an empty query and a tool that is not ours', async () => {
    const s = setup()
    await s.controller.connect()
    expect(
      (await textOf(await s.runtime.callTool('folder', 'search', { query: '  ' }))).isError,
    ).toBe(true)
    expect((await textOf(await s.runtime.callTool('folder', 'write', { path: 'x' }))).isError).toBe(
      true,
    )
  })

  it('maps a permission error from the folder to reauthorize, not a vendor error', async () => {
    const engine = new LocalFolderEngine()
    const s = setup({ engine })
    await s.controller.connect()
    s.engine.read.mockRejectedValueOnce(new DOMException('lapsed', 'NotAllowedError'))
    expect(await s.runtime.callTool('folder', 'read', { path: 'Home.md' })).toEqual({
      ok: false,
      failure: 'reauthorize',
    })
    expect(s.controller.view().phase).toBe('needs-permission')
  })

  it('times out and aborts like any connector call', async () => {
    const s = setup()
    await s.controller.connect()
    s.engine.search.mockImplementationOnce(() => new Promise(() => {}))
    expect(await s.runtime.callTool('folder', 'search', { query: 'x' }, { timeoutMs: 5 })).toEqual({
      ok: false,
      failure: 'timeout',
    })
    const ac = new AbortController()
    ac.abort()
    expect(
      await s.runtime.callTool('folder', 'search', { query: 'x' }, { signal: ac.signal }),
    ).toEqual({ ok: false, failure: 'aborted' })
  })

  it('reloads a lost index (a crashed worker) from the sealed copy and answers', async () => {
    const s = setup()
    await s.controller.connect()
    await s.engine.clear()
    const out = await textOf(await s.runtime.callTool('folder', 'search', { query: 'tomatoes' }))
    expect(out.text).toContain('Garden.md')
    expect(s.engine.load).toHaveBeenCalledTimes(1)
  })
})

describe('the sealed copy and staleness', () => {
  it('loads the stored index instead of re-indexing, then checks for changes once', async () => {
    const store = memoryStore()
    const first = setup({ store })
    await first.controller.connect()
    // A new tab / page load: same store and folder, fresh controller.
    const second = setup({ store, fs: first.fs })
    first.fs.resetStats()
    expect((await second.runtime.listTools('folder')).ok).toBe(true)
    expect(second.engine.load).toHaveBeenCalledTimes(1)
    await flush()
    await flush()
    // The once-per-tab check walked but re-read nothing: nothing changed.
    expect(second.engine.index).toHaveBeenCalledTimes(1)
    expect(second.engine.index.mock.calls[0][1]).toBe('incremental')
    expect(first.fs.stats().reads).toBe(0)
    expect(second.notify).not.toHaveBeenCalled()
    await second.runtime.listTools('folder')
    expect(second.engine.index).toHaveBeenCalledTimes(1)
  })

  it('picks up notes changed since the stored index was built, and says so', async () => {
    const store = memoryStore()
    const first = setup({ store })
    await first.controller.connect()
    first.fs.write('New.md', 'fresh zeppelin note')
    const second = setup({ store, fs: first.fs })
    await second.runtime.listTools('folder')
    await flush()
    await flush()
    expect(second.notify).toHaveBeenCalledTimes(1)
    const out = await textOf(
      await second.runtime.callTool('folder', 'search', { query: 'zeppelin' }),
    )
    expect(out.text).toContain('New.md')
  })

  it('reloads after another tab re-indexed, but not after its own change', async () => {
    const store = memoryStore()
    const a = setup({ store })
    await a.controller.connect()
    const b = setup({ store, fs: a.fs })
    await b.runtime.listTools('folder')
    await flush()
    await flush()
    b.engine.load.mockClear()

    // Its own re-index: the façade resets it, but the revision is its own.
    b.fs.write('Mine.md', 'mine')
    await b.controller.reindex('incremental')
    b.runtime.reset('folder')
    await b.runtime.listTools('folder')
    expect(b.engine.load).not.toHaveBeenCalled()

    // Tab A re-indexes: B's reset now finds another revision and reloads.
    a.fs.write('Theirs.md', 'theirs')
    await a.controller.reindex('incremental')
    b.runtime.reset('folder')
    await b.runtime.listTools('folder')
    expect(b.engine.load).toHaveBeenCalledTimes(1)
  })

  it('goes disconnected when another tab disconnected the folder', async () => {
    const store = memoryStore()
    const a = setup({ store })
    await a.controller.connect()
    const b = setup({ store, fs: a.fs })
    await b.runtime.listTools('folder')
    await a.controller.disconnect()
    b.runtime.reset('folder')
    expect(await b.runtime.listTools('folder')).toEqual({ ok: false, failure: 'disconnected' })
  })

  it('does not carry one profile’s folder into another', async () => {
    const store = memoryStore()
    let key = KEY
    const fs = createFakeFs('Vault')
    fs.write('a.md', 'alpha')
    const engine = new LocalFolderEngine()
    const controller = new FolderController({
      key: () => key,
      engine,
      store,
      permission: async () => 'granted',
      pick: async () => fs.root as unknown as FileSystemDirectoryHandle,
      capability: () => ({ supported: true }),
      notify: () => {},
    })
    await controller.connect()
    key = { ...KEY, credentialId: 'other' }
    expect(await controller.prepare()).toBe('disconnected')
    expect(await engine.isLoaded()).toBe(false)
  })
})

describe('journal', () => {
  it('records counts and timings only: no path, note text or query', async () => {
    const s = setup()
    await s.controller.connect()
    await s.runtime.callTool('folder', 'search', { query: 'biopsy results' })
    await s.runtime.callTool('folder', 'read', { path: SECRET_PATH })
    await s.controller.reindex('full')
    const events = journalMock.mock.calls.map(([e]) => e)
    expect(events.length).toBeGreaterThan(0)
    for (const e of events) expect(e.type).toBe('request:folder-index')
    const serialized = JSON.stringify(events)
    for (const secret of ['Diagnosis', 'Private', 'biopsy', 'Home.md', 'Garden', 'Vault']) {
      expect(serialized).not.toContain(secret)
    }
    for (const e of events) {
      for (const v of Object.values(e.payload as Record<string, unknown>)) {
        expect(['number', 'boolean', 'string']).toContain(typeof v)
        if (typeof v === 'string')
          expect([
            'full',
            'incremental',
            'load',
            'ok',
            'incompatible',
            'error',
            'permission',
            // stopped, and the profile's kind
            'none',
            'notes',
            'scan',
            'vault',
            'project',
            'mixed',
          ]).toContain(v)
      }
    }
  })

  // The walk's skips and the redactions are counted per reason; what was
  // skipped or redacted is never named.
  it('records skip counts per reason and redactions, never what they were', async () => {
    const fs = createFakeFs('Vault')
    const AWS = 'AKIA' + 'IOSFODNN7EXAMPLE'
    fs.write('package.json', '{}')
    fs.write('.gitignore', 'drafts/\n')
    fs.write('drafts/Plan.md', 'draft')
    fs.write('node_modules/left-pad/README.md', 'dep')
    fs.write('build/out.md', 'build output')
    fs.write('deploy.pem', 'key')
    fs.write('src/index.ts', 'code')
    fs.write('Keys.md', `aws ${AWS}`)
    const s = setup({ fs })
    await s.controller.connect()
    const done = journalMock.mock.calls.map(([e]) => e).find((e) => e.payload.outcome === 'ok')
    expect(done.payload).toMatchObject({
      notes: 1,
      skippedHidden: 1,
      skippedIgnored: 1,
      skippedDependency: 2,
      skippedSecret: 1,
      skippedCode: 1,
      skippedType: 1,
      redacted: 1,
      stopped: 'none',
      profile: 'project',
    })
    expect(done.payload.visited).toBeGreaterThan(0)
    const serialized = JSON.stringify(journalMock.mock.calls)
    for (const leak of [AWS, 'drafts', 'node_modules', 'left-pad', 'deploy', 'Keys', 'index.ts']) {
      expect(serialized).not.toContain(leak)
    }
    expect(s.controller.view().stats).toMatchObject({ redacted: 1, profile: 'project' })
  })
})

describe('documents and progress', () => {
  /** Documents whose bytes start FAIL fail; anything else is its own text. */
  const extractor = (): DocumentExtractor => ({
    async extract(_kind, bytes) {
      const text = new TextDecoder().decode(bytes)
      return text.startsWith('FAIL') ? { ok: false, reason: 'failed' } : { ok: true, text }
    },
    dispose() {},
  })

  function withDocuments() {
    const fs = createFakeFs('Vault')
    fs.write('Home.md', '# Home\nwelcome')
    fs.write('Papers/tides.pdf', 'Tides follow the moon.')
    fs.write('Letters/offer.docx', 'The salary is agreed.')
    fs.write('Saved/page.html', 'A saved page.')
    fs.write('Broken/report.pdf', 'FAIL')
    return setup({ fs, engine: new LocalFolderEngine(undefined, extractor) })
  }

  it('shows progress while indexing, and clears it when done', async () => {
    const s = withDocuments()
    const seen: Array<{ done: number; total: number } | null> = []
    s.controller.subscribe(() => seen.push(s.controller.view().progress))
    await s.controller.connect()
    const counts = seen.filter((p) => p !== null)
    expect(counts[0]).toEqual({ done: 0, total: 5 })
    expect(counts.at(-1)).toEqual({ done: 5, total: 5 })
    expect(s.controller.view().progress).toBeNull()
    expect(s.controller.view().phase).toBe('ready')
  })

  it('clears progress when an index run fails', async () => {
    const s = withDocuments()
    await s.controller.connect()
    s.engine.index.mockImplementationOnce(async (_root, _mode, onProgress) => {
      onProgress?.(1, 5)
      throw new Error('walk failed')
    })
    await s.controller.reindex('full')
    expect(s.controller.view().progress).toBeNull()
  })

  it('counts files by kind and documents that gave no text, in stats and the journal, never by name', async () => {
    const s = withDocuments()
    await s.controller.connect()
    expect(s.controller.view().stats).toMatchObject({
      notes: 4,
      byKind: { markdown: 1, text: 0, pdf: 1, docx: 1, html: 1 },
      skipped: expect.objectContaining({ failed: 1, notext: 0, timeout: 0, budget: 0 }),
    })
    const done = journalMock.mock.calls.map(([e]) => e).find((e) => e.payload.outcome === 'ok')
    expect(done.payload).toMatchObject({
      notes: 4,
      markdown: 1,
      text: 0,
      pdf: 1,
      docx: 1,
      html: 1,
      skippedFailed: 1,
      skippedNotext: 0,
      skippedTimeout: 0,
      skippedBudget: 0,
    })
    const serialized = JSON.stringify(journalMock.mock.calls)
    for (const leak of ['tides', 'offer', 'Broken', 'report', 'moon', 'salary']) {
      expect(serialized).not.toContain(leak)
    }
  })

  it('reads a document through the chat tool, saying its type', async () => {
    const s = withDocuments()
    await s.controller.connect()
    const out = await textOf(
      await s.runtime.callTool('folder', 'read', { path: 'Papers/tides.pdf' }),
    )
    expect(out).toEqual({
      text: 'Path: Papers/tides.pdf\nType: PDF\n\nTides follow the moon.',
      isError: false,
    })
  })

  it('tells the model why a document cannot be read', async () => {
    const s = withDocuments()
    await s.controller.connect()
    s.fs.write('Papers/tides.pdf', 'FAIL now')
    const out = await textOf(
      await s.runtime.callTool('folder', 'read', { path: 'Papers/tides.pdf' }),
    )
    expect(out).toEqual({
      text: "That document couldn't be read as text (it may be damaged or password-protected).",
      isError: true,
    })
  })
})

describe('folder__list', () => {
  it('gives the overview with no path, and a folder with one, never an excluded file', async () => {
    const s = setup()
    s.fs.write('server.pem', '-----BEGIN RSA PRIVATE KEY-----')
    await s.controller.connect()
    const overview = await textOf(await s.runtime.callTool('folder', 'list', {}))
    expect(overview.isError).toBe(false)
    expect(overview.text.split('\n')[0]).toBe('Folder: Vault (vault) · 3 files in all: 3 Markdown')
    // Three files fit one list: every one, with its path.
    expect(overview.text).toContain('All files (3):')
    expect(overview.text).toContain('- path: Garden.md')
    expect(overview.text).toContain(`- path: ${SECRET_PATH}`)
    const folders = await textOf(await s.runtime.callTool('folder', 'list', { limit: 2 }))
    expect(folders.text).toContain('- Private/ · 1 file')
    expect(overview.text).not.toContain('server')
    const sub = await textOf(
      await s.runtime.callTool('folder', 'list', { path: 'Private', limit: 5 }),
    )
    expect(sub.text).toContain(`- path: ${SECRET_PATH}`)
  })

  it('says a path must be a string, before asking the engine', async () => {
    const s = setup()
    await s.controller.connect()
    const out = await textOf(await s.runtime.callTool('folder', 'list', { path: 3 }))
    expect(out).toEqual({
      text: 'folder__list takes a folder `path` string, or none for the whole folder.',
      isError: true,
    })
    expect(s.engine.list).not.toHaveBeenCalled()
  })

  it('says when a path is a file, and when it names no folder', async () => {
    const s = setup()
    await s.controller.connect()
    const file = await textOf(await s.runtime.callTool('folder', 'list', { path: 'Garden.md' }))
    expect(file).toEqual({
      text: 'That path is a file, not a folder: read it with folder__read.',
      isError: true,
    })
    const none = await textOf(await s.runtime.callTool('folder', 'list', { path: 'Nope' }))
    expect(none.isError).toBe(true)
    expect(none.text).toContain('Call folder__list with no path')
  })

  it('reloads a lost index and lists from it', async () => {
    const s = setup()
    await s.controller.connect()
    await s.engine.clear()
    const out = await textOf(await s.runtime.callTool('folder', 'list', {}))
    expect(out.text).toContain('Folder: Vault')
  })
})

/** An engine whose next `index` waits until released. */
function holdNextIndex(engine: ReturnType<typeof setup>['engine']) {
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const real = engine.index.getMockImplementation()!
  engine.index.mockImplementationOnce(async (root, mode) => {
    await gate
    return real(root, mode)
  })
  return release
}

describe('a walk in progress', () => {
  it('does not hold up a chat call: it answers from the loaded index meanwhile', async () => {
    const s = setup()
    await s.controller.connect()
    const release = holdNextIndex(s.engine)
    const walking = s.controller.reindex('incremental')
    await flush()
    const out = await textOf(await s.runtime.callTool('folder', 'search', { query: 'tomatoes' }))
    expect(out.text).toContain('Garden.md')
    release()
    await walking
  })

  it('bounds a call that must wait for the folder lock by the call timeout', async () => {
    const s = setup()
    await s.controller.connect()
    const release = holdNextIndex(s.engine)
    const walking = s.controller.reindex('incremental')
    await flush()
    s.runtime.reset('folder') // another tab changed something: next prepare takes the lock
    expect(await s.runtime.callTool('folder', 'search', { query: 'x' }, { timeoutMs: 5 })).toEqual({
      ok: false,
      failure: 'timeout',
    })
    release()
    await walking
  })

  it('writes nothing when another tab re-picked the folder before it finished', async () => {
    const store = memoryStore()
    const a = setup({ store })
    await a.controller.connect()
    const release = holdNextIndex(a.engine)
    a.fs.write('Late.md', 'late zeppelin')
    const walking = a.controller.reindex('incremental')
    await flush()

    const other = createFakeFs('Other')
    other.write('Theirs.md', 'the other folder')
    const b = setup({ store, fs: other })
    await b.controller.connect()
    const bIndex = store.rows(KEY.credentialId).get('index')

    release()
    await walking
    expect(store.rows(KEY.credentialId).get('index')).toBe(bIndex)
    expect(JSON.stringify(journalMock.mock.calls)).toContain('folder-changed')
    // A reads B's folder now, not its own stale index, and reads its files.
    const out = await textOf(await a.runtime.callTool('folder', 'search', { query: 'folder' }))
    expect(out.text).toContain('Theirs.md')
    const theirs = await textOf(await a.runtime.callTool('folder', 'read', { path: 'Theirs.md' }))
    expect(theirs.isError).toBe(false)
    expect(theirs.text).toContain('the other folder')
    const mine = await textOf(await a.runtime.callTool('folder', 'read', { path: 'Home.md' }))
    expect(mine.isError).toBe(true)
  })

  it('serves nothing of the old folder while the new pick is still indexing', async () => {
    const store = memoryStore()
    const a = setup({ store })
    await a.controller.connect()
    const releaseA = holdNextIndex(a.engine)
    a.fs.write('Late.md', 'late')
    const walking = a.controller.reindex('incremental')
    await flush()
    const other = createFakeFs('Other')
    other.write('Theirs.md', 'theirs')
    const b = setup({ store, fs: other })
    const releaseB = holdNextIndex(b.engine)
    const picking = b.controller.connect()
    await flush()
    await flush()
    releaseA()
    await walking
    const read = await textOf(await a.runtime.callTool('folder', 'read', { path: 'Home.md' }))
    expect(read.isError).toBe(true)
    expect(read.text).not.toContain('Welcome')
    releaseB()
    await picking
  })

  it('does not bring back a database another tab disconnected meanwhile', async () => {
    const store = memoryStore()
    const a = setup({ store })
    await a.controller.connect()
    const release = holdNextIndex(a.engine)
    a.fs.write('Late.md', 'late')
    const walking = a.controller.reindex('incremental')
    await flush()
    const b = setup({ store, fs: a.fs })
    await b.controller.disconnect()
    release()
    await walking
    expect(await store.loadFolder(KEY.credentialId)).toBeNull()
    expect(await store.loadIndex(KEY)).toBeNull()
  })
})

describe('dev-card actions', () => {
  it('opening the card reads the folder record only: no engine, no walk', async () => {
    const store = memoryStore()
    const first = setup({ store })
    await first.controller.connect()
    const s = setup({ store, fs: first.fs })
    await s.controller.refresh()
    expect(s.controller.view()).toMatchObject({ name: 'Vault', permission: 'granted' })
    for (const fn of Object.values(s.engine)) expect(fn).not.toHaveBeenCalled()
  })

  it('Reconnect walks the folder once', async () => {
    const store = memoryStore()
    const first = setup({ store })
    await first.controller.connect()
    const s = setup({ store, fs: first.fs })
    await s.controller.refresh()
    s.fs.setPermission('prompt')
    await s.controller.reconnect()
    await flush()
    await flush()
    expect(s.engine.index).toHaveBeenCalledTimes(1)
  })

  it('shows a picker failure instead of leaving it unhandled', async () => {
    const s = setup()
    const controller = new FolderController({
      key: () => KEY,
      engine: new LocalFolderEngine(),
      store: s.store,
      permission: async () => 'granted',
      pick: async () => {
        throw new DOMException('File picker already active.', 'NotAllowedError')
      },
      capability: () => ({ supported: true }),
      notify: () => {},
    })
    await expect(controller.connect()).resolves.toBeUndefined()
    expect(controller.view().error).toContain('already active')
  })

  it('tells only other tabs about an index-only change, and this tab about a new pick', async () => {
    const s = setup()
    await s.controller.connect()
    expect(s.notify).toHaveBeenLastCalledWith({ thisTab: true })
    s.fs.write('New.md', 'new')
    await s.controller.reindex('incremental')
    expect(s.notify).toHaveBeenLastCalledWith({ thisTab: false })
    expect(s.notify).toHaveBeenCalledTimes(2)
  })
})

describe('the permission gate, on every path', () => {
  it('refuses a cold load when permission is prompt, without opening the sealed index', async () => {
    const store = memoryStore()
    const first = setup({ store })
    await first.controller.connect()
    const s = setup({ store, fs: first.fs })
    first.fs.setPermission('prompt')
    expect(await s.runtime.listTools('folder')).toEqual({ ok: false, failure: 'reauthorize' })
    expect(await s.runtime.callTool('folder', 'search', { query: 'tomatoes' })).toEqual({
      ok: false,
      failure: 'reauthorize',
    })
    expect(s.engine.load).not.toHaveBeenCalled()
  })

  it('loads the index before the first call after the card only refreshed', async () => {
    const store = memoryStore()
    const first = setup({ store })
    await first.controller.connect()
    const s = setup({ store, fs: first.fs })
    await s.controller.refresh()
    await textOf(await s.runtime.callTool('folder', 'search', { query: 'tomatoes' }))
    expect(s.engine.load).toHaveBeenCalledTimes(1)
    expect(s.engine.search).toHaveBeenCalledTimes(1)
  })

  it('maps a permission error during a first build to reauthorize', async () => {
    const s = setup()
    await s.store.saveFolder(KEY.credentialId, s.fs.root as unknown as FileSystemDirectoryHandle)
    s.engine.index.mockRejectedValueOnce(new DOMException('lapsed', 'NotAllowedError'))
    expect(await s.runtime.listTools('folder')).toEqual({ ok: false, failure: 'reauthorize' })
    expect(s.controller.view().phase).toBe('needs-permission')
  })

  it.each(['NotAllowedError', 'SecurityError'])(
    'maps %s from the folder to reauthorize',
    async (name) => {
      const s = setup()
      await s.controller.connect()
      s.engine.read.mockRejectedValueOnce(new DOMException('no', name))
      expect(await s.runtime.callTool('folder', 'read', { path: 'Home.md' })).toEqual({
        ok: false,
        failure: 'reauthorize',
      })
    },
  )

  it('a lost index whose reload finds permission gone asks for reconnecting', async () => {
    const s = setup()
    await s.controller.connect()
    await s.engine.clear()
    s.fs.setPermission('prompt')
    s.permission.mockResolvedValueOnce('granted') // the fast path's check, before it lapsed
    expect(await s.runtime.callTool('folder', 'search', { query: 'x' })).toEqual({
      ok: false,
      failure: 'reauthorize',
    })
  })

  it('a permission error during a re-index marks the folder as needing reconnecting', async () => {
    const s = setup()
    await s.controller.connect()
    s.engine.index.mockRejectedValueOnce(new DOMException('lapsed', 'NotAllowedError'))
    await s.controller.reindex('incremental')
    expect(s.controller.view().phase).toBe('needs-permission')
  })

  it('a queued freshness check does not walk after a change elsewhere', async () => {
    const store = memoryStore()
    const first = setup({ store })
    await first.controller.connect()
    const s = setup({ store, fs: first.fs })
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const realLoad = s.engine.load.getMockImplementation()!
    s.engine.load.mockImplementationOnce(async (root, json) => {
      await gate
      return realLoad(root, json)
    })
    const listing = s.runtime.listTools('folder')
    await flush()
    // Another tab changes something while this tab is still loading.
    s.runtime.reset('folder')
    release()
    await listing
    await flush()
    await flush()
    expect(s.engine.index).not.toHaveBeenCalled()
  })
})

describe('call bounds', () => {
  it('times out a read like a search', async () => {
    const s = setup()
    await s.controller.connect()
    s.engine.read.mockImplementationOnce(() => new Promise(() => {}))
    expect(
      await s.runtime.callTool('folder', 'read', { path: 'Home.md' }, { timeoutMs: 5 }),
    ).toEqual({ ok: false, failure: 'timeout' })
  })

  it('ends a call aborted while it runs', async () => {
    const s = setup()
    await s.controller.connect()
    s.engine.search.mockImplementationOnce(() => new Promise(() => {}))
    const ac = new AbortController()
    const pending = s.runtime.callTool('folder', 'search', { query: 'x' }, { signal: ac.signal })
    await flush()
    ac.abort()
    expect(await pending).toEqual({ ok: false, failure: 'aborted' })
  })

  it('reads a range of lines, and says how long the note is when the range misses', async () => {
    const s = setup()
    await s.controller.connect()
    const two = await textOf(
      await s.runtime.callTool('folder', 'read', { path: 'Garden.md', startLine: 2, endLine: 2 }),
    )
    expect(two).toEqual({
      text: 'Path: Garden.md\nType: Markdown\nLines: 2–2 of 2\n\nWater the tomatoes every morning.',
      isError: false,
    })
    const miss = await textOf(
      await s.runtime.callTool('folder', 'read', { path: 'Garden.md', startLine: 9 }),
    )
    expect(miss.isError).toBe(true)
    expect(miss.text).toContain('which has 2 lines')
  })

  it.each([
    [{ startLine: 0 }],
    [{ startLine: -1 }],
    [{ endLine: 1.5 }],
    [{ startLine: '2' }],
    [{ endLine: null }],
  ])('refuses a line number that is not a whole number from 1: %o', async (range) => {
    const s = setup()
    await s.controller.connect()
    const out = await textOf(
      await s.runtime.callTool('folder', 'read', { path: 'Garden.md', ...range }),
    )
    expect(out).toEqual({
      text: '`startLine` and `endLine` must be whole line numbers, 1 or more.',
      isError: true,
    })
    expect(s.engine.read).not.toHaveBeenCalled()
  })

  it('lists the range in the read schema, optional, beside the required path', () => {
    const read = FOLDER_TOOLS.find((t) => t.name === 'read')!
    expect(read.inputSchema).toEqual({
      type: 'object',
      properties: {
        path: { type: 'string' },
        startLine: { type: 'integer', minimum: 1 },
        endLine: { type: 'integer', minimum: 1 },
      },
      required: ['path'],
      additionalProperties: false,
    })
    // The overview first.
    expect(FOLDER_TOOLS.map((t) => t.name)).toEqual(['list', 'search', 'read'])
  })

  it('offers list with an optional folder path and a bounded limit', () => {
    const list = FOLDER_TOOLS.find((t) => t.name === 'list')!
    expect(list.inputSchema).toEqual({
      type: 'object',
      properties: {
        path: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 60 },
      },
      additionalProperties: false,
    })
  })

  it('refuses a tool name inherited from Object, not just an unknown one', async () => {
    const s = setup()
    await s.controller.connect()
    for (const name of ['toString', 'constructor', '__proto__', 'grep', 'notes']) {
      const out = await textOf(await s.runtime.callTool('folder', name, { path: 'Home.md' }))
      expect(out).toEqual({ text: `${name} is not a local-folder tool.`, isError: true })
    }
  })

  it('says a path must be a string, not that it is unindexed', async () => {
    const s = setup()
    await s.controller.connect()
    const out = await textOf(await s.runtime.callTool('folder', 'read', { path: 7 }))
    expect(out.text).toBe('folder__read needs a `path` string.')
  })
})

describe('losing a re-pick race to another tab', () => {
  function otherFolder() {
    const fs = createFakeFs('Other')
    fs.write('Theirs.md', 'the other folder')
    return fs
  }

  it('a cold first build serves the new pick, never the folder it was building', async () => {
    const store = memoryStore()
    const a = setup({ store })
    await store.saveFolder(KEY.credentialId, a.fs.root as unknown as FileSystemDirectoryHandle)
    const release = holdNextIndex(a.engine)
    const reading = a.runtime.callTool('folder', 'read', { path: SECRET_PATH })
    await flush()
    const b = setup({ store, fs: otherFolder() })
    await b.controller.connect()
    a.notify.mockClear()
    release()
    const racing = await textOf(await reading)
    expect(racing.text).not.toContain(SECRET_TEXT)
    const next = await textOf(await a.runtime.callTool('folder', 'read', { path: SECRET_PATH }))
    expect(next.text).not.toContain(SECRET_TEXT)
    const theirs = await textOf(await a.runtime.callTool('folder', 'read', { path: 'Theirs.md' }))
    expect(theirs.text).toContain('the other folder')
    // Nothing of A's was saved, and a refused save announces nothing.
    expect(JSON.stringify(store.rows(KEY.credentialId).get('index'))).not.toContain('Diagnosis')
    expect(a.notify).not.toHaveBeenCalledWith({ thisTab: false })
  })

  it('a pick whose save lost the race does not serve its own folder', async () => {
    const store = memoryStore()
    const a = setup({ store })
    const release = holdNextIndex(a.engine)
    const picking = a.controller.connect()
    await flush()
    await flush()
    // The other tab's pick is still indexing: no revision is stored yet, so
    // only the refused save itself can tell this tab its index is stale.
    const b = setup({ store, fs: otherFolder() })
    const releaseB = holdNextIndex(b.engine)
    const bPicking = b.controller.connect()
    await flush()
    await flush()
    release()
    await picking
    expect(a.controller.view().phase).toBe('idle')
    const search = await textOf(await a.runtime.callTool('folder', 'search', { query: 'biopsy' }))
    expect(search.text).not.toContain(SECRET_PATH)
    const read = await textOf(await a.runtime.callTool('folder', 'read', { path: SECRET_PATH }))
    expect(read.text).not.toContain(SECRET_TEXT)
    releaseB()
    await bPicking
  })
})

describe('more pins', () => {
  it('surfaces an unexpected engine error as a vendor error, without reloading', async () => {
    const s = setup()
    await s.controller.connect()
    s.engine.search.mockRejectedValueOnce(new Error('boom'))
    expect(await s.runtime.callTool('folder', 'search', { query: 'x' })).toEqual({
      ok: false,
      failure: 'vendor-error',
    })
    expect(s.engine.load).not.toHaveBeenCalled()
  })

  it('passes the limit through, and caps a pasted query', async () => {
    const s = setup()
    await s.controller.connect()
    const out = await textOf(
      await s.runtime.callTool('folder', 'search', { query: 'tomatoes home results', limit: 1 }),
    )
    expect(out.text).toMatch(/^1 matching passage /)
    await s.runtime.callTool('folder', 'search', { query: `tomatoes ${'x'.repeat(2000)}` })
    expect((s.engine.search.mock.calls.at(-1)![0] as string).length).toBeLessThanOrEqual(500)
  })
})
