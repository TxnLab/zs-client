// @vitest-environment node
// Documents (PDF, DOCX, HTML) in the folder index. Node, so pdf.js's legacy
// build can parse the synthetic PDFs in-thread: the "real" extractor below runs
// the same shared extraction the app does, only without the nested workers.

import { describe, expect, it, vi } from 'vitest'

import { htmlToText } from '../../chat/extract-html.ts'
import { extractDocxBuffer } from '../../chat/extract-office.ts'
import { pdfText } from '../../chat/extract-pdf-text.ts'
import { createFakeFs } from '../../persistence/mirror/test-helpers.ts'
import {
  createFolderExtractor,
  ExtractorUnavailable,
  type DocumentExtractor,
  type Extracted,
} from './extract.ts'
import {
  buildIndex,
  excerptOf,
  EXCERPT_CHARS,
  FOLDER_MAX_DOCUMENT_CHARS,
  FOLDER_MAX_DOCUMENTS_CHARS,
  formatSearch,
  FolderSearchIndex,
  indexChanged,
  titleOf,
  wrapLines,
  DOCUMENT_LINE_CHARS,
} from './folder-index.ts'
import { syntheticDocx, syntheticPdf } from './test-documents.ts'
import { READ_WINDOW_CHARS } from '../read-window.ts'
import { emptySkipCounts, FOLDER_MAX_DOCUMENT_BYTES, type FolderDirectory } from './walk.ts'

// mammoth's Node entry takes `{ buffer }`; the app's browser build takes
// `{ arrayBuffer }`. Only the input's form is adapted.
vi.mock('mammoth', async () => {
  const real = (await vi.importActual('mammoth')) as {
    convertToMarkdown: (input: unknown, options?: unknown) => Promise<unknown>
    images: unknown
  }
  return {
    ...real,
    images: real.images,
    convertToMarkdown: (input: { arrayBuffer: ArrayBuffer }, options?: unknown) =>
      real.convertToMarkdown({ buffer: Buffer.from(input.arrayBuffer) }, options),
  }
})

function folder(files: Record<string, string | Uint8Array | ArrayBuffer> = {}) {
  const fs = createFakeFs('Vault')
  for (const [path, contents] of Object.entries(files)) {
    if (typeof contents === 'string') fs.write(path, contents)
    else fs.writeBytes(path, new Uint8Array(contents))
  }
  return { fs, root: fs.root as unknown as FolderDirectory }
}

/**
 * A document's bytes say what the fake does with them: `FAIL`, `SLOW` and
 * `SCAN` give those outcomes, `TITLE <t>|<text>` a titled page, anything else
 * the bytes as text. Every call is recorded.
 */
function scripted(): DocumentExtractor & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async extract(_kind, bytes): Promise<Extracted> {
      const text = new TextDecoder().decode(bytes)
      calls.push(text)
      if (text.startsWith('FAIL')) return { ok: false, reason: 'failed' }
      if (text.startsWith('SLOW')) return { ok: false, reason: 'timeout' }
      if (text.startsWith('SCAN')) return { ok: false, reason: 'notext' }
      const titled = /^TITLE (.*?)\|([\s\S]*)$/.exec(text)
      return titled ? { ok: true, text: titled[2], title: titled[1] } : { ok: true, text }
    },
    dispose() {},
  }
}

/** The app's extraction, minus the nested workers. */
function real(): DocumentExtractor {
  return createFolderExtractor({
    pdf: {
      async run(bytes) {
        const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
        const task = pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 })
        try {
          return { text: await pdfText(await task.promise) }
        } finally {
          await task.destroy()
        }
      },
      kill() {},
    },
    docx: { run: async (bytes) => ({ text: await extractDocxBuffer(bytes) }), kill() {} },
    html: { run: (bytes) => htmlToText(new TextDecoder().decode(bytes)), kill() {} },
  })
}

