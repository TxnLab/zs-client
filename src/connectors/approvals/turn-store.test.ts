import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createTurnStore,
  LOCK_MARGIN_MS,
  promptTimeoutMs,
  type RequestPrompt,
  type ReviewPrompt,
} from './turn-store.ts'
import { promptsOpen } from './prompt-signal.ts'

afterEach(() => vi.useRealTimers())

const request = (key: string, over: Partial<RequestPrompt> = {}) => ({
  key,
  messageId: 'm',
  conversationId: 'c1',
  callId: key,
  itemId: key,
  vendor: 'linear' as const,
  tool: 'linear__list_issues',
  args: {},
  stage: 'request' as const,
  ...over,
})

const review = (key: string, over: Partial<ReviewPrompt> = {}) => ({
  ...request(key),
  stage: 'review' as const,
  sent: 'x',
  attested: null,
  ...over,
})

const open = (s: ReturnType<typeof createTurnStore>) => s.getSnapshot().prompts.map((p) => p.key)

describe('always allow covers exactly what it says', () => {
  it('the same connector, in the same chat, request prompts only', async () => {
    const s = createTurnStore({ timeoutMs: () => 60_000 })
    const sameChat = s.ask(request('a'))
    s.ask(request('notion', { vendor: 'notion', tool: 'notion__search' }))
    s.ask(request('other-chat', { conversationId: 'c2' }))
    s.ask(review('review'))
    expect(s.allowCovered('c1', 'linear', false)).toEqual(['a'])
    expect(await sameChat).toBe('covered-chat')
    expect(open(s)).toEqual(['notion', 'other-chat', 'review'])
  })

  it('every chat reaches the same connector in other chats too', async () => {
    const s = createTurnStore({ timeoutMs: () => 60_000 })
    const other = s.ask(request('other-chat', { conversationId: 'c2' }))
    s.ask(request('notion', { vendor: 'notion', tool: 'notion__search' }))
    s.allowCovered('c1', 'linear', true)
    expect(await other).toBe('covered-all')
    expect(open(s)).toEqual(['notion'])
  })
})

describe('waiting', () => {
  it('a turn already stopped never shows a prompt', async () => {
    const s = createTurnStore()
    const c = new AbortController()
    c.abort()
    await expect(s.ask(request('a', { messageId: 'stopped' }), c.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(open(s)).toEqual([])
    expect(promptsOpen('stopped')).toBe(false)
  })

  it('asking the same call again retires the earlier prompt as unanswered', async () => {
    const s = createTurnStore({ timeoutMs: () => 60_000 })
    const first = s.ask(request('a'))
    const second = s.ask(request('a'))
    expect(await first).toBe('expired')
    s.answer('a', 'allow')
    expect(await second).toBe('allow')
  })

  it('an answer tells subscribers, and the message stops waiting', async () => {
    const s = createTurnStore({ timeoutMs: () => 60_000 })
    const listener = vi.fn()
    s.subscribe(listener)
    void s.ask(request('a', { messageId: 'answered' }))
    expect(promptsOpen('answered')).toBe(true)
    listener.mockClear()
    s.answer('a', 'deny')
    expect(listener).toHaveBeenCalled()
    expect(promptsOpen('answered')).toBe(false)
  })

  it('never waits less than the lock margin, however short the lock', () => {
    expect(promptTimeoutMs(1_000)).toBe(LOCK_MARGIN_MS)
    expect(promptTimeoutMs(0)).toBe(LOCK_MARGIN_MS)
  })
})

describe('reset (lock, logout, profile switch)', () => {
  it('stops open prompts and forgets every chip', async () => {
    const s = createTurnStore({ timeoutMs: () => 60_000 })
    const pending = s.ask(request('a'))
    s.setActivity({
      key: 'm:a',
      messageId: 'm',
      callId: 'a',
      itemId: 'a',
      vendor: 'linear',
      tool: 'linear__list_issues',
      status: 'done',
      items: [{ title: 'secret title' }],
    })
    s.reset()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(s.getSnapshot()).toEqual({ prompts: [], activity: [] })
  })
})

describe('a round is one card (v3)', () => {
  it('prompts of one message and stage share the first one’s deadline and expire in one publish', async () => {
    vi.useFakeTimers()
    let t = 1_000
    const s = createTurnStore({ now: () => t, timeoutMs: () => 60_000 })
    const a = s.ask(request('a'))
    t += 5
    vi.advanceTimersByTime(5)
    const b = s.ask(request('b'))
    const c = s.ask(review('c'))
    const deadlines = Object.fromEntries(s.getSnapshot().prompts.map((p) => [p.key, p.deadline]))
    expect(deadlines).toEqual({ a: 61_000, b: 61_000, c: 61_005 })
    const publishes = vi.fn()
    s.subscribe(() => publishes(open(s)))
    vi.advanceTimersByTime(59_995)
    expect(await a).toBe('expired')
    expect(await b).toBe('expired')
    expect(publishes.mock.calls).toEqual([[['c']]])
    vi.advanceTimersByTime(5)
    expect(await c).toBe('expired')
  })

  it('a card answered in full starts the next one with a fresh deadline', async () => {
    vi.useFakeTimers()
    let t = 0
    const s = createTurnStore({ now: () => t, timeoutMs: () => 60_000 })
    const a = s.ask(request('a'))
    s.answer('a', 'allow')
    expect(await a).toBe('allow')
    t = 30_000
    vi.advanceTimersByTime(30_000)
    const b = s.ask(request('b'))
    expect(s.getSnapshot().prompts[0].deadline).toBe(90_000)
    // The answered card's timer is gone: nothing expires at its old deadline.
    vi.advanceTimersByTime(30_000)
    expect(open(s)).toEqual(['b'])
    vi.advanceTimersByTime(30_000)
    expect(await b).toBe('expired')
  })

  it('answerRound settles every line at once, in one publish', async () => {
    const s = createTurnStore({ timeoutMs: () => 60_000 })
    const a = s.ask(request('a'))
    const b = s.ask(request('b'))
    const other = s.ask(request('x', { messageId: 'other' }))
    const publishes = vi.fn()
    s.subscribe(() => publishes(open(s)))
    s.answerRound(
      new Map([
        ['a', 'always-reply'],
        ['b', 'deny'],
      ]),
    )
    expect(await a).toBe('always-reply')
    expect(await b).toBe('deny')
    expect(publishes.mock.calls).toEqual([[['x']]])
    s.answer('x', 'allow')
    expect(await other).toBe('allow')
  })

  it('a stopped line leaves the rest of its card waiting until its deadline', async () => {
    vi.useFakeTimers()
    const s = createTurnStore({ timeoutMs: () => 60_000 })
    const c = new AbortController()
    const a = s.ask(request('a'), c.signal)
    const b = s.ask(request('b'))
    c.abort()
    await expect(a).rejects.toMatchObject({ name: 'AbortError' })
    expect(open(s)).toEqual(['b'])
    vi.advanceTimersByTime(60_000)
    expect(await b).toBe('expired')
  })

  it('the session generation changes on reset, so grants from before it are void', () => {
    const s = createTurnStore()
    const before = s.generation()
    s.reset()
    expect(s.generation()).not.toBe(before)
    expect(s.generation()).toBe(s.generation())
  })
})
