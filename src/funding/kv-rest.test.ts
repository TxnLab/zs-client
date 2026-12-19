import { afterEach, describe, expect, it, vi } from 'vitest'

import { KvRest } from './kv-rest'

function answer(body: unknown, status = 200) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(body, { status })),
  )
}

const kv = () => new KvRest({ url: 'https://kv.example', token: 't' })

describe('KvRest', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('returns a command result, and null for none', async () => {
    answer({ result: 'v' })
    expect(await kv().command(['GET', 'k'])).toBe('v')
    answer({})
    expect(await kv().command(['GET', 'k'])).toBeNull()
  })

  it('throws on a failed command, by status or by error body', async () => {
    answer({ result: 'v' }, 500)
    await expect(kv().command(['GET', 'k'])).rejects.toThrow(/500/)
    answer({ error: 'WRONGTYPE' })
    await expect(kv().command(['GET', 'k'])).rejects.toThrow(/WRONGTYPE/)
  })

  it('returns each pipelined result in order, null for none', async () => {
    answer([{ result: 3 }, {}])
    expect(
      await kv().pipeline([
        ['INCRBY', 'k', 3],
        ['EXPIRE', 'k', 1],
      ]),
    ).toEqual([3, null])
  })

  it('throws when any pipelined command fails, or the call does', async () => {
    answer([{ result: 1 }, { error: 'WRONGTYPE' }])
    await expect(
      kv().pipeline([
        ['INCRBY', 'k', 1],
        ['EXPIRE', 'k', 1],
      ]),
    ).rejects.toThrow(/WRONGTYPE/)
    answer([{ result: 1 }], 502)
    await expect(kv().pipeline([['INCRBY', 'k', 1]])).rejects.toThrow(/502/)
    answer({ result: 1 })
    await expect(kv().pipeline([['INCRBY', 'k', 1]])).rejects.toThrow(/not an array/)
  })
})