describe('documents in the index', () => {
  it('indexes PDF, Word and HTML beside notes, each with its kind', async () => {
    const x = scripted()
    const { root } = folder({
      'Home.md': '# Home\nwelcome',
      'Papers/tides.pdf': 'Tides follow the moon.',
      'Letters/offer.docx': '# Offer letter\n\nThe salary is agreed.',
      'Saved/page.html': 'TITLE Saved page|The page body.',
      'log.txt': 'plain log',
    })
    const { data, report } = await buildIndex(root, null, { extractor: x })
    expect(data.notes.map((n) => [n.path, n.kind])).toEqual([
      ['Home.md', 'markdown'],
      ['Letters/offer.docx', 'docx'],
      ['Papers/tides.pdf', 'pdf'],
      ['Saved/page.html', 'html'],
      ['log.txt', 'text'],
    ])
    expect(report.byKind).toEqual({ markdown: 1, text: 1, pdf: 1, docx: 1, html: 1 })
    // Notes are read, never extracted.
    expect(x.calls).toHaveLength(3)
    const index = new FolderSearchIndex(data)
    expect(index.search('moon').map((h) => h.path)).toEqual(['Papers/tides.pdf'])
    expect(index.search('salary').map((h) => h.path)).toEqual(['Letters/offer.docx'])
    const pdf = data.notes.find((n) => n.kind === 'pdf')!
    expect(pdf).toMatchObject({
      chars: 'Tides follow the moon.'.length,
      excerpt: 'Tides follow the moon.',
    })
    expect(pdf.modified).toBeGreaterThan(0)
    // Notes carry no document budget.
    expect(data.notes.find((n) => n.path === 'Home.md')).not.toHaveProperty('chars')
  })

  it('skips a document that gave no text, with its reason, and indexes the rest', async () => {
    const x = scripted()
    const { root } = folder({
      'bad.pdf': 'FAIL',
      'slow.docx': 'SLOW',
      'scan.pdf': 'SCAN words',
      'good.pdf': 'kept text',
    })
    const { data, report } = await buildIndex(root, null, { extractor: x })
    expect(data.notes.map((n) => n.path)).toEqual(['good.pdf'])
    expect(data.unindexed).toEqual([
      { path: 'bad.pdf', revision: expect.any(String), reason: 'failed' },
      { path: 'scan.pdf', revision: expect.any(String), reason: 'notext' },
      { path: 'slow.docx', revision: expect.any(String), reason: 'timeout' },
    ])
    expect(report.skipped).toEqual({ ...emptySkipCounts(), failed: 1, notext: 1, timeout: 1 })
    const index = new FolderSearchIndex(data)
    expect(index.search('words')).toEqual([])
    expect(await index.read(root, 'bad.pdf', {}, x)).toEqual({ ok: false, reason: 'not-indexed' })
  })

  it('reports progress over every file the walk kept, ending at the total', async () => {
    const seen: Array<[number, number]> = []
    const { root } = folder({ 'a.md': 'a', 'b.pdf': 'FAIL', 'c.md': 'c' })
    await buildIndex(root, null, {
      extractor: scripted(),
      onProgress: (done, total) => seen.push([done, total]),
    })
    expect(seen).toEqual([
      [0, 3],
      [1, 3],
      [2, 3],
      [3, 3],
    ])
  })

  it('never disposes an extractor it was given: its owner does', async () => {
    const given = { ...scripted(), dispose: vi.fn() }
    const { root } = folder({ 'a.pdf': 'text' })
    await buildIndex(root, null, { extractor: given })
    expect(given.dispose).not.toHaveBeenCalled()
  })
})

describe('documents: incremental rebuilds', () => {
  it('reuses an unchanged document without extracting it, and re-extracts a changed one', async () => {
    const { fs, root } = folder({ 'a.pdf': 'alpha', 'b.docx': 'bravo', 'n.md': 'note' })
    const first = await buildIndex(root, null, { extractor: scripted() })
    const x = scripted()
    fs.resetStats()
    const same = await buildIndex(root, first.data, { extractor: x })
    expect(x.calls).toEqual([])
    expect(fs.stats().reads).toBe(0)
    expect(same.report).toMatchObject({ reused: 3, added: 0, changed: 0, unindexedChanged: false })
    expect(indexChanged(same.report)).toBe(false)

    fs.touch('a.pdf')
    const next = await buildIndex(root, same.data, { extractor: x })
    expect(x.calls).toEqual(['alpha'])
    expect(next.report).toMatchObject({ reused: 2, changed: 1 })
  })

  it('does not retry an unchanged failure on a check, but does on a full re-index', async () => {
    const { fs, root } = folder({ 'bad.pdf': 'SLOW', 'ok.pdf': 'fine' })
    const first = await buildIndex(root, null, { extractor: scripted() })
    const x = scripted()
    const check = await buildIndex(root, first.data, { extractor: x })
    expect(x.calls).toEqual([])
    expect(check.data.unindexed).toEqual(first.data.unindexed)
    expect(check.report.skipped.timeout).toBe(1)
    expect(indexChanged(check.report)).toBe(false)

    const full = await buildIndex(root, null, { extractor: x })
    expect(x.calls).toEqual(['SLOW', 'fine'])
    expect(full.report.skipped.timeout).toBe(1)

    // Changed on disk: tried again, even on a check.
    fs.write('bad.pdf', 'now readable')
    const fixed = await buildIndex(root, check.data, { extractor: x })
    expect(fixed.data.unindexed).toEqual([])
    expect(fixed.data.notes.map((n) => n.path)).toEqual(['bad.pdf', 'ok.pdf'])
  })

  it('saves an index whose only change is a document that gave no text', async () => {
    const { fs, root } = folder({ 'ok.pdf': 'fine' })
    const first = await buildIndex(root, null, { extractor: scripted() })
    fs.write('new.pdf', 'FAIL')
    const next = await buildIndex(root, first.data, { extractor: scripted() })
    expect(next.report).toMatchObject({ added: 0, changed: 0, removed: 0, unindexedChanged: true })
    expect(indexChanged(next.report)).toBe(true)
    // And one whose failed document went away.
    fs.remove('new.pdf')
    const after = await buildIndex(root, next.data, { extractor: scripted() })
    expect(after.report.unindexedChanged).toBe(true)
    expect(indexChanged(after.report)).toBe(true)
  })
})

