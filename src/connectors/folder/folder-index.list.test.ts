import { describe, expect, it } from 'vitest'

import { createFakeFs } from '../../persistence/mirror/test-helpers.ts'
import type { DocumentExtractor, Extracted } from './extract.ts'
import {
  buildIndex,
  FOLDER_LIST_CHARS,
  FOLDER_LIST_DEFAULT,
  FOLDER_LIST_MAX,
  FolderSearchIndex,
  notSearchable,
  type FolderIndexData,
} from './folder-index.ts'
import { emptySkipCounts, type FolderDirectory } from './walk.ts'

/** Bytes starting FAIL / SCAN / SLOW give those outcomes; anything else is its own text. */
const extractor: DocumentExtractor = {
  async extract(_kind, bytes): Promise<Extracted> {
    const text = new TextDecoder().decode(bytes)
    if (text.startsWith('FAIL')) return { ok: false, reason: 'failed' }
    if (text.startsWith('SCAN')) return { ok: false, reason: 'notext' }
    if (text.startsWith('SLOW')) return { ok: false, reason: 'timeout' }
    return { ok: true, text }
  },
  dispose() {},
}

async function indexed(files: Record<string, string>, name = 'Vault') {
  const fs = createFakeFs(name)
  for (const [path, text] of Object.entries(files)) fs.write(path, text)
  const root = fs.root as unknown as FolderDirectory
  const { data } = await buildIndex(root, null, { extractor })
  return { fs, root, data, index: new FolderSearchIndex(data) }
}

function textOf(out: ReturnType<FolderSearchIndex['list']>): string {
  if (!out.ok) throw new Error(`not ok: ${out.reason}`)
  return out.text
}

/** The team demo's vault, as far as its shape and its planted secrets go. */
const DEMO = {
  '.obsidian/app.json': '{}',
  'Home.md': '---\ntags: [home]\n---\n# Home\nWelcome to the vault. See [[Garden]].',
  'Garden.md': '# Garden\nTomatoes need water every morning.',
  'Infra/Test wallet.md':
    '# Test wallet\nabandon ability able about above absent absorb abstract absurd abuse access accident',
  'Infra/Deploy keys.md': `# Deploy keys\nAWS ${'AKIA' + 'IOSFODNN7EXAMPLE'} for the bucket.`,
  'Projects/sk-learn notes.md': '# sk-learn notes\nPipelines and cross-validation.',
  'build/Build log.md': '# Build log\nBuilt fine.',
  'server.pem': '-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----',
}

