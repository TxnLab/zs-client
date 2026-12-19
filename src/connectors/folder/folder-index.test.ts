import { describe, expect, it } from 'vitest'

import { createFakeFs } from '../../persistence/mirror/test-helpers.ts'
import { CHUNKER_VERSION } from '../../rag/chunk.ts'
import { formatConnectorResult } from '../chat-definitions.ts'
import { READ_WINDOW_CHARS } from '../read-window.ts'
import {
  buildIndex,
  formatSearch,
  hasUnsafeSegment,
  indexChanged,
  FOLDER_MAX_LINKS,
  FOLDER_SEARCH_MAX,
  FolderSearchIndex,
  parseIndexData,
  wikilinkTargets,
} from './folder-index.ts'
import { SECRETS_VERSION } from './secrets.ts'
import { emptySkipCounts, FOLDER_MAX_FILE_BYTES, type FolderDirectory } from './walk.ts'

function vault(files: Record<string, string>) {
  const fs = createFakeFs('Vault')
  for (const [path, text] of Object.entries(files)) fs.write(path, text)
  return { fs, root: fs.root as unknown as FolderDirectory }
}

describe('buildIndex: incremental by revision', () => {
  it('reuses unchanged notes without reading them, and re-reads only what changed', async () => {
    const { fs, root } = vault({ 'a.md': '# A\nalpha', 'b.md': '# B\nbravo', 'c.md': 'charlie' })
    const first = await buildIndex(root, null)
    expect(first.report).toMatchObject({ mode: 'full', notes: 3, added: 3, reused: 0 })
    expect(indexChanged(first.report)).toBe(true)

    fs.resetStats()
    const same = await buildIndex(root, first.data)
    expect(same.report).toMatchObject({ mode: 'incremental', reused: 3, added: 0, changed: 0 })
    expect(fs.stats().reads).toBe(0)
    expect(indexChanged(same.report)).toBe(false)

    fs.write('b.md', '# B\nbravo two')
    fs.remove('c.md')
    fs.write('d.md', 'delta')
    fs.resetStats()
    const next = await buildIndex(root, same.data)
    expect(next.report).toMatchObject({ reused: 1, changed: 1, added: 1, removed: 1, notes: 3 })
    expect(fs.stats().reads).toBe(2)
    expect(indexChanged(next.report)).toBe(true)
    expect(next.data.notes.find((n) => n.path === 'b.md')?.chunks[0].text).toContain('bravo two')
  })

  it('notices a change that kept the mtime but changed the size', async () => {
    const { fs, root } = vault({ 'a.md': 'alpha' })
    const first = await buildIndex(root, null)
    fs.writeKeepingMtime('a.md', 'alpha, longer now')
    const next = await buildIndex(root, first.data)
    expect(next.report.changed).toBe(1)
  })

  it('rebuilds in full when the stored index was chunked differently', async () => {
    const { fs, root } = vault({ 'a.md': 'alpha' })
    const first = await buildIndex(root, null)
    fs.resetStats()
    const stale = { ...first.data, chunker: CHUNKER_VERSION - 1 }
    const next = await buildIndex(root, stale)
    expect(next.report.mode).toBe('full')
    expect(fs.stats().reads).toBe(1)
    expect(parseIndexData(JSON.stringify(stale))).toBeNull()
    expect(parseIndexData(JSON.stringify(first.data))).toEqual(first.data)
  })

  it('names an untitled chunk after its note', async () => {
    const { root } = vault({ 'Ideas/Garden plan.md': 'no heading here, just text' })
    const { data } = await buildIndex(root, null)
    expect(data.notes[0].chunks[0].heading).toBe('Garden plan')
  })
})

async function indexOf(files: Record<string, string>) {
  const v = vault(files)
  const { data } = await buildIndex(v.root, null)
  return { ...v, index: new FolderSearchIndex(data) }
}