describe('documents: an extractor that cannot run here', () => {
  // A stale tab after a deploy: the parser's chunk won't load. That is no
  // document's fault, so nothing is recorded against one.
  it('fails the build rather than recording every document as unreadable', async () => {
    const x: DocumentExtractor = {
      async extract() {
        throw new ExtractorUnavailable('chunk failed to load')
      },
      dispose() {},
    }
    const { root } = folder({ 'a.pdf': 'text', 'n.md': 'note' })
    await expect(buildIndex(root, null, { extractor: x })).rejects.toBeInstanceOf(
      ExtractorUnavailable,
    )
  })

  it('fails a read the same way', async () => {
    const { root } = folder({ 'a.pdf': 'text' })
    const { data } = await buildIndex(root, null, { extractor: scripted() })
    const x: DocumentExtractor = {
      async extract() {
        throw new ExtractorUnavailable('chunk failed to load')
      },
      dispose() {},
    }
    await expect(new FolderSearchIndex(data).read(root, 'a.pdf', {}, x)).rejects.toBeInstanceOf(
      ExtractorUnavailable,
    )
  })
})

describe('documents: text budgets', () => {
  it('indexes only the start of a very long document, and says so', async () => {
    const { root } = folder({ 'long.pdf': 'y'.repeat(1_500) })
    const { data } = await buildIndex(root, null, {
      extractor: scripted(),
      limits: { documentChars: 1_000, documentsChars: 10_000 },
    })
    expect(data.notes[0]).toMatchObject({ chars: 1_000, truncated: true })
    expect(data.notes[0].chunks.map((c) => c.text).join('')).not.toContain('y'.repeat(1_001))
    const { data: short } = await buildIndex(root, null, {
      extractor: scripted(),
      limits: { documentChars: 1_500, documentsChars: 10_000 },
    })
    expect(short.notes[0]).not.toHaveProperty('truncated')
    expect(short.notes[0].chars).toBe(1_500)
  })

  it('redacts before cutting, so a secret across the cut leaves no part of itself', async () => {
    const key = 'AKIA' + 'IOSFODNN7EXAMPLE'
    const { root } = folder({ 'k.pdf': `${'w '.repeat(495)}${key} after` })
    // The cut falls inside the key: characters 990–1009 hold it.
    const { data } = await buildIndex(root, null, {
      extractor: scripted(),
      limits: { documentChars: 1_000, documentsChars: 10_000 },
    })
    const json = JSON.stringify(data)
    expect(json).not.toContain('AKIA')
    expect(json).not.toContain('IOSF')
    expect(data.notes[0].redacted).toBe(1)
  })

  it("stops extracting documents once their text budget is spent, and counts what's left out", async () => {
    const limits = { documentChars: 1_000, documentsChars: 100 }
    const x = scripted()
    const { root } = folder({
      'a.pdf': 'a'.repeat(60),
      'b.pdf': 'b'.repeat(60),
      'c.pdf': 'c'.repeat(10),
      'z.md': 'z'.repeat(500),
    })
    const first = await buildIndex(root, null, { extractor: x, limits })
    expect(first.data.notes.map((n) => n.path)).toEqual(['a.pdf', 'z.md'])
    expect(first.report.skipped.budget).toBe(2)
    // c.pdf is never extracted: b.pdf spent the budget.
    expect(x.calls.map((c) => c[0])).toEqual(['a', 'b'])
    // b.pdf is kept with its length, so a check knows without extracting it.
    expect(first.data.unindexed).toEqual([
      { path: 'b.pdf', revision: expect.any(String), reason: 'budget', chars: 60 },
    ])

    const again = scripted()
    const next = await buildIndex(root, first.data, { extractor: again, limits })
    expect(next.data.notes.map((n) => n.path)).toEqual(['a.pdf', 'z.md'])
    expect(next.report.skipped.budget).toBe(2)
    expect(again.calls).toEqual([])
    expect(indexChanged(next.report)).toBe(false)
  })

  it('extracts a document left out for the budget once there is room for it', async () => {
    const limits = { documentChars: 1_000, documentsChars: 100 }
    const { fs, root } = folder({ 'a.pdf': 'a'.repeat(60), 'b.pdf': 'b'.repeat(60) })
    const first = await buildIndex(root, null, { extractor: scripted(), limits })
    expect(first.data.notes.map((n) => n.path)).toEqual(['a.pdf'])
    fs.remove('a.pdf')
    const x = scripted()
    const next = await buildIndex(root, first.data, { extractor: x, limits })
    expect(x.calls.map((c) => c[0])).toEqual(['b'])
    expect(next.data.notes.map((n) => n.path)).toEqual(['b.pdf'])
    expect(next.data.unindexed).toEqual([])
  })

  it('fits a document that fills the budget exactly', async () => {
    const { root } = folder({ 'a.pdf': 'a'.repeat(60), 'b.pdf': 'b'.repeat(40) })
    const { data, report } = await buildIndex(root, null, {
      extractor: scripted(),
      limits: { documentChars: 1_000, documentsChars: 100 },
    })
    expect(data.notes.map((n) => n.path)).toEqual(['a.pdf', 'b.pdf'])
    expect(report.skipped.budget).toBe(0)
  })

  it('reuses documents against the budget in the same order', async () => {
    const limits = { documentChars: 1_000, documentsChars: 100 }
    const { fs, root } = folder({ 'a.pdf': 'a'.repeat(60), 'b.pdf': 'b'.repeat(30) })
    const first = await buildIndex(root, null, { extractor: scripted(), limits })
    expect(first.data.notes).toHaveLength(2)
    // A new document before them in path order takes the room first.
    fs.write('0.pdf', '0'.repeat(50))
    const next = await buildIndex(root, first.data, { extractor: scripted(), limits })
    expect(next.data.notes.map((n) => n.path)).toEqual(['0.pdf'])
    expect(next.report.skipped.budget).toBe(2)
  })

  it('has the planned defaults', () => {
    expect(FOLDER_MAX_DOCUMENT_CHARS).toBe(1_000_000)
    expect(FOLDER_MAX_DOCUMENTS_CHARS).toBe(50_000_000)
  })
})