describe('folder__list: the overview', () => {
  it('shows a folder small enough for one list whole: every file, nothing excluded', async () => {
    const { index } = await indexed(DEMO, 'secret-test-vault')
    expect(textOf(index.list('secret-test-vault'))).toBe(
      [
        'Folder: secret-test-vault (vault) · 6 files in all: 6 Markdown',
        '',
        'All files (6):',
        '- path: Garden.md',
        '  Garden · Markdown · 43 B · modified 1970-01-01',
        '  excerpt: Tomatoes need water every morning.',
        '- path: Home.md',
        '  Home · Markdown · 65 B · modified 1970-01-01',
        '  excerpt: Welcome to the vault. See [[Garden]].',
        '- path: Infra/Deploy keys.md',
        '  Deploy keys · Markdown · 54 B · modified 1970-01-01',
        '  excerpt: AWS [redacted secret] for the bucket.',
        '- path: Infra/Test wallet.md',
        '  Test wallet · Markdown · 98 B · modified 1970-01-01',
        '  excerpt: [redacted secret]',
        '- path: Projects/sk-learn notes.md',
        '  sk-learn notes · Markdown · 48 B · modified 1970-01-01',
        '  excerpt: Pipelines and cross-validation.',
        '- path: build/Build log.md',
        '  Build log · Markdown · 23 B · modified 1970-01-01',
        '  excerpt: Built fine.',
        '',
        'Use folder__read with a path to read a file; read several at once.',
      ].join('\n'),
    )
  })

  it('shows top-level folders and the files at the top when every file would not fit', async () => {
    const { index } = await indexed(DEMO, 'secret-test-vault')
    expect(textOf(index.list('secret-test-vault', undefined, 5))).toBe(
      [
        'Folder: secret-test-vault (vault) · 6 files in all: 6 Markdown',
        '',
        'Folders (3):',
        '- Infra/ · 2 files',
        '- Projects/ · 1 file',
        '- build/ · 1 file',
        '',
        'Files at the top (2):',
        '- path: Garden.md',
        '  Garden · Markdown · 43 B · modified 1970-01-01',
        '  excerpt: Tomatoes need water every morning.',
        '- path: Home.md',
        '  Home · Markdown · 65 B · modified 1970-01-01',
        '  excerpt: Welcome to the vault. See [[Garden]].',
        '',
        'Use folder__read with a path to read a file; read several at once.',
      ].join('\n'),
    )
  })

  it('never names a secret, a key file or a hidden folder, even as a count', async () => {
    const { index } = await indexed(DEMO)
    const out = textOf(index.list('Vault')) + textOf(index.list('Vault', 'Infra'))
    for (const leak of ['server', '.pem', '.obsidian', 'AKIA', 'abandon', 'Not searchable']) {
      expect(out).not.toContain(leak)
    }
    expect(out).toContain('[redacted secret]')
  })

  it('counts files by type, and says what could not be searched, by reason and never by name', async () => {
    const { index } = await indexed({
      'package.json': '{}',
      'a.md': 'a',
      'b.pdf': 'bee pdf',
      'c.docx': 'sea docx',
      'd.html': 'dee html',
      'e.txt': 'e',
      'scan1.pdf': 'SCAN',
      'scan2.pdf': 'SCAN',
      'broken.docx': 'FAIL',
      'slow.pdf': 'SLOW',
      'photo.png': 'png',
      'src/index.ts': 'code',
      '.env': 'SECRET=1',
      id_rsa: 'key',
      '.gitignore': 'private/\n',
      'private/x.md': 'x',
      'node_modules/dep/README.md': 'dep',
    })
    const out = textOf(index.list('Proj'))
    expect(out.split('\n').slice(0, 2)).toEqual([
      'Folder: Proj (project) · 5 files in all: 1 Markdown, 1 text, 1 PDF, 1 Word, 1 HTML',
      "Not searchable: 2 scanned PDFs (no text), 1 couldn't be read, 1 took too long to read, " +
        "1 code file (code isn't searched yet), " +
        '2 of unsupported types (images, spreadsheets and others).',
    ])
    for (const leak of [
      'scan1',
      'scan2',
      'broken',
      'slow',
      'photo',
      'index.ts',
      'env',
      'id_rsa',
      'private',
      'node_modules',
      'secret',
      'hidden',
      'ignored',
      'dependenc',
    ]) {
      expect(out.toLowerCase()).not.toContain(leak.toLowerCase())
    }
  })

  it('lists no Not searchable line when everything was searchable', async () => {
    const { index } = await indexed({ 'a.md': 'a', '.hidden.md': 'h' })
    expect(textOf(index.list('V'))).not.toContain('Not searchable')
  })
})

describe('notSearchable', () => {
  const base = async () => (await indexed({ 'a.md': 'a' })).data
  const withSkips = async (
    skipped: Partial<FolderIndexData['skipped']>,
    more: Partial<FolderIndexData> = {},
  ) => {
    const data = await base()
    return notSearchable({ ...data, ...more, skipped: { ...emptySkipCounts(), ...skipped } })
  }

  it('names every reason a file could not be searched', async () => {
    expect(
      await withSkips({
        notext: 9,
        size: 2,
        failed: 3,
        timeout: 4,
        budget: 5,
        code: 6,
        type: 7,
        name: 8,
      }),
    ).toBe(
      "Not searchable: 9 documents with no text (scans), 2 too large, 3 couldn't be read, " +
        '4 took too long to read, 5 over the index size limit, ' +
        "6 code files (code isn't searched yet), " +
        '7 of unsupported types (images, spreadsheets and others), ' +
        "8 with names that can't be read.",
    )
  })

  it('says one of each in the singular', async () => {
    expect(
      await withSkips({
        notext: 1,
        size: 1,
        failed: 1,
        timeout: 1,
        budget: 1,
        code: 1,
        type: 1,
        name: 1,
      }),
    ).toBe(
      "Not searchable: 1 document with no text (a scan), 1 too large, 1 couldn't be read, " +
        '1 took too long to read, 1 over the index size limit, ' +
        "1 code file (code isn't searched yet), 1 of an unsupported type, " +
        "1 with a name that can't be read.",
    )
    const scan = { path: 'a.pdf', revision: '1:1', reason: 'notext' as const }
    expect(await withSkips({ notext: 1 }, { unindexed: [scan] })).toBe(
      'Not searchable: 1 scanned PDF (no text).',
    )
  })

  it('never counts what the user or the rules excluded', async () => {
    expect(await withSkips({ hidden: 3, ignored: 4, dependency: 5, secret: 6, gone: 7 })).toBeNull()
  })

  it('says the scans are PDFs only when every one is', async () => {
    const one = (path: string) => ({ path, revision: '1:1', reason: 'notext' as const })
    expect(await withSkips({ notext: 2 }, { unindexed: [one('a.pdf'), one('b.PDF')] })).toBe(
      'Not searchable: 2 scanned PDFs (no text).',
    )
    expect(await withSkips({ notext: 2 }, { unindexed: [one('a.pdf'), one('b.docx')] })).toBe(
      'Not searchable: 2 documents with no text (scans).',
    )
  })

  it('says when the walk stopped early', async () => {
    expect(await withSkips({}, { stopped: 'notes' })).toBe(
      'Not searchable: the rest past the 10,000-file limit.',
    )
    expect(await withSkips({}, { stopped: 'scan' })).toBe(
      'Not searchable: the rest of a folder too large to scan fully.',
    )
  })
})

