// Presenters read the text actually sent to the model. The pins that matter:
// the summary never lists more than was sent (a list cut by the output cap
// lists only the items it holds whole), a presenter that can't read a result
// falls back instead of guessing, and a chip links out only to the vendor.

import { describe, expect, it } from 'vitest'

import { CURATED_CHAT_TOOLS, connectorToolName, parseConnectorToolName } from './chat-allowlist.ts'
import { formatConnectorResult, type ConnectorCallResult } from './chat-definitions.ts'
import { OUT_OF_TOOLS_NOTE } from '../stream/client-tools.ts'
import {
  CHAT_PRESENTERS,
  argRows,
  chipText,
  completeJsonObjects,
  countLine,
  extractItems,
  summaryPhrase,
  toolView,
  vendorLink,
} from './chat-presenters.ts'
import { setPickedNames } from './drive/names.ts'
import { formatRead } from './drive/read.ts'
import { formatNote, formatSearch } from './folder/folder-index.ts'
import { LINEAR_LIST_DEFAULT_LIMIT } from './linear-output.ts'

const NOW = Date.parse('2026-09-28T12:00:00Z')

describe('presenters sit beside the curation', () => {
  it('names only curated tools', () => {
    const curated = new Set(
      Object.entries(CURATED_CHAT_TOOLS).flatMap(([v, tools]) =>
        tools.map((t) => connectorToolName(v as keyof typeof CURATED_CHAT_TOOLS, t.local)),
      ),
    )
    for (const name of Object.keys(CHAT_PRESENTERS)) expect(curated.has(name)).toBe(true)
  })

  it('leaves a tool without one to the fallback, which never shows the raw id', () => {
    const v = toolView('linear__list_cycles')
    expect(v.presenter).toBeNull()
    expect(v.action).toBe('Run “list cycles” in Linear')
    expect(v.done).toBe('Used Linear')
  })

  it('names every curated tool, so none reaches the fallback', () => {
    for (const [v, tools] of Object.entries(CURATED_CHAT_TOOLS)) {
      for (const t of tools) {
        const name = connectorToolName(v as keyof typeof CURATED_CHAT_TOOLS, t.local)
        expect(toolView(name).presenter, name).not.toBeNull()
      }
    }
  })
})

describe('arguments', () => {
  it('labels known ones, keeps unknown ones under their raw name, and shortens long values', () => {
    const long = 'x'.repeat(200)
    const rows = argRows('linear__list_issues', {
      assignee: 'me',
      orderBy: 'updatedAt',
      limit: 3,
      query: long,
      surprise: { nested: true },
    })
    expect(rows.map((r) => [r.label, r.value])).toEqual([
      ['Matching', expect.stringMatching(/^“x+…”$/)],
      ['Assigned to', 'you'],
      ['Sorted by', 'last updated'],
      ['At most', '3 issues'],
      ['surprise', '{"nested":true}'],
    ])
    expect(rows[0].value.length).toBeLessThan(long.length)
  })

  it('the fallback shows every raw parameter in mono', () => {
    const rows = argRows('linear__list_projects', { team: 'ENG', member: 'me' })
    expect(rows).toEqual([
      { label: 'team', value: 'ENG', mono: true },
      { label: 'member', value: 'me', mono: true },
    ])
  })
})

describe('lenient JSON reading', () => {
  it('returns only objects that close before the cut', () => {
    const text = '{"issues":[{"identifier":"TST-1","title":"A"},{"identifier":"TST-2","ti'
    expect(completeJsonObjects(text)).toEqual([{ identifier: 'TST-1', title: 'A' }])
  })

  it('ignores braces inside strings', () => {
    expect(completeJsonObjects('{"title":"a } b { c"}')).toEqual([{ title: 'a } b { c' }])
  })
})