// A file any skip rule leaves out is never opened,
// never extracted, and never recorded or counted as unreadable, even when its
// contents would fail extraction.
describe('documents: only files that passed every skip rule can be unindexed', () => {
  it('never extracts, records or counts as unreadable an excluded file', async () => {
    const x = scripted()
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----'
    const { root } = folder({
      'package.json': '{}',
      'id_rsa.pdf': 'FAIL secret by name',
      '.hidden.pdf': 'FAIL hidden',
      '.gitignore': 'Private/bad.pdf\n',
      'Private/bad.pdf': 'FAIL ignored',
      'node_modules/server.pdf': `FAIL ${pem}`,
      'build/key.pem': pem,
      'build/out.pdf': 'FAIL in build output',
      'bad.pdf': 'FAIL the control',
    })
    const { data, report } = await buildIndex(root, null, { extractor: x })
    expect(x.calls).toEqual(['FAIL the control'])
    expect(data.unindexed).toEqual([
      { path: 'bad.pdf', revision: expect.any(String), reason: 'failed' },
    ])
    expect(report.skipped).toEqual({
      ...emptySkipCounts(),
      // id_rsa.pdf
      secret: 1,
      // .hidden.pdf, .gitignore
      hidden: 2,
      // Private/bad.pdf
      ignored: 1,
      // node_modules/, build/
      dependency: 2,
      // package.json
      type: 1,
      failed: 1,
    })
    expect(JSON.stringify(data)).not.toContain('MIIE')
    // Nor in the list's overview: only the control is counted, and nothing
    // excluded is named or counted there.
    const overview = new FolderSearchIndex(data).list('Proj')
    expect(overview.ok && overview.text.split('\n').slice(0, 2)).toEqual([
      'Folder: Proj (project) · 0 files',
      "Not searchable: 1 couldn't be read, 1 of an unsupported type.",
    ])
  })
})