describe('search', () => {
  it('ranks by keyword across body, heading and path, with path, heading and a snippet', async () => {
    const { index } = await indexOf({
      'Recipes/Sourdough.md': '# Starter\nFeed the starter daily with flour and water.',
      'Garden.md': '# Tomatoes\nWater the tomatoes in the morning.',
      'Travel/Kyoto.md': '# Temples\nVisit Fushimi Inari early.',
    })
    const hits = index.search('sourdough starter')
    expect(hits[0]).toMatchObject({ path: 'Recipes/Sourdough.md', heading: 'Starter' })
    expect(hits[0].snippet).toContain('Feed the starter')
    expect(index.search('kyoto').map((h) => h.path)).toEqual(['Travel/Kyoto.md'])
    expect(index.search('zzzz unmatched')).toEqual([])
    expect(index.search('the and')).toEqual([]) // stopwords only
  })

  it('caps results at the limit and at two passages per note', async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 20; i++) files[`n${i}.md`] = `widget number ${i}`
    // One long note with many matching chunks.
    files['long.md'] = Array.from(
      { length: 12 },
      (_, i) => `# Part ${i}\n${'widget '.repeat(600)}`,
    ).join('\n\n')
    const { index } = await indexOf(files)
    expect(index.search('widget').length).toBe(8)
    expect(index.search('widget', 50).length).toBe(FOLDER_SEARCH_MAX)
    expect(index.search('widget', 0).length).toBe(1)
    const all = index.search('widget', FOLDER_SEARCH_MAX)
    expect(all.filter((h) => h.path === 'long.md').length).toBeLessThanOrEqual(2)
  })

  it('centres the snippet on the matching words', async () => {
    const filler = 'lorem ipsum dolor sit amet '.repeat(60)
    const { index } = await indexOf({ 'a.md': `${filler} the zeppelin landed ${filler}` })
    const [hit] = index.search('zeppelin')
    expect(hit.snippet).toContain('zeppelin')
    expect(hit.snippet.startsWith('…')).toBe(true)
    expect(hit.snippet.length).toBeLessThanOrEqual(402)
  })

  it('formats hits, and says so when nothing matched', () => {
    expect(formatSearch([])).toMatch(/^No files matched/)
    const out = formatSearch([{ path: 'a.md', heading: 'A', snippet: 's' }])
    expect(out).toContain('1. path: a.md\n   heading: A\n   snippet: s')
    expect(out).toContain('folder__read')
  })
})

