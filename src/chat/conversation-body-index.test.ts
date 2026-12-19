import { afterEach, describe, expect, it } from 'vitest'
import type { EncryptionCodec } from '../persistence/index.ts'
import {
  __resetBodyIndexForTests,
  ensureBuilt,
  isBuilt,
  removeConversation,
  search,
  syncConversation,
  type IndexableMessage,
} from './conversation-body-index.ts'

afterEach(() => {
  __resetBodyIndexForTests()
})

// The codec is never touched when a loader is injected (the loader ignores it),
// so a bare stub is fine.
const FAKE_CODEC = {} as EncryptionCodec

function mkMsg(p: {
  id: string
  conversationId: string
  role: 'user' | 'assistant' | 'developer'
  text: string
  createdAt?: string
  compactedOut?: boolean
}): IndexableMessage {
  return {
    id: p.id,
    conversationId: p.conversationId,
    role: p.role,
    createdAt: p.createdAt ?? '2026-01-01T00:00:00.000Z',
    items: [{ type: 'text', id: `${p.id}-t`, text: p.text, annotations: [] }],
    compactedOut: p.compactedOut ?? false,
  }
}

function loaderOf(messages: IndexableMessage[]) {
  return async () => messages
}

const NOW = Date.parse('2026-02-01T00:00:00.000Z')