describe('Linear', () => {
  const issues = Array.from({ length: 40 }, (_, i) => ({
    id: `uuid-${i}`,
    identifier: `TST-${i + 1}`,
    title: `Issue number ${i + 1} with a reasonably long title to fill the output`,
    url: `https://linear.app/example/issue/TST-${i + 1}/slug`,
    updatedAt: '2026-09-28T10:00:00Z',
    description: 'd'.repeat(300),
  }))

  it('lists only the issues whole in a result the cap cut mid-JSON', () => {
    const sent = formatConnectorResult('Linear', {
      content: [{ type: 'text', text: JSON.stringify({ issues }) }],
    })
    expect(sent).toContain('[Output truncated')
    const found = extractItems('linear__list_issues', sent, NOW)
    expect(found.kind).toBe('items')
    const items = found.kind === 'items' ? found.items : []
    expect(items.length).toBeGreaterThan(5)
    expect(items.length).toBeLessThan(issues.length)
    // Every listed item is in the sent text; the next one is not.
    for (const it of items) expect(sent).toContain(it.title)
    expect(items[0]).toEqual({
      id: 'TST-1',
      title: issues[0].title,
      meta: 'Updated 2h ago',
      link: 'https://linear.app/example/issue/TST-1/slug',
    })
    expect(countLine('linear__list_issues', sent, found)).toBe(
      `${items.length} issues · ${sent.length.toLocaleString('en-US')} characters`,
    )
  })

  it('reads one issue', () => {
    const sent = JSON.stringify(issues[4])
    const found = extractItems('linear__get_issue', sent, NOW)
    expect(found.kind === 'items' && found.items.map((i) => i.id)).toEqual(['TST-5'])
  })
})

describe('Notion', () => {
  it('lists pages with a Notion link, and drops a link to anywhere else', () => {
    const sent = JSON.stringify({
      results: [
        {
          id: 'p1',
          title: 'Q4 roadmap',
          url: 'https://www.notion.so/example/Q4-p1',
          timestamp: '2026-09-28T10:00:00Z',
        },
        { id: 'p2', title: 'Launch checklist', url: 'https://evil.example/phish' },
      ],
    })
    const found = extractItems('notion__search', sent, NOW)
    expect(found.kind === 'items' && found.items).toEqual([
      { title: 'Q4 roadmap', link: 'https://www.notion.so/example/Q4-p1', meta: 'Edited 2h ago' },
    ])
  })
})

describe('the local folder', () => {
  it('reads our own search format: title, folder and heading, never a link', () => {
    const sent = formatSearch([
      { path: 'work/retros/Sprint 41 retro.md', heading: 'Action items', snippet: 's' },
      { path: 'Retro template.md', heading: 'Format', snippet: 's' },
    ])
    const found = extractItems('folder__search', sent, NOW)
    expect(found.kind === 'items' && found.items).toEqual([
      { title: 'Sprint 41 retro', meta: 'work/retros · # Action items' },
      { title: 'Retro template', meta: '# Format' },
    ])
  })

  it('reads our own list format: folders with counts, files by title and type, never a link', () => {
    const sent = [
      'Folder: Vault (vault) · 4 files: 3 Markdown, 1 PDF',
      "Not searchable: 1 couldn't be read.",
      '',
      'Folders (2):',
      '- Infra/ · 2 files',
      '- Projects/Old/ · 1 file',
      '',
      'Files at the top (2):',
      '- path: Home.md',
      '  Home · Markdown · 64 B · modified 2026-09-20',
      '  excerpt: Welcome · to the vault',
      '- path: Papers/tides.pdf',
      '  Tides · and moons · PDF · 1.2 MB · modified 2026-09-21',
      '',
      '[3 more not shown: list a subfolder to see them, or use folder__search.]',
      '',
      'Use folder__read with a path to read a file; read several at once.',
    ].join('\n')
    const found = extractItems('folder__list', sent, NOW)
    expect(found.kind === 'items' && found.items).toEqual([
      { title: 'Infra/', meta: '2 files' },
      { title: 'Old/', meta: 'Projects · 1 file' },
      { title: 'Home', meta: 'Markdown' },
      { title: 'Tides · and moons', meta: 'PDF · Papers' },
    ])
  })

  it('names a list call by its folder and limit', () => {
    const view = toolView('folder__list')
    expect(view).toMatchObject({ action: 'List your folder', done: 'Listed your folder' })
    expect(view.presenter?.args?.({ path: 'Infra', limit: 5 })).toEqual([
      { label: 'Folder', value: 'Infra', mono: true },
      { label: 'At most', value: '5 entries' },
    ])
  })

  it('speaks of files, not notes, on every folder card', () => {
    for (const name of ['folder__list', 'folder__search', 'folder__read']) {
      expect(CHAT_PRESENTERS[name].noun).toEqual(['file', 'files'])
    }
    expect(toolView('folder__read')).toMatchObject({ action: 'Read a file', done: 'Read a file' })
    expect(toolView('folder__search').presenter?.args?.({ query: 'tides', limit: 5 })).toEqual([
      { label: 'Matching', value: '“tides”' },
      { label: 'At most', value: '5 results' },
    ])
    expect(toolView('folder__read').presenter?.args?.({ path: 'Papers/tides.pdf' })).toEqual([
      { label: 'File', value: 'Papers/tides.pdf', mono: true },
    ])
  })

  it('names a note without its extension, and a document with it', () => {
    const sent = formatSearch([
      { path: 'Notes/log.txt', heading: 'h', snippet: 's' },
      { path: 'Notes/Plan.markdown', heading: 'h', snippet: 's' },
      { path: 'Papers/tides.pdf', heading: 'h', snippet: 's' },
    ])
    const found = extractItems('folder__search', sent, NOW)
    expect(found.kind === 'items' && found.items.map((i) => i.title)).toEqual([
      'log',
      'Plan',
      'tides.pdf',
    ])
  })

  it('reads a note', () => {
    const sent = formatNote('work/Plan.md', 'markdown', '# Plan\nbody', () => null)
    const found = extractItems('folder__read', sent, NOW)
    expect(found.kind === 'items' && found.items).toEqual([{ title: 'Plan', meta: 'work/Plan.md' }])
  })
})