describe('read: only exactly-indexed paths', () => {
  const files = {
    'Home.md':
      '# Home\nSee [[Projects/Alpha]] and [[Beta|the beta]] and ![[diagram]] and [[Nowhere]].',
    'Projects/Alpha.md': '# Alpha\nalpha body',
    'Archive/Beta.md': 'old beta',
    'Beta.md': 'beta at the top',
    'Unindexed.png': 'binary',
    '.obsidian/secret.md': 'config',
  }

  it('reads an indexed note, with its links resolved to readable paths', async () => {
    const { root, index } = await indexOf(files)
    const out = await index.read(root, 'Home.md')
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.text).toContain('Path: Home.md')
    expect(out.text).toContain('- [[Projects/Alpha]] → Projects/Alpha.md')
    // Shortest path wins for a bare name, as in Obsidian.
    expect(out.text).toContain('- [[Beta]] → Beta.md')
    expect(out.text).toContain('- [[diagram]] → not in the folder')
    expect(out.text).toContain('- [[Nowhere]] → not in the folder')
    expect(out.text).toContain('See [[Projects/Alpha]]')
  })

  it.each([
    ['an unindexed file', 'Unindexed.png'],
    ['a skipped dot-folder note', '.obsidian/secret.md'],
    ['a missing note', 'Nope.md'],
    ['parent traversal', '../Home.md'],
    ['inner traversal', 'Projects/../Home.md'],
    ['a dot segment', './Home.md'],
    ['an absolute path', '/Home.md'],
    ['a backslash path', 'Projects\\Alpha.md'],
    ['a trailing slash', 'Home.md/'],
    ['a doubled slash', 'Projects//Alpha.md'],
    ['a case change', 'home.md'],
    ['a bare name', 'Alpha'],
    ['a NUL byte', 'Home.md\0'],
    ['an empty path', ''],
  ])('refuses %s', async (_label, path) => {
    const { root, index } = await indexOf(files)
    expect(await index.read(root, path)).toEqual({ ok: false, reason: 'not-indexed' })
  })

  it('refuses non-string paths', async () => {
    const { root, index } = await indexOf(files)
    expect(await index.read(root, 42 as unknown as string)).toEqual({
      ok: false,
      reason: 'not-indexed',
    })
  })

  it('flags unsafe segments independently of the index', () => {
    for (const p of ['..', 'a/..', './a', '/a', 'a/', 'a//b', 'a\\b', 'a\0b', '']) {
      expect(hasUnsafeSegment(p)).toBe(true)
    }
    expect(hasUnsafeSegment('a/b.md')).toBe(false)
    expect(hasUnsafeSegment('a..b.md')).toBe(false)
  })

  it('matches a composed spelling of a decomposed (macOS) name', async () => {
    const nfd = 'Café.md'
    const { root, index } = await indexOf({ [nfd]: 'coffee notes' })
    const out = await index.read(root, 'Café.md')
    expect(out.ok && out.text).toContain(`Path: ${nfd}`)
  })

  it('resolves a bare link to a decomposed (macOS) name in a subfolder', async () => {
    const nfd = 'Places/Cafe\u0301.md'
    const { root, index } = await indexOf({
      [nfd]: 'coffee',
      'Home.md': 'See [[Caf\u00e9]] and [[Cafe\u0301]].',
    })
    const out = await index.read(root, 'Home.md')
    expect(out.ok && out.text).toContain(`- [[Caf\u00e9]] → ${nfd}`)
    expect(out.ok && out.text).toContain(`- [[Cafe\u0301]] → ${nfd}`)
  })

  it('reads a decomposed path echoed back exactly as search printed it', async () => {
    const nfd = 'Cafe\u0301.md'
    const { root, index } = await indexOf({ [nfd]: 'coffee notes' })
    expect((await index.read(root, nfd)).ok).toBe(true)
  })

  it('rejects a permission error from the folder instead of calling the note gone', async () => {
    const { root, index } = await indexOf({ 'a.md': 'a' })
    const denying: FolderDirectory = {
      ...root,
      entries: () => root.entries(),
      getDirectoryHandle: (n) => root.getDirectoryHandle(n),
      getFileHandle: async () => {
        throw new DOMException('lapsed', 'NotAllowedError')
      },
    }
    await expect(index.read(denying, 'a.md')).rejects.toMatchObject({ name: 'NotAllowedError' })
  })

  it('resolves links as Obsidian does: shortest path, path suffix, leading slash', async () => {
    const { root, index } = await indexOf({
      'Links.md': '[[Beta]] [[Sub/Alpha]] [[ta/Alpha]] [[/Home]]',
      'Archive/Old/Beta.md': 'deep',
      'Archive/Beta.md': 'shallow',
      'Deep/Sub/Alpha.md': 'alpha',
      'Home.md': 'home',
    })
    const out = await index.read(root, 'Links.md')
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.text).toContain('- [[Beta]] → Archive/Beta.md')
    expect(out.text).toContain('- [[Sub/Alpha]] → Deep/Sub/Alpha.md')
    expect(out.text).toContain('- [[ta/Alpha]] → not in the folder')
    expect(out.text).toContain('- [[/Home]] → Home.md')
  })

  it('reads a note of exactly the size cap, like the walk indexes it', async () => {
    const { root, index } = await indexOf({ 'max.md': 'x'.repeat(FOLDER_MAX_FILE_BYTES) })
    expect((await index.read(root, 'max.md')).ok).toBe(true)
  })

  it('refuses an unsafe path even if an index somehow held it', async () => {
    const { root } = vault({ 'b.md': 'b' })
    const index = new FolderSearchIndex({
      v: 3,
      chunker: CHUNKER_VERSION,
      params: { chunkTokens: 750, overlapTokens: 100, charsPerToken: 4 },
      secrets: SECRETS_VERSION,
      notes: [
        { path: 'a/../b.md', kind: 'markdown', revision: '1:1', bytes: 1, modified: 1, chunks: [] },
      ],
      unindexed: [],
      skipped: emptySkipCounts(),
      stopped: null,
      visited: 1,
      profile: 'vault',
    })
    expect(index.lookup('a/../b.md')).toBeNull()
    expect(await index.read(root, 'a/../b.md')).toEqual({ ok: false, reason: 'not-indexed' })
  })

  it('reports a note deleted since indexing, and one grown past the cap', async () => {
    const { fs, root, index } = await indexOf({ 'a.md': 'a', 'b.md': 'b' })
    fs.remove('a.md')
    expect(await index.read(root, 'a.md')).toEqual({ ok: false, reason: 'gone' })
    fs.write('b.md', 'x'.repeat(FOLDER_MAX_FILE_BYTES + 1))
    expect(await index.read(root, 'b.md')).toEqual({
      ok: false,
      reason: 'too-large',
      limit: FOLDER_MAX_FILE_BYTES,
    })
  })

  it('cuts a long note at a line, under the output cap, and says where to read on', async () => {
    const lines = [
      '[[Other]]',
      ...Array.from({ length: 400 }, (_, i) => `line ${i + 2} ${'word '.repeat(10)}`),
    ]
    const { root, index } = await indexOf({ 'Long.md': lines.join('\n'), 'Other.md': 'x' })
    const out = await index.read(root, 'Long.md')
    expect(out.ok).toBe(true)
    if (!out.ok) return
    const shown = formatConnectorResult('Local folder', {
      content: [{ type: 'text', text: out.text }],
    })
    // Our cut, not the façade's: it never truncates mid-line.
    expect(shown).toBe(out.text)
    expect(out.text.length).toBeLessThanOrEqual(READ_WINDOW_CHARS)
    expect(out.text).toContain('- [[Other]] → Other.md')
    const m = /^Lines: 1–(\d+) of 401$/m.exec(out.text)
    expect(m).not.toBeNull()
    const last = Number(m![1])
    expect(out.text).toContain(
      `\n${lines[last - 1]}\n\n[This is only part of the file: lines 1–${last} of 401. `,
    )
    expect(out.text).toMatch(
      new RegExp(
        `Call folder__read with startLine ${last + 1} to read the rest, or say in your answer which lines you read\\.\\]$`,
      ),
    )
    // Reading on picks up at the very next line.
    const next = await index.read(root, 'Long.md', { startLine: last + 1 })
    expect(next.ok && next.text).toContain(`\n\n${lines[last]}\n`)
  })

  it('shows the start of a single line too long for one read', async () => {
    const { root, index } = await indexOf({ 'Wide.md': `${'x'.repeat(20_000)}\nsecond` })
    const out = await index.read(root, 'Wide.md')
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.text.length).toBeLessThanOrEqual(READ_WINDOW_CHARS)
    expect(out.text).toContain('Lines: 1–1 of 2')
    expect(out.text).toMatch(
      /Line 1 is longer than one read can show; this is its start\. Call folder__read with startLine 2 to read on\.\]$/,
    )
  })
})

