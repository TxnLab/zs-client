import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  connectorWorkingLabel,
  messagesRanConnectors,
  messagesUseConnectors,
} from './connector-name.ts'

type Item = {
  type: string
  name?: string
  id?: string
  arguments?: string
  connectorDecision?: string
}
const msg = (items: Item[], extra: Record<string, unknown> = {}) => ({ items, ...extra })

beforeEach(() => vi.stubEnv('VITE_ZS_CONNECTORS', '1'))
afterEach(() => vi.unstubAllEnvs())

describe('whether a conversation used connectors', () => {
  it('is true once any message carries a connector call', () => {
    expect(
      messagesUseConnectors([
        msg([{ type: 'text' }]),
        msg([
          { type: 'reasoning' },
          { type: 'tool_call', name: 'notion__fetch', id: 'fc_1', arguments: '' },
        ]),
      ]),
    ).toBe(true)
  })

  // Persistence blanks connector arguments; the name is what survives.
  it('reads the persisted shape, name kept and arguments blanked', () => {
    expect(
      messagesUseConnectors([
        msg([{ type: 'tool_call', name: 'linear__get_issue', arguments: '' }]),
      ]),
    ).toBe(true)
  })

  it('counts a Google Drive call, list or read', () => {
    for (const name of ['drive__list', 'drive__read']) {
      expect(messagesUseConnectors([msg([{ type: 'tool_call', name, arguments: '' }])])).toBe(true)
    }
    expect(messagesUseConnectors([msg([{ type: 'tool_call', name: 'drive_read' }])])).toBe(false)
  })

  // The local folder's tools taint like any vendor's: a note's text reaches
  // the answer the same way.
  it('counts a local-folder call, search or read', () => {
    for (const name of ['folder__search', 'folder__read']) {
      expect(messagesUseConnectors([msg([{ type: 'tool_call', name, arguments: '' }])])).toBe(true)
    }
    expect(messagesUseConnectors([msg([{ type: 'tool_call', name: 'folder_read' }])])).toBe(false)
    expect(messagesUseConnectors([msg([{ type: 'tool_call', name: 'folderx__read' }])])).toBe(false)
  })

  // Its name before the rename to `folder__`: chats from then stay tainted.
  it('counts a local-folder call under its old `notes__` name', () => {
    for (const name of ['notes__search', 'notes__read']) {
      expect(messagesUseConnectors([msg([{ type: 'tool_call', name, arguments: '' }])])).toBe(true)
    }
    expect(messagesUseConnectors([msg([{ type: 'tool_call', name: 'notes_read' }])])).toBe(false)
    expect(messagesUseConnectors([msg([{ type: 'tool_call', name: 'notesx__read' }])])).toBe(false)
  })

  // A compacted-out message still left its content in the answers after it.
  it('counts a compacted-out message like any other', () => {
    expect(
      messagesUseConnectors([
        msg([{ type: 'tool_call', name: 'linear__list_issues' }], { compactedOut: true }),
        msg([{ type: 'text' }]),
      ]),
    ).toBe(true)
  })

  it('is false for docs and table calls, web tool pills, and plain chat', () => {
    expect(
      messagesUseConnectors([
        msg([{ type: 'tool_call', name: 'zerosignal_docs' }]),
        msg([{ type: 'tool_call', name: 'query_table' }]),
        msg([{ type: 'hayai_tool_call', name: 'linear__list_issues' }]),
        msg([{ type: 'text' }]),
      ]),
    ).toBe(false)
    expect(messagesUseConnectors([])).toBe(false)
  })

  it('ignores a malformed call with no name instead of throwing', () => {
    expect(messagesUseConnectors([msg([{ type: 'tool_call' }])])).toBe(false)
  })

  it('is always false in a build without connectors', () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '')
    expect(messagesUseConnectors([msg([{ type: 'tool_call', name: 'linear__list_issues' }])])).toBe(
      false,
    )
  })
})

describe("the turn's loader while a lookup runs", () => {
  it('names each connector, and no connector by another’s name', () => {
    expect(connectorWorkingLabel('drive__read')).toBe('Checking Google Drive…')
    expect(connectorWorkingLabel('drive__list')).toBe('Checking Google Drive…')
    expect(connectorWorkingLabel('notion__fetch')).toBe('Checking Notion…')
    expect(connectorWorkingLabel('linear__get_issue')).toBe('Checking Linear…')
    expect(connectorWorkingLabel('folder__read')).toBe('Checking your folder…')
    expect(connectorWorkingLabel('notes__read')).toBe('Checking your folder…')
    expect(connectorWorkingLabel('future__tool')).toBe('Checking…')
  })
})

// The history line tells the model its earlier connector answers were
// grounded, which a chat whose every call was declined can't claim.
describe('whether a connector call actually ran', () => {
  const run = (over: Partial<Item> = {}): Item => ({
    type: 'tool_call',
    name: 'notion__fetch',
    id: 'fc_1',
    arguments: '',
    ...over,
  })

  it('is true for a call with no recorded decision', () => {
    expect(messagesRanConnectors([msg([run()])])).toBe(true)
  })

  it.each(['denied', 'not-sent', 'expired', 'not-run', 'limit', 'budget'])(
    'is false when the only call was %s, though the taint still counts it',
    (decision) => {
      const history = [msg([run({ connectorDecision: decision })])]
      expect(messagesRanConnectors(history)).toBe(false)
      expect(messagesUseConnectors(history)).toBe(true)
    },
  )

  it('is true when any one call ran, in any message, compacted out or not', () => {
    expect(
      messagesRanConnectors([
        msg([run({ connectorDecision: 'denied' })]),
        msg([run({ name: 'folder__read' })], { compactedOut: true }),
      ]),
    ).toBe(true)
  })

  it('ignores docs and table calls, and is false without the build flag', () => {
    expect(messagesRanConnectors([msg([run({ name: 'zerosignal_docs' })])])).toBe(false)
    vi.stubEnv('VITE_ZS_CONNECTORS', '')
    expect(messagesRanConnectors([msg([run()])])).toBe(false)
  })
})