describe('documents: secrets redacted in the index, search, excerpt and reads', () => {
  const AWS = 'AKIA' + 'IOSFODNN7EXAMPLE'
  const SK = 'sk-proj-' + 'Ab3dEf6hIj9kLm2nOp5qRs8tUv'
  const PEM_BODY = 'MIIEpAIBAAKCAQEA1c7z5Pad7OejecsQ0bu3aumJSODRqwTzgmr2oWyTqgWQ8y'
  // 24 listed words, each numbered as a list would print it.
  const PHRASE = (
    'abandon ability able about above absent absorb abstract absurd abuse access accident ' +
    'account accuse achieve acid acoustic acquire across act action actor actress actual'
  ).split(' ')
  const secretLines = [
    `Deploy notes for the harbour bucket: ${AWS}`,
    `API token ${SK}`,
    '-----BEGIN RSA PRIVATE KEY-----',
    PEM_BODY,
    '-----END RSA PRIVATE KEY-----',
  ]

  function assertClean(text: string) {
    expect(text).not.toContain(AWS)
    expect(text).not.toContain(SK)
    expect(text).not.toContain('sk\\-proj')
    expect(text).not.toContain(PEM_BODY)
    expect(text).not.toContain('abandon')
    expect(text).not.toContain('actress')
  }

  async function check(path: string, bytes: Uint8Array | ArrayBuffer) {
    const x = real()
    const { root } = folder({ [path]: bytes })
    const { data } = await buildIndex(root, null, { extractor: x })
    expect(data.notes.map((n) => n.path)).toEqual([path])
    const note = data.notes[0]
    assertClean(JSON.stringify(data))
    expect(note.redacted).toBeGreaterThanOrEqual(4)
    const index = new FolderSearchIndex(data)
    const hits = formatSearch(index.search('harbour deploy token'))
    expect(hits).toContain(path)
    assertClean(hits)
    assertClean(note.excerpt ?? '')
    expect(note.excerpt).toContain('[redacted secret]')
    const whole = await index.read(root, path, {}, x)
    expect(whole.ok).toBe(true)
    if (!whole.ok) return
    assertClean(whole.text)
    expect(whole.text).toMatch(
      /^Redacted: \d+ secrets, withheld from you; the file on disk has them\.$/m,
    )
    const first = await index.read(root, path, { startLine: 1, endLine: 1 }, x)
    expect(first.ok).toBe(true)
    if (first.ok) assertClean(first.text)
    return whole.text
  }

  it('in a PDF', async () => {
    const pdf = syntheticPdf([secretLines, PHRASE.map((w, i) => `${i + 1}. ${w}`)])
    const text = await check('Ops/keys.pdf', pdf)
    expect(text).toContain('Type: PDF')
  })

  it('in a Word document, whose Markdown escapes would otherwise hide them', async () => {
    const docx = await syntheticDocx([
      ...secretLines.map((text) => ({ text })),
      ...PHRASE.map((numbered) => ({ numbered })),
    ])
    const text = await check('Ops/keys.docx', docx)
    expect(text).toContain('Type: Word document')
  })

  it('in an HTML page, including its <title>', async () => {
    const html = new TextEncoder().encode(
      `<html><head><title>Key ${AWS}</title></head><body>${secretLines
        .map((l) => `<p>${l}</p>`)
        .join('\n')}<ol>${PHRASE.map((w) => `<li>${w}</li>`).join('\n')}</ol></body></html>`,
    )
    const text = await check('Saved/keys.html', html)
    expect(text).toContain('Type: HTML')
  })

  // Saved pages are minified: no whitespace between blocks or cells.
  it('in a minified HTML page, where blocks and cells run together', async () => {
    const google = 'AIza' + 'SyA1234567890abcdefghijklmnopqrstuv'
    const html = new TextEncoder().encode(
      `<table><tr><td>${AWS}</td><td>Prod</td></tr></table>` +
        `<p>harbour key</p><p>${google}</p><p>next</p>` +
        `<ol>${PHRASE.slice(0, 12)
          .map((w) => `<li>${w}</li>`)
          .join('')}</ol>`,
    )
    const { root } = folder({ 'min.html': html })
    const { data, report } = await buildIndex(root, null, { extractor: real() })
    const json = JSON.stringify(data)
    expect(json).not.toContain(AWS)
    expect(json).not.toContain(google)
    expect(json).not.toContain('abandon')
    expect(report.redacted).toBe(3)
  })

  it('titles an HTML page from its redacted <title>', async () => {
    const { root } = folder({
      'p.html': `<title>Key ${AWS}</title><p>body text</p>`,
    })
    const { data } = await buildIndex(root, null, { extractor: real() })
    expect(data.notes[0].title).toBe('Key [redacted secret]')
  })
})

describe('documents: reads', () => {
  it('reads a PDF by its extracted lines, a page to a line', async () => {
    const x = real()
    const { root } = folder({
      'r.pdf': syntheticPdf([['Page one', 'continues'], ['Page two'], ['Page three']]),
    })
    const { data } = await buildIndex(root, null, { extractor: x })
    const index = new FolderSearchIndex(data)
    const whole = await index.read(root, 'r.pdf', {}, x)
    expect(whole.ok && whole.text).toBe(
      'Path: r.pdf\nType: PDF\n\nPage one continues\n\nPage two\n\nPage three',
    )
    const part = await index.read(root, 'r.pdf', { startLine: 3, endLine: 3 }, x)
    expect(part.ok && part.text).toBe('Path: r.pdf\nType: PDF\nLines: 3–3 of 5\n\nPage two')
  })

  it('splits a page too long for one read, so every part of it can be read', async () => {
    const x = scripted()
    const page = Array.from({ length: 3_000 }, (_, i) => `w${i}`).join(' ')
    const { root } = folder({ 'dense.pdf': `${page}\n\nlast page` })
    const index = new FolderSearchIndex((await buildIndex(root, null, { extractor: x })).data)
    let text = ''
    let start = 1
    for (let reads = 0; reads < 10; reads++) {
      const out = await index.read(root, 'dense.pdf', { startLine: start }, x)
      expect(out.ok).toBe(true)
      if (!out.ok) return
      expect(out.text.length).toBeLessThanOrEqual(READ_WINDOW_CHARS)
      expect(out.text).not.toContain('longer than one read can show')
      const body = out.text.slice(out.text.indexOf('\n\n') + 2)
      const next = /Call folder__read with startLine (\d+) to read the rest/.exec(out.text)
      text += `${next ? body.slice(0, body.lastIndexOf('\n\n[This is only part')) : body}\n`
      if (!next) break
      start = Number(next[1])
    }
    // Every word of the page, in order, and then the last page.
    expect(text.replace(/\s+/g, ' ').trim()).toBe(`${page} last page`)
  })

  it('lists no wikilinks for a document, whatever its text holds', async () => {
    const x = scripted()
    const { root } = folder({ 'w.pdf': 'see [[Other]]', 'Other.md': 'x' })
    const { data } = await buildIndex(root, null, { extractor: x })
    const out = await new FolderSearchIndex(data).read(root, 'w.pdf', {}, x)
    expect(out.ok && out.text).toBe('Path: w.pdf\nType: PDF\n\nsee [[Other]]')
  })

  it('says why a document that read before cannot be read now', async () => {
    const x = scripted()
    const { fs, root } = folder({ 'a.pdf': 'text', 'b.pdf': 'text', 'c.pdf': 'text' })
    const index = new FolderSearchIndex((await buildIndex(root, null, { extractor: x })).data)
    fs.write('a.pdf', 'FAIL')
    fs.write('b.pdf', 'SCAN')
    fs.writeBytes('c.pdf', new Uint8Array(FOLDER_MAX_DOCUMENT_BYTES + 1))
    expect(await index.read(root, 'a.pdf', {}, x)).toEqual({
      ok: false,
      reason: 'unreadable',
      cause: 'failed',
    })
    expect(await index.read(root, 'b.pdf', {}, x)).toEqual({
      ok: false,
      reason: 'unreadable',
      cause: 'notext',
    })
    expect(await index.read(root, 'c.pdf', {}, x)).toEqual({
      ok: false,
      reason: 'too-large',
      limit: FOLDER_MAX_DOCUMENT_BYTES,
    })
  })

  it('reads a document at exactly its size cap', async () => {
    const x = { ...scripted(), extract: async () => ({ ok: true as const, text: 'fine' }) }
    const { root } = folder({ 'a.pdf': new Uint8Array(FOLDER_MAX_DOCUMENT_BYTES) })
    const { data } = await buildIndex(root, null, { extractor: x })
    expect((await new FolderSearchIndex(data).read(root, 'a.pdf', {}, x)).ok).toBe(true)
  })

  it('refuses to read a document with no extractor, rather than reading its bytes as text', async () => {
    const x = scripted()
    const { root } = folder({ 'a.pdf': 'text' })
    const index = new FolderSearchIndex((await buildIndex(root, null, { extractor: x })).data)
    await expect(index.read(root, 'a.pdf')).rejects.toThrow('needs an extractor')
  })
})