describe('wikilinks', () => {
  it('parses targets, aliases, headings and embeds, deduplicated in order', () => {
    expect(
      wikilinkTargets('[[A]] [[B|alias]] [[C#Heading]] ![[D.png]] [[A]] [[ ]] [[E#h|x]]'),
    ).toEqual(['A', 'B', 'C', 'D.png', 'E'])
  })

  it('lists at most FOLDER_MAX_LINKS links and counts the rest', async () => {
    const links = Array.from({ length: FOLDER_MAX_LINKS + 3 }, (_, i) => `[[L${i}]]`).join(' ')
    const { root, index } = await indexOf({ 'Hub.md': links })
    const out = await index.read(root, 'Hub.md')
    expect(out.ok && out.text).toContain(`Links (${FOLDER_MAX_LINKS + 3}):`)
    expect(out.ok && out.text).toContain('- … 3 more')
  })
})

describe('read: a range of lines', () => {
  const body = ['# Title', 'line two', 'line three [[Other]]', 'line four', 'line five'].join('\n')
  const files = { 'Note.md': `${body}\n`, 'Other.md': 'other', 'Empty.md': '' }

  it('reads the lines asked for, 1-based and inclusive, and says which', async () => {
    const { root, index } = await indexOf(files)
    const out = await index.read(root, 'Note.md', { startLine: 2, endLine: 3 })
    expect(out).toEqual({
      ok: true,
      text:
        'Path: Note.md\nType: Markdown\nLines: 2–3 of 5\nLinks (1):\n- [[Other]] → Other.md\n\n' +
        'line two\nline three [[Other]]',
    })
  })

  it('lists only the links in the lines read', async () => {
    const { root, index } = await indexOf(files)
    const out = await index.read(root, 'Note.md', { startLine: 4 })
    expect(out.ok && out.text).toBe(
      'Path: Note.md\nType: Markdown\nLines: 4–5 of 5\n\nline four\nline five',
    )
  })

  it('reads from the start when only endLine is given, and clamps an end past the last line', async () => {
    const { root, index } = await indexOf(files)
    const head = await index.read(root, 'Note.md', { endLine: 1 })
    expect(head.ok && head.text).toBe('Path: Note.md\nType: Markdown\nLines: 1–1 of 5\n\n# Title')
    const tail = await index.read(root, 'Note.md', { startLine: 5, endLine: 500 })
    expect(tail.ok && tail.text).toBe('Path: Note.md\nType: Markdown\nLines: 5–5 of 5\n\nline five')
  })

  it('reads the whole note, with no Lines header, when no range is given', async () => {
    const { root, index } = await indexOf(files)
    const out = await index.read(root, 'Note.md', {})
    expect(out.ok && out.text).not.toContain('Lines:')
    expect(out.ok && out.text).toContain(body)
  })

  it('refuses a range outside the note, saying how long it is', async () => {
    const { root, index } = await indexOf(files)
    expect(await index.read(root, 'Note.md', { startLine: 6 })).toEqual({
      ok: false,
      reason: 'bad-range',
      lines: 5,
    })
    expect(await index.read(root, 'Note.md', { startLine: 4, endLine: 3 })).toEqual({
      ok: false,
      reason: 'bad-range',
      lines: 5,
    })
    expect(await index.read(root, 'Empty.md', { startLine: 1 })).toEqual({
      ok: false,
      reason: 'bad-range',
      lines: 0,
    })
  })

  it('still refuses an unindexed path before looking at the range', async () => {
    const { root, index } = await indexOf(files)
    expect(await index.read(root, 'Nope.md', { startLine: 1 })).toEqual({
      ok: false,
      reason: 'not-indexed',
    })
  })
})