describe('folder__list: a folder', () => {
  const files = {
    'Projects/Plan.md': '# The plan\nShip it.',
    'Projects/Old/2024.md': 'old',
    'Projects/Old/Deep/x.md': 'deep',
    'Projects/report.pdf': 'Quarterly numbers.',
    'Top.md': 'top',
  }

  it("lists that folder's subfolders with their counts, and its own files", async () => {
    const { index } = await indexed(files)
    expect(textOf(index.list('Vault', 'Projects'))).toBe(
      [
        'Folder: Projects/ · 4 files in all: 3 Markdown, 1 PDF',
        '',
        'Folders (1):',
        '- Projects/Old/ · 2 files',
        '',
        'Files here (2):',
        '- path: Projects/Plan.md',
        '  The plan · Markdown · 19 B · modified 1970-01-01',
        '  excerpt: Ship it.',
        '- path: Projects/report.pdf',
        '  report · PDF · 18 B · modified 1970-01-01',
        '  excerpt: Quarterly numbers.',
        '',
        'Use folder__read with a path to read a file; read several at once.',
      ].join('\n'),
    )
  })

  it('takes the path with or without slashes around it', async () => {
    const { index } = await indexed(files)
    const want = textOf(index.list('Vault', 'Projects/Old'))
    expect(textOf(index.list('Vault', 'Projects/Old/'))).toBe(want)
    expect(textOf(index.list('Vault', '/Projects/Old'))).toBe(want)
    expect(want).toContain('- Projects/Old/Deep/ · 1 file')
  })

  it('gives the overview for no path, an empty one, or just a slash', async () => {
    const { index } = await indexed(files)
    const want = textOf(index.list('Vault'))
    expect(textOf(index.list('Vault', ''))).toBe(want)
    expect(textOf(index.list('Vault', '/'))).toBe(want)
    expect(want.startsWith('Folder: Vault (vault)')).toBe(true)
  })

  it.each([
    ['a missing folder', 'Nope'],
    ['a case change', 'projects'],
    ['traversal', 'Projects/../Top'],
    ['a dot segment', './Projects'],
    ['a doubled slash', 'Projects//Old'],
    ['a backslash', 'Projects\\Old'],
    ['a prefix of a name', 'Proj'],
  ])('refuses %s', async (_label, path) => {
    const { index } = await indexed(files)
    expect(index.list('Vault', path)).toEqual({ ok: false, reason: 'not-found' })
  })

  it('says a file is a file', async () => {
    const { index } = await indexed(files)
    expect(index.list('Vault', 'Projects/Plan.md')).toEqual({ ok: false, reason: 'is-file' })
  })

  it('lists a decomposed (macOS) folder name, found by either spelling', async () => {
    const nfd = 'Café'
    const { root, index } = await indexed({ [`${nfd}/menu.md`]: 'menu' })
    const out = textOf(index.list('Vault', 'Café'))
    expect(textOf(index.list('Vault', nfd))).toBe(out)
    // The header spells it as the index does, whichever spelling was asked for.
    expect(out.split('\n')[0]).toBe(`Folder: ${nfd}/ · 1 file in all: 1 Markdown`)
    // Small enough to show whole: its file's path, spelled as the index has it.
    expect(textOf(index.list('Vault'))).toContain(`- path: ${nfd}/menu.md`)
    // And its file's listed path reads back.
    const path = /^- path: (.+)$/m.exec(out)![1]
    expect((await index.read(root, path)).ok).toBe(true)
  })
})

