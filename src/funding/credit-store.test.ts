import { afterEach, describe, expect, it, vi } from 'vitest'

import { creditKeys, upstashCreditStore } from './credit-store'
import { makeHasher } from './sponsor-store'

const SECRET = 'a'.repeat(64)

describe('creditKeys', () => {
  const keys = creditKeys(makeHasher(SECRET))

  it('keeps no raw identifier in a counter key', () => {
    for (const k of [keys.counter('cred', 'cred-123', 5), keys.counter('ip', '203.0.113.9', 5)]) {
      expect(k).not.toContain('cred-123')
      expect(k).not.toContain('203.0.113.9')
    }
  })

  it('gives one identifier a different pseudonym each epoch and per counter', () => {
    const digest = (k: string) => k.split(':').pop()
    expect(digest(keys.counter('ip', 'x', 5))).not.toBe(digest(keys.counter('ip', 'x', 6)))
    expect(digest(keys.counter('ip', 'x', 5))).not.toBe(digest(keys.counter('cred', 'x', 5)))
    expect(keys.counter('ip', 'x', 5)).toBe(keys.counter('ip', 'x', 5))
  })

  it('keeps the whole-day counter and the day key readable', () => {
    expect(keys.counter('all', 'ignored', 5)).toBe('zs:credit:all:5')
    expect(keys.dayKey('ee:ab01:5')).toBe('zs:credit:daykey:ee:ab01:5')
  })
})

describe('upstashCreditStore', () => {
  afterEach(() => vi.unstubAllGlobals())

  function stubFetch(answer: unknown) {
    const f = vi.fn(async () => new Response(JSON.stringify(answer), { status: 200 }))
    vi.stubGlobal('fetch', f)
    return f
  }

  const store = () => upstashCreditStore({ url: 'https://kv.example', token: 't' }, SECRET)
  const body = (f: ReturnType<typeof stubFetch>) =>
    JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)

  it('adds with an expiry in one round trip and returns the total', async () => {
    const f = stubFetch([{ result: 7 }, { result: 1 }])
    expect(await store().add('cred', 'c', 5, 3, 100)).toBe(7)
    const [incr, expire] = body(f)
    expect(incr[0]).toBe('INCRBY')
    expect(incr[2]).toBe(3)
    expect(expire).toEqual(['EXPIRE', incr[1], 100])
    expect((f.mock.calls[0] as unknown as [string])[0]).toBe('https://kv.example/pipeline')
  })

  it('takes a charge back by the same key', async () => {
    const f = stubFetch({ result: 4 })
    await store().subtract('cred', 'c', 5, 3)
    const keys = creditKeys(makeHasher(SECRET))
    expect(body(f)).toEqual(['DECRBY', keys.counter('cred', 'c', 5), 3])
  })

  it('stores a day key only if the slot is empty', async () => {
    let f = stubFetch({ result: 'OK' })
    expect(await store().putDayKey('ee:ab:5', 'sealed', 60)).toBe(true)
    expect(body(f)).toEqual(['SET', 'zs:credit:daykey:ee:ab:5', 'sealed', 'NX', 'EX', 60])
    vi.unstubAllGlobals()
    f = stubFetch({ result: null })
    expect(await store().putDayKey('ee:ab:5', 'sealed', 60)).toBe(false)
  })

  it('reads a day key, or null', async () => {
    const f = stubFetch({ result: 'sealed' })
    expect(await store().getDayKey('ee:ab:5')).toBe('sealed')
    expect(body(f)).toEqual(['GET', 'zs:credit:daykey:ee:ab:5'])
    vi.unstubAllGlobals()
    stubFetch({ result: null })
    expect(await store().getDayKey('ee:ab:5')).toBeNull()
  })
})