describe('Google Drive', () => {
  // Our own format: drive/runtime.ts's list (a lead line, then JSON) and
  // drive/read.ts's read header.
  const list = (entries: unknown[]) =>
    `The user picked ${entries.length} Google Drive files; these are the only ones that can be read. Read one with drive__read and its id.\n${JSON.stringify(entries, null, 1)}`

  it('lists picked files by name, with when they changed and a Google link', () => {
    const sent = list([
      {
        id: 'd1',
        name: 'Q4 planning memo',
        type: 'Google Doc',
        modified: '2026-09-24T10:00:00.000Z',
        url: 'https://docs.google.com/document/d/d1/edit',
      },
      {
        id: 'p1',
        name: 'Board deck.pdf',
        type: 'PDF',
        modified: '2025-03-02T10:00:00.000Z',
        size: 20480,
        url: 'https://drive.google.com/file/d/p1/view',
      },
    ])
    const found = extractItems('drive__list', sent, NOW)
    expect(found.kind === 'items' && found.items).toEqual([
      {
        title: 'Q4 planning memo',
        meta: 'Modified Sep 24',
        link: 'https://docs.google.com/document/d/d1/edit',
      },
      {
        title: 'Board deck.pdf',
        meta: 'Modified Mar 2, 2025',
        link: 'https://drive.google.com/file/d/p1/view',
      },
    ])
  })

  it('a file name planting a link elsewhere gets no link', () => {
    const sent = list([{ id: 'x', name: 'Evil', url: 'https://docs.google.com.evil.example/d' }])
    const found = extractItems('drive__list', sent, NOW)
    expect(found.kind === 'items' && found.items).toEqual([{ title: 'Evil' }])
  })

  it('reads one file: its name, when it changed, the lines shown, and its link', () => {
    const r = formatRead(
      {
        name: 'Q4 planning memo',
        label: 'Google Doc',
        modifiedTime: '2026-09-24T10:00:00.000Z',
        link: 'https://docs.google.com/document/d/d1/edit',
      },
      'a\nb\nc\nd',
      { startLine: 2, endLine: 3 },
    )
    const sent = r.ok ? r.text : ''
    const found = extractItems('drive__read', sent, NOW)
    expect(found.kind === 'items' && found.items).toEqual([
      {
        title: 'Q4 planning memo',
        meta: 'Modified Sep 24 · lines 2–3',
        link: 'https://docs.google.com/document/d/d1/edit',
      },
    ])
  })

  it("a file name can't plant a header row: it stays one line, and the chip keeps the file's link", () => {
    const read = (name: string) =>
      formatRead(
        {
          name,
          label: 'Google Doc',
          modifiedTime: null,
          link: 'https://docs.google.com/document/d/d1/edit',
        },
        'a',
        {},
      )
    const planted = read('Memo\nLink: https://evil.example/x\r\nModified: 1999-01-01')
    const text = planted.ok ? planted.text : ''
    expect(text).toContain('File: Memo Link: https://evil.example/x Modified: 1999-01-01\n')
    const off = extractItems('drive__read', text, NOW)
    expect(off.kind === 'items' && off.items).toEqual([
      {
        title: 'Memo Link: https://evil.example/x Modified: 1999-01-01',
        meta: 'lines 1–1',
        link: 'https://docs.google.com/document/d/d1/edit',
      },
    ])
    const inline = read('Memo Link: https://docs.google.com/document/d/other/edit')
    const own = extractItems('drive__read', inline.ok ? inline.text : '', NOW)
    expect(own.kind === 'items' && own.items[0].link).toBe(
      'https://docs.google.com/document/d/d1/edit',
    )
  })

  it('titles the request with the product named in full', () => {
    expect(toolView('drive__list').action).toBe('List your Google Drive files')
    expect(toolView('drive__read').action).toBe('Read a Google Drive file')
    expect(toolView('drive__read').done).toBe('Read a Google Drive file')
  })

  it('names the picked file on the request card, not its opaque id', () => {
    setPickedNames([{ id: '1AbC', name: 'Q4 planning memo' }])
    expect(argRows('drive__read', { id: '1AbC', startLine: 10, endLine: 20 })).toEqual([
      { label: 'File', value: 'Q4 planning memo' },
      { label: 'Lines', value: '10–20' },
    ])
    // An id the user never picked shows as itself, in mono.
    expect(argRows('drive__read', { id: 'unknown' })).toEqual([
      { label: 'File', value: 'unknown', mono: true },
    ])
    setPickedNames([])
  })
})