describe('secrets: never in the index, a search or a read', () => {
  const AWS = 'AKIA' + 'IOSFODNN7EXAMPLE'
  const PEM_BODY = 'MIIEpAIBAAKCAQEA1c7+9z5Pad7OejecsQ0bu3aumJSODRqwTzgmr2oWyTqgWQ8y'
  const note = [
    '# Deploy',
    `The deploy key id is ${AWS} for the tomatoes bucket.`,
    '-----BEGIN RSA PRIVATE KEY-----',
    PEM_BODY,
    '-----END RSA PRIVATE KEY-----',
    'Rotate the tomatoes key yearly.',
  ].join('\n')

  it('indexes the note with its secrets redacted, and counts them', async () => {
    const { root } = vault({ 'Deploy.md': note, 'Plain.md': 'nothing secret' })
    const { data, report } = await buildIndex(root, null)
    const json = JSON.stringify(data)
    expect(json).not.toContain(AWS)
    expect(json).not.toContain(PEM_BODY)
    expect(report.redacted).toBe(2)
    expect(data.notes.find((n) => n.path === 'Deploy.md')?.redacted).toBe(2)
    expect(data.notes.find((n) => n.path === 'Plain.md')).not.toHaveProperty('redacted')
  })

  it('keeps the count for a note reused unread by an incremental build', async () => {
    const { root } = vault({ 'Deploy.md': note })
    const first = await buildIndex(root, null)
    const next = await buildIndex(root, first.data)
    expect(next.report.reused).toBe(1)
    expect(next.report.redacted).toBe(2)
  })

  it('finds the note by its other words, and the snippet holds no secret', async () => {
    const { index } = await indexOf({ 'Deploy.md': note })
    const out = formatSearch(index.search('tomatoes deploy key'))
    expect(out).toContain('Deploy.md')
    expect(out).not.toContain(AWS)
    expect(out).not.toContain(PEM_BODY)
    // Not findable by the secret either: it isn't in the index at all.
    expect(index.search(AWS)).toEqual([])
  })

  it('redacts a read, whole or by range, keeping line numbers true to the file', async () => {
    const { root, index } = await indexOf({ 'Deploy.md': note })
    const whole = await index.read(root, 'Deploy.md')
    expect(whole.ok).toBe(true)
    if (!whole.ok) return
    expect(whole.text).not.toContain(AWS)
    expect(whole.text).not.toContain(PEM_BODY)
    expect(whole.text).toContain('[redacted secret]')
    // The key block spans lines 3–5 on disk; line 6 is still line 6.
    const last = await index.read(root, 'Deploy.md', { startLine: 6, endLine: 6 })
    expect(last.ok && last.text).toBe(
      'Path: Deploy.md\nType: Markdown\nLines: 6–6 of 6\n\nRotate the tomatoes key yearly.',
    )
    // A range starting inside the key block still shows none of it.
    const inside = await index.read(root, 'Deploy.md', { startLine: 4, endLine: 5 })
    expect(inside.ok && inside.text).not.toContain(PEM_BODY)
  })

  // Otherwise the model tells the user the note has no credentials in it.
  it('says up front how many secrets a read withheld, and only when it did', async () => {
    const { root, index } = await indexOf({
      'Deploy.md': note,
      'Plain.md': 'nothing secret',
      'About.md': 'Redacted text shows as [redacted secret] in reads.',
    })
    const header = (n: number) =>
      `Redacted: ${n} secret${n === 1 ? '' : 's'}, withheld from you; the file on disk has them.`
    const whole = await index.read(root, 'Deploy.md')
    expect(whole.ok && whole.text.split('\n').slice(0, 3)).toEqual([
      'Path: Deploy.md',
      'Type: Markdown',
      header(2),
    ])
    // A range counts the secrets in its own lines.
    const block = await index.read(root, 'Deploy.md', { startLine: 3, endLine: 5 })
    expect(block.ok && block.text).toContain(`Lines: 3–5 of 6\n${header(1)}\n`)
    const clear = await index.read(root, 'Deploy.md', { startLine: 6 })
    expect(clear.ok && clear.text).not.toContain('Redacted:')
    const plain = await index.read(root, 'Plain.md')
    expect(plain.ok && plain.text).toBe('Path: Plain.md\nType: Markdown\n\nnothing secret')
    // The marker's words written in a note are not a redaction.
    const about = await index.read(root, 'About.md')
    expect(about.ok && about.text).not.toContain('Redacted:')
    const aboutRange = await index.read(root, 'About.md', { startLine: 1 })
    expect(aboutRange.ok && aboutRange.text).not.toContain('Redacted:')
  })

  it('redacts a secret added to the note after it was indexed', async () => {
    const { fs, root, index } = await indexOf({ 'Deploy.md': 'no secrets yet' })
    fs.write('Deploy.md', `now there is one: ${AWS}`)
    const out = await index.read(root, 'Deploy.md')
    expect(out.ok && out.text).not.toContain(AWS)
  })
})

