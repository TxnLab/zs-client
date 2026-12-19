import { describe, expect, it } from 'vitest'
import {
  conversationMarkdownFilename,
  serializeConversationToMarkdown,
} from './export-conversation-markdown'
import type { Message } from '../persistence'
import type { ResponseItem } from '../state/conversation/response-item'

function text(value: string): ResponseItem {
  return { type: 'text', id: `t-${value.slice(0, 4)}`, text: value, annotations: [] }
}

function turn(role: Message['role'], items: ResponseItem[]): Pick<Message, 'role' | 'items'> {
  return { role, items }
}

describe('serializeConversationToMarkdown', () => {
  it('emits the title heading and labels turns by role', () => {
    const md = serializeConversationToMarkdown({ title: 'Trip planning' }, [
      turn('user', [text('Where should I go?')]),
      turn('assistant', [text('How about Lisbon?')]),
    ])
    expect(md).toBe(
      '# Trip planning\n\n' +
        '**You:**\n\nWhere should I go?\n\n' +
        '---\n\n' +
        '**Assistant:**\n\nHow about Lisbon?\n',
    )
  })

  it('separates consecutive turns with a --- thematic break', () => {
    const md = serializeConversationToMarkdown({ title: 'T' }, [
      turn('user', [text('one')]),
      turn('assistant', [text('two')]),
      turn('user', [text('three')]),
    ])
    expect(md).toBe(
      '# T\n\n**You:**\n\none\n\n---\n\n**Assistant:**\n\ntwo\n\n---\n\n**You:**\n\nthree\n',
    )
    // No leading/trailing divider — only between turns.
    expect(md).not.toMatch(/^# T\n\n---/)
    expect(md.endsWith('three\n')).toBe(true)
  })

  it('falls back to "Chat" for an untitled conversation', () => {
    expect(serializeConversationToMarkdown({ title: null }, [turn('user', [text('hi')])])).toBe(
      '# Chat\n\n**You:**\n\nhi\n',
    )
    // Whitespace-only titles also fall back.
    expect(serializeConversationToMarkdown({ title: '   ' }, [])).toBe('# Chat\n')
  })

  it('omits reasoning, tool_call, and zs_tool_call items from the transcript', () => {
    const md = serializeConversationToMarkdown({ title: 'T' }, [
      turn('assistant', [
        { type: 'reasoning', id: 'r1', text: 'internal scratchpad' },
        { type: 'tool_call', id: 'tc1', name: 'search', arguments: '{"q":"x"}' },
        { type: 'zs_tool_call', id: 'h1', callId: 'c1', tool: 'web', status: 'completed' },
        text('The visible answer.'),
      ]),
    ])
    expect(md).toContain('The visible answer.')
    expect(md).not.toContain('internal scratchpad')
    expect(md).not.toContain('search')
    expect(md).not.toContain('web')
    expect(md).toBe('# T\n\n**Assistant:**\n\nThe visible answer.\n')
  })

  it('omits images with a readable placeholder by default (includeImages off)', () => {
    const dataUrl = 'data:image/png;base64,AAAA'
    const md = serializeConversationToMarkdown({ title: 'T' }, [
      turn('user', [text('look at this'), { type: 'image', id: 'i1', mime: 'image/png', dataUrl }]),
    ])
    expect(md).toBe('# T\n\n**You:**\n\nlook at this\n\n_[image omitted from export]_\n')
    expect(md).not.toContain(dataUrl)
  })

  it('embeds an image inline when includeImages is on and a data URI is available', () => {
    const dataUrl = 'data:image/png;base64,AAAA'
    const md = serializeConversationToMarkdown(
      { title: 'T' },
      [
        turn('user', [
          text('look at this'),
          { type: 'image', id: 'i1', mime: 'image/png', dataUrl },
        ]),
      ],
      { includeImages: true },
    )
    expect(md).toBe(`# T\n\n**You:**\n\nlook at this\n\n![image](${dataUrl})\n`)
  })

  it('falls back to _[image]_ rather than dropping an image with no data URI when embedding', () => {
    const md = serializeConversationToMarkdown(
      { title: 'T' },
      [turn('assistant', [{ type: 'image', id: 'i1', mime: 'image/png', dataUrl: '' }])],
      { includeImages: true },
    )
    expect(md).toBe('# T\n\n**Assistant:**\n\n_[image]_\n')
  })

  it('omits developer-role (compaction-anchor) turns', () => {
    const md = serializeConversationToMarkdown({ title: 'T' }, [
      turn('developer', [text('rollup summary of earlier turns')]),
      turn('user', [text('continue')]),
    ])
    expect(md).not.toContain('rollup summary')
    expect(md).toBe('# T\n\n**You:**\n\ncontinue\n')
  })

  it('concatenates multiple text items in a turn with a blank line', () => {
    const md = serializeConversationToMarkdown({ title: 'T' }, [
      turn('assistant', [text('First part.'), text('Second part.')]),
    ])
    expect(md).toBe('# T\n\n**Assistant:**\n\nFirst part.\n\nSecond part.\n')
  })

  it('strips inline reasoning-tag leaks from rendered text', () => {
    const md = serializeConversationToMarkdown({ title: 'T' }, [
      turn('assistant', [text('<think>secret</think>Clean reply.')]),
    ])
    expect(md).not.toContain('secret')
    expect(md).toContain('Clean reply.')
  })

  it('skips turns whose only items are non-renderable', () => {
    const md = serializeConversationToMarkdown({ title: 'T' }, [
      turn('assistant', [{ type: 'reasoning', id: 'r1', text: 'thinking' }]),
      turn('user', [text('hello')]),
    ])
    expect(md).toBe('# T\n\n**You:**\n\nhello\n')
  })
})

describe('serializeConversationToMarkdown — imitated tool results', () => {
  it('exports an answer cut at a result block the model wrote, with the notice', () => {
    const fake =
      'Totals:\n<tool_result name="query_table">sum 57,344.56</tool_result>\nSo 57,344.56.'
    const md = serializeConversationToMarkdown({ title: 'T' }, [
      turn('user', [text(fake)]),
      turn('assistant', [text(fake)]),
    ])
    const [userPart, assistantPart] = md.split('---')
    // A user's own text is theirs, whatever it contains.
    expect(userPart).toContain('So 57,344.56.')
    expect(assistantPart).toContain('Totals:')
    expect(assistantPart).not.toContain('57,344.56')
    expect(assistantPart).toContain("these numbers weren't computed")
  })
})

describe('conversationMarkdownFilename', () => {
  it('slugifies a title to lowercase kebab-case and appends .md', () => {
    expect(conversationMarkdownFilename('Trip planning')).toBe('trip-planning.md')
    expect(conversationMarkdownFilename('My Chat!')).toBe('my-chat.md')
  })

  it('collapses runs of symbols, lowercases, and trims leading/trailing separators', () => {
    expect(conversationMarkdownFilename('  Hello, World  ')).toBe('hello-world.md')
    expect(conversationMarkdownFilename('a / b : C')).toBe('a-b-c.md')
  })

  it('falls back to "conversation" for empty, null, or symbol-only titles', () => {
    expect(conversationMarkdownFilename(null)).toBe('conversation.md')
    expect(conversationMarkdownFilename('')).toBe('conversation.md')
    expect(conversationMarkdownFilename('   ')).toBe('conversation.md')
    expect(conversationMarkdownFilename('!!!')).toBe('conversation.md')
  })

  it('caps the slug length', () => {
    const filename = conversationMarkdownFilename('a'.repeat(200))
    expect(filename.endsWith('.md')).toBe(true)
    expect(filename.length).toBeLessThanOrEqual(83)
  })
})