describe('titleOf', () => {
  it("takes a note's or Word document's first heading, after frontmatter", () => {
    expect(titleOf('a.md', 'markdown', '---\ntitle: x\n---\nintro\n## The plan ##\n# Later')).toBe(
      'The plan',
    )
    expect(titleOf('a.docx', 'docx', '# Offer letter\n\nbody')).toBe('Offer letter')
    expect(titleOf('a.txt', 'text', 'no heading here')).toBeUndefined()
  })

  it("leaves a PDF untitled: its metadata title is mostly the tool's", () => {
    expect(titleOf('a.pdf', 'pdf', '# Looks like a heading')).toBeUndefined()
  })

  it("uses an HTML page's own title, one line, and redacts it", () => {
    expect(titleOf('p.html', 'html', 'ignored', ' Page\n  title ')).toBe('Page title')
    expect(titleOf('p.html', 'html', '# ignored')).toBeUndefined()
    expect(titleOf('p.html', 'html', 'x', `Key ${'AKIA' + 'IOSFODNN7EXAMPLE'}`)).toBe(
      'Key [redacted secret]',
    )
  })

  it('is absent when it would only repeat the file name', () => {
    expect(titleOf('Dir/Plan.md', 'markdown', '# Plan\nbody')).toBeUndefined()
    expect(titleOf('p.html', 'html', 'x', 'p')).toBeUndefined()
  })

  it('caps a long heading', () => {
    expect(titleOf('a.md', 'markdown', `# ${'t'.repeat(300)}`)).toHaveLength(120)
  })
})

describe('excerptOf', () => {
  it('starts after frontmatter and leading headings', () => {
    expect(
      excerptOf('markdown', '---\ntags: [a]\n---\n\n# Title\n## Sub\n\nFirst   words\nhere.'),
    ).toBe('First words here.')
  })

  it('accepts YAML\'s "..." as the end of frontmatter, and a BOM before it', () => {
    expect(excerptOf('markdown', '﻿---\na: 1\n...\nbody')).toBe('body')
  })

  it('is absent for a note that is only frontmatter, or only headings', () => {
    expect(excerptOf('markdown', '---\ntitle: Only\ntags: []\n---\n')).toBeUndefined()
    expect(excerptOf('markdown', '---\n---')).toBeUndefined()
    expect(excerptOf('markdown', '# A\n\n## B\n')).toBeUndefined()
    expect(excerptOf('markdown', '')).toBeUndefined()
  })

  it('treats frontmatter as text outside Markdown', () => {
    expect(excerptOf('text', '---\na: 1\n---\nbody')).toBe('--- a: 1 --- body')
  })

  it('keeps an unclosed frontmatter block as text', () => {
    expect(excerptOf('markdown', '---\nnot closed\nbody')).toBe('--- not closed body')
  })

  it('cuts a long body at a word, with an ellipsis', () => {
    const words = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ')
    const out = excerptOf('pdf', words)!
    expect(out.endsWith('…')).toBe(true)
    expect(out.length).toBeLessThanOrEqual(EXCERPT_CHARS + 1)
    expect(words.startsWith(out.slice(0, -1))).toBe(true)
    expect(words[out.length - 1]).toBe(' ')
    expect(EXCERPT_CHARS).toBe(100)
  })

  it('cuts one long word at the limit', () => {
    expect(excerptOf('pdf', 'x'.repeat(300))).toBe(`${'x'.repeat(EXCERPT_CHARS)}…`)
  })

  it('keeps a body of exactly the limit whole', () => {
    expect(excerptOf('pdf', 'x'.repeat(EXCERPT_CHARS))).toBe('x'.repeat(EXCERPT_CHARS))
  })
})