describe('the index format', () => {
  it.each([1, 2])(
    'refuses a version %i index, and rebuilds in full, re-reading every file',
    async (v) => {
      const { fs, root } = vault({ 'a.md': 'a', 'b.md': 'b' })
      const { data } = await buildIndex(root, null)
      expect(data.v).toBe(3)
      expect(parseIndexData(JSON.stringify({ ...data, v }))).toBeNull()
      fs.resetStats()
      const next = await buildIndex(root, { ...data, v } as never)
      expect(next.report).toMatchObject({ mode: 'full', reused: 0 })
      expect(fs.stats().reads).toBe(2)
    },
  )

  it('refuses an index with no unindexed list', async () => {
    const { root } = vault({ 'a.md': 'a' })
    const { data } = await buildIndex(root, null)
    const { unindexed: _, ...without } = data
    expect(parseIndexData(JSON.stringify(without))).toBeNull()
    expect(parseIndexData(JSON.stringify(data))).toEqual(data)
  })

  // Reuse keys on size and mtime: an index redacted with older patterns
  // would keep an unchanged note's secrets if it were reused.
  it('rebuilds in full, re-reading every note, when the secret patterns changed', async () => {
    const { fs, root } = vault({ 'a.md': 'a', 'b.md': 'b' })
    const { data } = await buildIndex(root, null)
    expect(data.secrets).toBe(SECRETS_VERSION)
    const older = { ...data, secrets: SECRETS_VERSION - 1 }
    expect(parseIndexData(JSON.stringify(older))).toBeNull()
    fs.resetStats()
    const next = await buildIndex(root, older)
    expect(next.report).toMatchObject({ mode: 'full', reused: 0 })
    expect(fs.stats().reads).toBe(2)
  })
})