describe('folder__list: every listed path reads back', () => {
  it('round-trips each file and each folder the list gives', async () => {
    const { root, index } = await indexed({
      ...DEMO,
      'Docs/brief.pdf': 'A brief.',
      'Docs/Sub/page.html': 'A page.',
      'Café notes.md': 'nfd',
    })
    const seen: string[] = []
    const walk = async (path?: string) => {
      const out = textOf(index.list('Vault', path))
      for (const m of out.matchAll(/^- path: (.+)$/gm)) {
        seen.push(m[1])
        expect((await index.read(root, m[1], {}, extractor)).ok).toBe(true)
      }
      for (const m of out.matchAll(/^- (.+)\/ · \d+ files?$/gm)) await walk(m[1])
    }
    await walk()
    expect(seen.sort()).toEqual(index.data.notes.map((n) => n.path).sort())
  })
})

describe('folder__list: caps', () => {
  function many(n: number, prefix = '', body = (i: number) => `note ${i}`) {
    const files: Record<string, string> = {}
    for (let i = 0; i < n; i++) files[`${prefix}n${String(i).padStart(3, '0')}.md`] = body(i)
    return files
  }

  it(`shows ${FOLDER_LIST_DEFAULT} entries by default, then says how many more`, async () => {
    const { index } = await indexed(many(45))
    const out = textOf(index.list('Vault'))
    expect(out.match(/^- path: /gm)).toHaveLength(FOLDER_LIST_DEFAULT)
    expect(out).toContain(
      '[5 more not shown: list a subfolder to see them, or use folder__search.]',
    )
    expect(out).toContain('Files at the top (45):')
  })

  it('counts folders as entries, shown before files', async () => {
    const files = many(3)
    for (let i = 0; i < 3; i++) files[`Dir${i}/a.md`] = 'a'
    const { index } = await indexed(files)
    const out = textOf(index.list('Vault', undefined, 4))
    expect(out.match(/^- Dir\d\/ /gm)).toHaveLength(3)
    expect(out.match(/^- path: /gm)).toHaveLength(1)
    expect(out).toContain('[2 more not shown')
  })

  it.each([
    [0, 1],
    [-5, 1],
    [1.9, 1],
    [59, 59],
    [60, 60],
    [61, FOLDER_LIST_MAX],
    [Number.NaN, FOLDER_LIST_DEFAULT],
    [Number.POSITIVE_INFINITY, FOLDER_LIST_DEFAULT],
  ])('takes a limit of %s as %s', async (limit, shown) => {
    const { index } = await indexed(many(70))
    const out = textOf(index.list('Vault', undefined, limit))
    expect(out.match(/^- path: /gm)).toHaveLength(shown)
  })

  it('has no more line when everything fits', async () => {
    const { index } = await indexed(many(FOLDER_LIST_DEFAULT))
    expect(textOf(index.list('Vault'))).not.toContain('more not shown')
  })

  it('stays under its character budget however long the paths and excerpts run', async () => {
    const deep = `${'Long folder name '.repeat(8).trim()}/`.repeat(3)
    const { index } = await indexed(
      many(60, deep, () => `# ${'A long heading '.repeat(10)}\n${'excerpt words '.repeat(20)}`),
    )
    const path = deep.slice(0, -1)
    const out = textOf(index.list('Vault', path, FOLDER_LIST_MAX))
    expect(out.length).toBeLessThanOrEqual(FOLDER_LIST_CHARS)
    const shown = out.match(/^- path: /gm)!.length
    expect(shown).toBeLessThan(60)
    expect(out).toContain(`[${60 - shown} more not shown`)
    expect(out.endsWith('Use folder__read with a path to read a file; read several at once.')).toBe(
      true,
    )
    expect(FOLDER_LIST_CHARS).toBe(10_000)
  })

  it('says so when the folder has no files', async () => {
    const { index } = await indexed({ '.hidden.md': 'h' })
    expect(textOf(index.list('Empty'))).toBe(
      [
        'Folder: Empty (vault) · 0 files',
        '',
        'No files here.',
        '',
        'Use folder__read with a path to read a file; read several at once.',
      ].join('\n'),
    )
  })
})