describe('conversation body index', () => {
  it('indexes both user and assistant bodies and ranks the body match first', async () => {
    await ensureBuilt(
      FAKE_CODEC,
      loaderOf([
        mkMsg({
          id: 'a1',
          conversationId: 'A',
          role: 'user',
          text: 'how do I configure webpack aliases',
        }),
        mkMsg({
          id: 'a2',
          conversationId: 'A',
          role: 'assistant',
          text: 'set resolve.alias in the config',
        }),
        mkMsg({
          id: 'b1',
          conversationId: 'B',
          role: 'user',
          text: 'best pizza dough hydration ratio',
        }),
      ]),
    )
    const titles = new Map<string, string | null>([
      ['A', null],
      ['B', null],
    ])
    const hits = search('webpack', titles, NOW)
    expect(hits).toHaveLength(1)
    expect(hits[0].conversationId).toBe('A')
    expect(hits[0].messageId).toBe('a1')
    // The snippet carries a highlighted match.
    expect(hits[0].segments.some((s) => s.isMatch)).toBe(true)
  })

  it('matches an assistant-only term', async () => {
    await ensureBuilt(
      FAKE_CODEC,
      loaderOf([
        mkMsg({ id: 'a1', conversationId: 'A', role: 'user', text: 'help me' }),
        mkMsg({
          id: 'a2',
          conversationId: 'A',
          role: 'assistant',
          text: 'use the quaternion approach',
        }),
      ]),
    )
    const hits = search('quaternion', new Map([['A', null]]), NOW)
    expect(hits).toHaveLength(1)
    expect(hits[0].messageId).toBe('a2')
    expect(hits[0].role).toBe('assistant')
  })

  it('includes compacted-out messages and flags them', async () => {
    await ensureBuilt(
      FAKE_CODEC,
      loaderOf([
        mkMsg({
          id: 'a1',
          conversationId: 'A',
          role: 'user',
          text: 'the archaeopteryx fossil discussion',
          compactedOut: true,
        }),
      ]),
    )
    const hits = search('archaeopteryx', new Map([['A', null]]), NOW)
    expect(hits).toHaveLength(1)
    expect(hits[0].compactedOut).toBe(true)
  })

  it('does not index developer-role (compaction anchor) rows', async () => {
    await ensureBuilt(
      FAKE_CODEC,
      loaderOf([
        mkMsg({
          id: 'd1',
          conversationId: 'A',
          role: 'developer',
          text: 'rollup summary mentions kubernetes',
        }),
      ]),
    )
    expect(search('kubernetes', new Map([['A', null]]), NOW)).toHaveLength(0)
  })

  it('surfaces a title-only match even with no body hit (title boost)', async () => {
    await ensureBuilt(
      FAKE_CODEC,
      loaderOf([
        mkMsg({ id: 'a1', conversationId: 'A', role: 'user', text: 'unrelated body text' }),
      ]),
    )
    const hits = search('taxes', new Map([['A', 'Filing my taxes for 2026']]), NOW)
    expect(hits).toHaveLength(1)
    expect(hits[0].conversationId).toBe('A')
    // No body match → snippet is a plain head slice.
    expect(hits[0].segments.every((s) => !s.isMatch)).toBe(true)
  })

  it('returns at most one row per conversation (best message)', async () => {
    await ensureBuilt(
      FAKE_CODEC,
      loaderOf([
        mkMsg({ id: 'a1', conversationId: 'A', role: 'user', text: 'widget widget widget' }),
        mkMsg({ id: 'a2', conversationId: 'A', role: 'assistant', text: 'one widget here' }),
      ]),
    )
    const hits = search('widget', new Map([['A', null]]), NOW)
    expect(hits).toHaveLength(1)
    // The denser message wins.
    expect(hits[0].messageId).toBe('a1')
  })

  it('boosts the more recent conversation among equal body relevance', async () => {
    await ensureBuilt(
      FAKE_CODEC,
      loaderOf([
        mkMsg({
          id: 'old',
          conversationId: 'OLD',
          role: 'user',
          text: 'shared keyword here',
          createdAt: '2025-06-01T00:00:00.000Z',
        }),
        mkMsg({
          id: 'new',
          conversationId: 'NEW',
          role: 'user',
          text: 'shared keyword here',
          createdAt: '2026-01-30T00:00:00.000Z',
        }),
      ]),
    )
    const hits = search(
      'keyword',
      new Map([
        ['OLD', null],
        ['NEW', null],
      ]),
      NOW,
    )
    expect(hits.map((h) => h.conversationId)).toEqual(['NEW', 'OLD'])
  })

  it('makes a newly synced turn searchable without a full rebuild ceremony', async () => {
    await ensureBuilt(
      FAKE_CODEC,
      loaderOf([mkMsg({ id: 'a1', conversationId: 'A', role: 'user', text: 'initial message' })]),
    )
    expect(search('flux', new Map([['A', null]]), NOW)).toHaveLength(0)
    // A new turn lands and the listener re-syncs the conversation.
    syncConversation('A', [
      mkMsg({ id: 'a1', conversationId: 'A', role: 'user', text: 'initial message' }),
      mkMsg({
        id: 'a2',
        conversationId: 'A',
        role: 'assistant',
        text: 'now discussing flux capacitors',
      }),
    ])
    const hits = search('flux', new Map([['A', null]]), NOW)
    expect(hits).toHaveLength(1)
    expect(hits[0].messageId).toBe('a2')
  })

  it('drops a conversation on removeConversation', async () => {
    await ensureBuilt(
      FAKE_CODEC,
      loaderOf([
        mkMsg({ id: 'a1', conversationId: 'A', role: 'user', text: 'deletable content here' }),
      ]),
    )
    expect(search('deletable', new Map([['A', null]]), NOW)).toHaveLength(1)
    removeConversation('A')
    expect(search('deletable', new Map([['A', null]]), NOW)).toHaveLength(0)
  })

  it('is idempotent: a second ensureBuilt does not rebuild', async () => {
    let calls = 0
    const loader = async () => {
      calls++
      return [mkMsg({ id: 'a1', conversationId: 'A', role: 'user', text: 'hello world' })]
    }
    await ensureBuilt(FAKE_CODEC, loader)
    await ensureBuilt(FAKE_CODEC, loader)
    expect(calls).toBe(1)
    expect(isBuilt()).toBe(true)
  })

  it('coalesces concurrent first-search builds into one decrypt pass', async () => {
    let calls = 0
    const loader = async () => {
      calls++
      return [mkMsg({ id: 'a1', conversationId: 'A', role: 'user', text: 'hello world' })]
    }
    await Promise.all([ensureBuilt(FAKE_CODEC, loader), ensureBuilt(FAKE_CODEC, loader)])
    expect(calls).toBe(1)
  })

  it('empty query returns no hits (modal keeps its recency list)', async () => {
    await ensureBuilt(
      FAKE_CODEC,
      loaderOf([mkMsg({ id: 'a1', conversationId: 'A', role: 'user', text: 'something' })]),
    )
    expect(search('   ', new Map([['A', null]]), NOW)).toEqual([])
  })
})