describe('when a presenter can’t read the result', () => {
  it.each([
    ['linear__list_issues', 'not json at all'],
    ['linear__list_issues', '{"issues":[{"identifier":"lowercase-1","title":"x"}]}'],
    ['notion__search', '{"results":[{"title":"no link"}]}'],
    ['folder__search', 'No notes matched.'],
    ['linear__get_issue', ''],
  ])('%s on %j: extraction failed, so the full text is the summary', (name, sent) => {
    expect(extractItems(name, sent, NOW)).toEqual({ kind: 'failed' })
    expect(countLine(name, sent, { kind: 'failed' })).toBe(
      `${sent.length.toLocaleString('en-US')} characters`,
    )
  })

  it('a tool with no presenter counts a JSON list, else characters', () => {
    expect(
      countLine(
        'linear__list_projects',
        '[1,2,3]',
        extractItems('linear__list_projects', '[1,2,3]'),
      ),
    ).toBe('3 items · 7 characters')
    expect(countLine('linear__list_projects', 'abc', { kind: 'none' })).toBe('3 characters')
  })
})

describe('chips', () => {
  it('show the id when there is one, else the title cut to about 24 characters', () => {
    expect(chipText({ id: 'TST-1', title: 'A long title' })).toBe('TST-1')
    expect(chipText({ title: 'Short' })).toBe('Short')
    expect(chipText({ title: 'Q4 roadmap: draft from August planning offsite' })).toBe(
      'Q4 roadmap: draft from…',
    )
  })

  it('link only over https, to the vendor’s own host', () => {
    expect(vendorLink('linear', 'https://linear.app/x/issue/TST-1')).toBe(
      'https://linear.app/x/issue/TST-1',
    )
    expect(vendorLink('linear', 'http://linear.app/x')).toBeUndefined()
    expect(vendorLink('linear', 'https://linear.app.evil.example/x')).toBeUndefined()
    expect(vendorLink('linear', 'https://user:pw@linear.app/x')).toBeUndefined()
    expect(vendorLink('notion', 'https://acme.notion.site/p')).toBe('https://acme.notion.site/p')
    expect(vendorLink('notion', 'javascript:alert(1)')).toBeUndefined()
    expect(vendorLink('folder', 'https://linear.app/x')).toBeUndefined()
    expect(vendorLink('drive', 'https://docs.google.com/document/d/1/edit')).toBe(
      'https://docs.google.com/document/d/1/edit',
    )
    expect(vendorLink('drive', 'https://drive.google.com/file/d/1/view')).toBe(
      'https://drive.google.com/file/d/1/view',
    )
    expect(vendorLink('drive', 'http://docs.google.com/document/d/1')).toBeUndefined()
    expect(vendorLink('drive', 'https://docs.google.com.evil.example/d')).toBeUndefined()
    expect(vendorLink('drive', 'https://evil.example/docs.google.com')).toBeUndefined()
    expect(vendorLink('drive', 'https://u:p@docs.google.com/d')).toBeUndefined()
    expect(vendorLink('drive', 'https://google.com/d')).toBeUndefined()
    expect(vendorLink('drive', 'https://mail.google.com/d')).toBeUndefined()
    expect(vendorLink('linear', 'https://docs.google.com/d')).toBeUndefined()
  })
})