describe('documents: budget boundaries agree on every path', () => {
  const limits = { documentChars: 1_000, documentsChars: 60 }

  it('keeps a document that fills the budget exactly, on the build and every check after', async () => {
    const { root } = folder({ 'a.pdf': 'a'.repeat(60) })
    const first = await buildIndex(root, null, { extractor: scripted(), limits })
    expect(first.data.notes.map((n) => n.path)).toEqual(['a.pdf'])
    const x = scripted()
    const next = await buildIndex(root, first.data, { extractor: x, limits })
    expect(next.report).toMatchObject({ reused: 1 })
    expect(next.report.skipped.budget).toBe(0)
    expect(next.data.notes.map((n) => n.path)).toEqual(['a.pdf'])
    expect(x.calls).toEqual([])
  })

  it('extracts a recorded document whose length exactly fills the room left', async () => {
    const { fs, root } = folder({ 'a.pdf': 'a'.repeat(30), 'b.pdf': 'b'.repeat(40) })
    const first = await buildIndex(root, null, { extractor: scripted(), limits })
    expect(first.data.unindexed).toEqual([
      { path: 'b.pdf', revision: expect.any(String), reason: 'budget', chars: 40 },
    ])
    // a.pdf shrinks to leave exactly b.pdf's 40.
    fs.write('a.pdf', 'a'.repeat(20))
    const x = scripted()
    const next = await buildIndex(root, first.data, { extractor: x, limits })
    expect(x.calls.map((c) => c[0])).toEqual(['a', 'b'])
    expect(next.data.notes.map((n) => n.path)).toEqual(['a.pdf', 'b.pdf'])
  })

  it('keeps the record of a document that would fit, once the budget is already full', async () => {
    const { fs, root } = folder({ 'a.pdf': 'a'.repeat(50), 'c.pdf': 'c'.repeat(20) })
    const first = await buildIndex(root, null, { extractor: scripted(), limits })
    expect(first.data.unindexed.map((u) => [u.path, u.reason, u.chars])).toEqual([
      ['c.pdf', 'budget', 20],
    ])
    // A new, bigger document before them fills the budget on its own.
    fs.write('0.pdf', '0'.repeat(70))
    const x = scripted()
    const next = await buildIndex(root, first.data, { extractor: x, limits })
    expect(next.data.unindexed).toContainEqual({
      path: 'c.pdf',
      revision: expect.any(String),
      reason: 'budget',
      chars: 20,
    })
    expect(x.calls.map((c) => c[0])).toEqual(['0'])
  })

  it('records a truncated document by the length it would index, not its whole text', async () => {
    const { root } = folder({ 'a.pdf': 'a'.repeat(50), 'b.pdf': 'b'.repeat(500) })
    const { data } = await buildIndex(root, null, {
      extractor: scripted(),
      limits: { documentChars: 30, documentsChars: 50 },
    })
    expect(data.unindexed).toEqual([
      { path: 'b.pdf', revision: expect.any(String), reason: 'budget', chars: 30 },
    ])
  })
})

describe('documents: recorded failures follow the file', () => {
  it('saves a failure again when the file changed but still fails the same way', async () => {
    const { fs, root } = folder({ 'slow.pdf': 'SLOW one' })
    const first = await buildIndex(root, null, { extractor: scripted() })
    fs.write('slow.pdf', 'SLOW two')
    const next = await buildIndex(root, first.data, { extractor: scripted() })
    expect(next.report.unindexedChanged).toBe(true)
    expect(next.data.unindexed[0].revision).not.toBe(first.data.unindexed[0].revision)
    // Saved, so the check after that doesn't extract it again.
    const x = scripted()
    await buildIndex(root, next.data, { extractor: x })
    expect(x.calls).toEqual([])
  })
})

describe('titles and excerpts are built from redacted text', () => {
  it('never keeps a secret in a heading used as the title', async () => {
    const key = 'sk-ant-api03-' + 'Ab3dEf6hIj9kLm2nOp5qRs8tUvWx'
    const { root } = folder({ 'Deploy.md': `# Deploy ${key}\nbody` })
    const { data } = await buildIndex(root, null, { extractor: scripted() })
    expect(data.notes[0].title).toBe('Deploy [redacted secret]')
    expect(JSON.stringify(data)).not.toContain('Ab3dEf6h')
  })
})

