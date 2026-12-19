import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  CHAT_VENDOR_IDS,
  CURATED_CHAT_TOOLS,
  connectorToolName,
  parseConnectorToolName,
} from './chat-allowlist.ts'
import { isConnectorToolName } from './connector-name.ts'

beforeEach(() => vi.stubEnv('VITE_ZS_CONNECTORS', '1'))
afterEach(() => vi.unstubAllEnvs())

describe('connector tool names', () => {
  it('every curated tool round-trips from its wire name to the vendor’s own name', () => {
    for (const vendorId of CHAT_VENDOR_IDS) {
      for (const tool of CURATED_CHAT_TOOLS[vendorId]) {
        const wire = connectorToolName(vendorId, tool.local)
        expect(wire).toMatch(/^[a-zA-Z0-9_]{1,64}$/)
        expect(parseConnectorToolName(wire)).toEqual({ vendorId, tool })
      }
    }
  })

  it('names the curated set exactly: read-only Linear, Notion, Google Drive and local-folder tools, Notion renamed', () => {
    const wire = CHAT_VENDOR_IDS.flatMap((v) =>
      CURATED_CHAT_TOOLS[v].map((t) => [connectorToolName(v, t.local), t.vendorTool]),
    )
    expect(wire).toEqual([
      ['linear__list_issues', 'list_issues'],
      ['linear__get_issue', 'get_issue'],
      ['linear__list_projects', 'list_projects'],
      ['notion__search', 'notion-search'],
      ['notion__fetch', 'notion-fetch'],
      ['drive__list', 'list'],
      ['drive__read', 'read'],
      ['folder__list', 'list'],
      ['folder__search', 'search'],
      ['folder__read', 'read'],
    ])
  })

  it('does not parse anything off the allowlist, including vendor write tools', () => {
    for (const name of [
      'notion__update_page',
      'notion__notion-search',
      'notion-search',
      'linear__save_issue',
      'linear__list_issues_all',
      'linear__LIST_ISSUES',
      'notion__searchx',
      'linear__',
      'asana__search',
      'folder__write',
      'folder__Read',
      'folder__',
      'zerosignal_docs',
    ]) {
      expect(parseConnectorToolName(name)).toBeNull()
    }
  })

  it('refuses a name outside the strictest function-name charset', () => {
    expect(() => connectorToolName('notion', 'notion-search')).toThrow()
    // 'linear__' is 8 characters: 56 more is exactly 64, one more is over.
    expect(connectorToolName('linear', 'x'.repeat(56))).toHaveLength(64)
    expect(() => connectorToolName('linear', 'x'.repeat(57))).toThrow()
  })

  it('knows connector tools by vendor prefix, allowlisted or not, and only with the build flag', () => {
    expect(isConnectorToolName('linear__list_issues')).toBe(true)
    expect(isConnectorToolName('notion__update_page')).toBe(true)
    expect(isConnectorToolName('query_table')).toBe(false)
    expect(isConnectorToolName('linearlist')).toBe(false)
    // connector-name.ts keeps its own prefix list; every chat vendor is on it.
    for (const v of CHAT_VENDOR_IDS) expect(isConnectorToolName(`${v}__anything`)).toBe(true)
    // And the local folder's name before the rename, which no build offers
    // and no curated entry answers to, but which old chats still hold.
    expect(isConnectorToolName('notes__read')).toBe(true)
    expect(parseConnectorToolName('notes__read')).toBeNull()
    vi.stubEnv('VITE_ZS_CONNECTORS', '')
    expect(isConnectorToolName('linear__list_issues')).toBe(false)
  })
})

describe("the local folder tools, in the model's words", () => {
  const folder = (local: string) =>
    CURATED_CHAT_TOOLS.folder.find((t) => t.local === local)!.description

  it('say which files are searched, and that code and spreadsheets are not yet', () => {
    expect(folder('search')).toContain('Markdown, text, PDF, Word and HTML files are searched')
    expect(folder('search')).toContain('code and spreadsheets are not searched yet')
    expect(folder('read')).toContain('for a PDF, Word or HTML file, lines of its extracted text')
  })

  it('speak of files, not notes, except for what only notes have', () => {
    for (const local of ['list', 'search']) expect(folder(local)).not.toMatch(/\bnotes?\b/)
    // Wikilinks are a note's own.
    expect(folder('read')).toContain('For a note, the result lists the paths')
  })
})