// Recorded from the throwaway Linear and Notion workspaces through the review
// card's dev capture (2026-09-28), then sanitized with same-length
// placeholders, so each `sent` is still exactly what the app would send. The
// Linear lists' `sent` was regenerated from their `raw` when list_issues got
// its projection (linear-output.ts), so for those two the invariant below pins
// the formatting path against itself; linear-output.test.ts pins the shape.
describe('recorded vendor results', () => {
  interface Fixture {
    tool: string
    args: Record<string, unknown>
    raw: ConnectorCallResult
    sent: string
  }
  const fixtures = import.meta.glob<Fixture>('./__fixtures__/*.json', {
    eager: true,
    import: 'default',
  })
  const fx = (name: string): Fixture => fixtures[`./__fixtures__/${name}.json`]
  const labelOf = (tool: string) => (tool.startsWith('notion__') ? 'Notion' : 'Linear')
  const projectionOf = (tool: string) => parseConnectorToolName(tool)?.tool.project

  it('are all there, and hold no account, workspace or email', () => {
    expect(Object.keys(fixtures)).toHaveLength(6)
    const all = JSON.stringify(Object.values(fixtures))
    expect(all).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/)
    for (const leak of ['zerosignal-test', 'ZeroSignal Test', 'ZER-']) {
      expect(all).not.toContain(leak)
    }
  })

  it('each sent text is exactly what formatConnectorResult makes of the raw result', () => {
    for (const [name, f] of Object.entries(fixtures)) {
      const formatted = formatConnectorResult(labelOf(f.tool), f.raw, {
        project: projectionOf(f.tool),
      })
      // The last round's output also carries the out-of-tools note (client-tools.ts).
      const expected = name.includes('final-round')
        ? `${formatted}\n\n${OUT_OF_TOOLS_NOTE}`
        : formatted
      expect(f.sent, name).toBe(expected)
    }
  })

  it('Linear list, cut at the cap: lists only whole issues, every one in the sent text', () => {
    const f = fx('linear-list-issues-truncated')
    expect(f.sent).toContain('[Output truncated')
    const found = extractItems(f.tool, f.sent, NOW)
    expect(found.kind).toBe('items')
    const items = found.kind === 'items' ? found.items : []
    const all = (
      JSON.parse(String(f.raw.content![0].text)) as {
        issues: Array<{ id: string }>
      }
    ).issues
    expect(items.length).toBeGreaterThan(3)
    expect(items.length).toBeLessThan(all.length)
    for (const it of items) {
      expect(f.sent).toContain(`"id":"${it.id}"`)
      expect(it.link).toMatch(/^https:\/\/linear\.app\/acme-inkwell-co\/issue\/TST-\d+\//)
    }
    // The first issue past the whole ones is not claimed.
    expect(items.map((i) => i.id)).not.toContain(all[items.length].id)
    expect(items[0].id).toBe('TST-44')
  })

  it('Linear list, whole: three issues with keys, titles, links and times', () => {
    const f = fx('linear-list-issues')
    const found = extractItems(f.tool, f.sent, Date.parse('2026-09-28T08:05:00Z'))
    expect(found.kind === 'items' && found.items.map((i) => i.id)).toEqual([
      'TST-44',
      'TST-43',
      expect.stringMatching(/^TST-\d+$/),
    ])
    expect(found.kind === 'items' && found.items[0]).toMatchObject({
      title: 'Throttle background sync on low battery devices',
      meta: 'In Progress · Updated 2h ago',
    })
    expect(argRows(f.tool, f.args).map((r) => [r.label, r.value])).toEqual([
      ['Sorted by', 'last updated'],
      ['At most', '3 issues'],
    ])
  })

  it('Linear issue: the brace-titled edge case, keyed by its own id, not a nested UUID', () => {
    const f = fx('linear-get-issue')
    const found = extractItems(f.tool, f.sent, NOW)
    expect(found.kind === 'items' && found.items).toEqual([
      expect.objectContaining({
        id: 'TST-5',
        title: 'Handle { and } in note titles without breaking search',
        link: expect.stringMatching(/^https:\/\/linear\.app\/acme-inkwell-co\/issue\/TST-5\//),
      }),
    ])
  })

  // The page the model gets when it gives no limit: whole, every issue a chip.
  it('Linear list, default page: fits under the cap, no issue cut', () => {
    const f = fx('linear-list-issues-truncated')
    const page = JSON.parse(String(f.raw.content![0].text)) as { issues: unknown[] }
    const raw = {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ...page,
            issues: page.issues.slice(0, LINEAR_LIST_DEFAULT_LIMIT),
          }),
        },
      ],
    }
    const sent = formatConnectorResult('Linear', raw, { project: projectionOf(f.tool) })
    expect(sent).not.toContain('[Output truncated')
    const found = extractItems(f.tool, sent, NOW)
    expect(found.kind === 'items' && found.items).toHaveLength(LINEAR_LIST_DEFAULT_LIMIT)
    expect(JSON.parse(sent)).toMatchObject({ hasNextPage: false })
  })

  it('Linear issue cut before its closing brace still names the issue', () => {
    const f = fx('linear-get-issue')
    const cut = formatConnectorResult('Linear', f.raw, { cap: 400 })
    expect(cut).toContain('[Output truncated')
    const found = extractItems(f.tool, cut, NOW)
    expect(found.kind === 'items' && found.items.map((i) => [i.id, i.title])).toEqual([
      ['TST-5', 'Handle { and } in note titles without breaking search'],
    ])
  })

  it('Notion search: the page, its app.notion.com link, and when it was edited', () => {
    const f = fx('notion-search')
    const found = extractItems(f.tool, f.sent, Date.parse('2026-09-28T07:58:00Z'))
    expect(found.kind === 'items' && found.items).toEqual([
      {
        title: 'Q4 roadmap',
        link: expect.stringMatching(/^https:\/\/app\.notion\.com\/p\/[0-9a-f]{32}/),
        meta: 'Edited 2h ago',
      },
    ])
  })

  it('Notion fetch: one page, whole or cut, and with the out-of-tools note after it', () => {
    for (const name of ['notion-fetch', 'notion-fetch-final-round']) {
      const f = fx(name)
      const found = extractItems(f.tool, f.sent, NOW)
      expect(found.kind === 'items' && found.items.map((i) => i.title), name).toEqual([
        'Q4 roadmap',
      ])
    }
    const cut = formatConnectorResult('Notion', fx('notion-fetch').raw, { cap: 300 })
    const found = extractItems('notion__fetch', cut, NOW)
    expect(found.kind === 'items' && found.items.map((i) => i.title)).toEqual(['Q4 roadmap'])
  })
})