describe('frontmatter, headings and excerpts: edge cases', () => {
  it('ends frontmatter at its own closing line, not at a later rule', () => {
    expect(excerptOf('markdown', '---\na: 1\n---\nIntro text\n\n---\n\nMore')).toBe(
      'Intro text --- More',
    )
  })

  it('reads CRLF frontmatter, and a closing line with trailing spaces', () => {
    expect(excerptOf('markdown', '---\r\ntitle: x\r\n---\r\nBody')).toBe('Body')
    expect(excerptOf('markdown', '---\na: 1\n---  \nBody')).toBe('Body')
  })

  it('keeps an Obsidian #tag line in the excerpt: it is not a heading', () => {
    expect(excerptOf('markdown', '#project\nBody')).toBe('#project Body')
  })

  it('takes the title after frontmatter, whose YAML comments look like headings', () => {
    expect(titleOf('a.md', 'markdown', '---\n# not a title\nk: v\n---\n# Real\nbody')).toBe('Real')
  })

  it('does not take an indented code line for a heading', () => {
    expect(titleOf('a.md', 'markdown', '    # code\n# Real')).toBe('Real')
    expect(titleOf('a.md', 'markdown', '   # Three spaces')).toBe('Three spaces')
  })

  it('cuts at the limit, not at an early space, when a long word follows it', () => {
    const out = excerptOf('pdf', `ab ${'x'.repeat(200)}`)!
    expect(out).toBe(`ab ${'x'.repeat(EXCERPT_CHARS - 3)}…`)
  })

  it('cuts at a space past the halfway mark', () => {
    const words = `${'y'.repeat(60)} ${'z'.repeat(80)}`
    expect(excerptOf('pdf', words)).toBe(`${'y'.repeat(60)}…`)
  })
})

describe('reads: edges', () => {
  it('reads an empty note as empty, not as a bad range', async () => {
    const { root } = folder({ 'Empty.md': '' })
    const index = new FolderSearchIndex(
      (await buildIndex(root, null, { extractor: scripted() })).data,
    )
    expect(await index.read(root, 'Empty.md')).toEqual({
      ok: true,
      text: 'Path: Empty.md\nType: Markdown\n\n',
    })
  })

  it("doesn't count a document's own spelling of the marker as a secret", async () => {
    const x = scripted()
    const { root } = folder({
      'about.pdf': 'Secrets show as [redacted secret] in reads.\n\nline two',
    })
    const index = new FolderSearchIndex((await buildIndex(root, null, { extractor: x })).data)
    const out = await index.read(root, 'about.pdf', { startLine: 1, endLine: 1 }, x)
    expect(out.ok && out.text).not.toContain('Redacted:')
  })

  it('stays under the window with a full header of links and a redaction', async () => {
    const links = Array.from({ length: 25 }, (_, i) => `[[A long linked note name number ${i}]]`)
    const body = `${links.join(' ')} ${'AKIA' + 'IOSFODNN7EXAMPLE'}\n${Array.from(
      { length: 300 },
      (_, i) => `line ${i} ${'word '.repeat(8)}`,
    ).join('\n')}`
    const { root } = folder({ 'Hub.md': body })
    const index = new FolderSearchIndex(
      (await buildIndex(root, null, { extractor: scripted() })).data,
    )
    const out = await index.read(root, 'Hub.md')
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.text).toContain('Links (25):')
    expect(out.text).toContain('Redacted: 1 secret')
    expect(out.text.length).toBeLessThanOrEqual(READ_WINDOW_CHARS)
  })
})

describe('wrapLines', () => {
  it('splits at the last space at or before the limit, dropping that space', () => {
    expect(wrapLines(['aaaa bbbb'], 4)).toEqual(['aaaa', 'bbbb'])
    expect(wrapLines(['aaa bbb'], 3)).toEqual(['aaa', 'bbb'])
    expect(wrapLines(['a bb ccc'], 5)).toEqual(['a bb', 'ccc'])
  })

  it('cuts a line with no space at the limit, and leaves short lines alone', () => {
    expect(wrapLines(['xxxxxxxxxx', 'ok'], 4)).toEqual(['xxxx', 'xxxx', 'xx', 'ok'])
    expect(wrapLines([''], 4)).toEqual([''])
  })

  it('splits documents at DOCUMENT_LINE_CHARS, inside one read', () => {
    expect(DOCUMENT_LINE_CHARS).toBe(8_000)
    expect(DOCUMENT_LINE_CHARS).toBeLessThan(READ_WINDOW_CHARS - 1_000)
  })
})

describe('excerptOf: the halfway boundary', () => {
  it('cuts at the limit when the last space sits exactly halfway', () => {
    const body = `${'h'.repeat(EXCERPT_CHARS / 2)} ${'t'.repeat(60)}`
    expect(excerptOf('pdf', body)).toBe(`${body.slice(0, EXCERPT_CHARS)}…`)
  })
})

describe('documents: a file gone between the walk and its read', () => {
  it('counts it as gone, with no note and no record', async () => {
    const gone = () => Promise.reject(new DOMException('gone', 'NotFoundError'))
    const file = (name: string) => ({
      kind: 'file' as const,
      name,
      getFile: async () => ({ size: 4, lastModified: 1, text: gone, arrayBuffer: gone }),
    })
    const root: FolderDirectory = {
      kind: 'directory',
      name: 'V',
      async *entries() {
        yield ['a.pdf', file('a.pdf')]
        yield ['b.md', file('b.md')]
      },
      getDirectoryHandle: async () => {
        throw new DOMException('none', 'NotFoundError')
      },
      getFileHandle: async (name: string) => file(name),
    }
    const { data, report } = await buildIndex(root, null, { extractor: scripted() })
    expect(data.notes).toEqual([])
    expect(data.unindexed).toEqual([])
    expect(report.skipped.gone).toBe(2)
  })
})