describe('folder__list: file entries', () => {
  it('shows the title, type, size and modified date, and an excerpt only when there is one', async () => {
    const { fs, index } = await indexed({
      'fm-only.md': '---\ntitle: x\n---\n',
      'heading-only.md': '# Just a heading',
      'big.txt': 'x'.repeat(2048),
    })
    fs.writeBytes('huge.pdf', new TextEncoder().encode(`Big ${'y'.repeat(3 * 1024 * 1024)}`))
    const out = textOf(
      new FolderSearchIndex(
        (await buildIndex(fs.root as unknown as FolderDirectory, index.data, { extractor })).data,
      ).list('Vault'),
    )
    expect(out).toContain('- path: fm-only.md\n  fm-only · Markdown · 17 B · modified ')
    expect(out).not.toMatch(/fm-only[^\n]*\n[^\n]*\n {2}excerpt/)
    expect(out).toContain('- path: heading-only.md\n  Just a heading · Markdown · 16 B')
    expect(out).toContain('- path: big.txt\n  big · Text · 2.0 KB')
    expect(out).toContain('- path: huge.pdf\n  huge · PDF · 3.0 MB')
    expect(out).toMatch(/modified \d{4}-\d{2}-\d{2}/)
  })
})

describe('folder__list: more pins', () => {
  it('says one more when exactly one entry is hidden', async () => {
    const { index } = await indexed({ 'a.md': 'a', 'b.md': 'b', 'c.md': 'c' })
    expect(textOf(index.list('V', undefined, 2))).toContain('[1 more not shown')
  })

  it('orders subfolders by path, whatever order the walk found them in', async () => {
    const { index } = await indexed({
      'a-c/x.md': 'x',
      'a/y/z.md': 'z',
      'B/q.md': 'q',
      'top.md': 't',
    })
    // Four files over a limit of three: folders, not every file.
    const out = textOf(index.list('V', undefined, 3))
    expect(out.match(/^- .+\/ · /gm)).toEqual(['- B/ · ', '- a/ · ', '- a-c/ · '])
  })

  it('never passes its character budget, however the entries fall against it', async () => {
    for (let pad = 0; pad < 40; pad++) {
      const files: Record<string, string> = {}
      for (let i = 0; i < 60; i++) {
        files[`${'d'.repeat(pad + 1)}/f${String(i).padStart(2, '0')}${'n'.repeat(60)}.md`] =
          `# ${'Title '.repeat(15)}\n${'body words '.repeat(15)}`
      }
      const { index } = await indexed(files)
      const out = textOf(index.list('V', 'd'.repeat(pad + 1), FOLDER_LIST_MAX))
      expect(out.length).toBeLessThanOrEqual(FOLDER_LIST_CHARS)
      expect(out).toContain('more not shown')
    }
  })
})

describe('folder__list: when the overview shows every file', () => {
  const nested = (n: number, body = (i: number) => `note ${i}`) => {
    const files: Record<string, string> = {}
    for (let i = 0; i < n; i++) files[`Dir${i % 3}/n${String(i).padStart(3, '0')}.md`] = body(i)
    return files
  }

  it('shows them all at exactly the limit, and folders one past it', async () => {
    const { index } = await indexed(nested(5))
    const whole = textOf(index.list('V', undefined, 5))
    expect(whole).toContain('All files (5):')
    expect(whole.match(/^- path: /gm)).toHaveLength(5)
    const folders = textOf(index.list('V', undefined, 4))
    expect(folders).not.toContain('All files')
    expect(folders).toContain('Folders (3):')
  })

  it("falls back to folders when every file would pass the list's character budget", async () => {
    const { index } = await indexed(
      // 45 entries of ~300 characters each: under the limit of 60, over 10k.
      nested(45, () => `# ${'A long heading '.repeat(6)}\n${'excerpt words '.repeat(30)}`),
    )
    const out = textOf(index.list('V', undefined, FOLDER_LIST_MAX))
    expect(out).not.toContain('All files')
    expect(out).toContain('Folders (3):')
    expect(out.length).toBeLessThanOrEqual(FOLDER_LIST_CHARS)
  })

  it('does it for the overview only: a folder asked for by path keeps its subfolders', async () => {
    const { index } = await indexed({ 'P/a.md': 'a', 'P/Sub/b.md': 'b' })
    const out = textOf(index.list('V', 'P'))
    expect(out).not.toContain('All files')
    expect(out).toContain('- P/Sub/ · 1 file')
  })
})