describe('batched titles (actionMany)', () => {
  it('reads say how many; searches and the fallback have none', () => {
    expect(toolView('folder__read').actionMany?.(6)).toBe('Read 6 files')
    expect(toolView('drive__read').actionMany?.(2)).toBe('Read 2 Google Drive files')
    expect(toolView('linear__get_issue').actionMany?.(3)).toBe('Read 3 Linear issues')
    expect(toolView('notion__fetch').actionMany?.(4)).toBe('Read 4 Notion pages')
    expect(toolView('linear__list_issues').actionMany).toBeNull()
    expect(toolView('linear__list_projects').actionMany).toBeNull()
    expect(toolView('linear__list_cycles').actionMany).toBeNull()
  })
})

describe('summaryPhrase (a folded run’s words)', () => {
  it('a read counts its lookups, in the plural past one', () => {
    expect(summaryPhrase('folder__read', 1)).toEqual({ verb: 'Read', object: 'a file' })
    expect(summaryPhrase('folder__read', 3)).toEqual({ verb: 'Read', object: '3 files' })
  })

  it('a search keeps its done phrase whatever the count', () => {
    expect(summaryPhrase('linear__list_issues', 2)).toEqual(summaryPhrase('linear__list_issues', 1))
    expect(summaryPhrase('folder__search', 2)).toEqual({ verb: 'Searched', object: 'your folder' })
  })

  it('an uncurated tool says whose it is', () => {
    expect(summaryPhrase('linear__delete_everything', 2)).toEqual({
      verb: 'Used',
      object: 'Linear',
    })
  })
})
