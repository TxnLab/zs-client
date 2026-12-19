import { beforeEach, describe, expect, it, vi } from 'vitest'

import { countEscrowOptIns } from './app-optins'

const searchAccounts = vi.fn()

vi.mock('./indexer', () => ({
  getIndexerClient: () => ({ searchAccounts }),
}))

vi.mock('./escrow-app-id', () => ({
  resolveEscrowAppId: () => 12345n,
}))

interface Page {
  accounts: unknown[]
  currentRound: bigint
  nextToken?: string
}

// Records what each request was parameterized with, so a test can assert the
// next-token threading (and that the app-id / exclude filters are applied).
interface Call {
  applicationID?: bigint
  exclude?: string
  limit?: number
  nextToken?: string
}

function stubPages(pages: Page[]): Call[] {
  const calls: Call[] = []
  let i = 0
  searchAccounts.mockImplementation(() => {
    const call: Call = {}
    calls.push(call)
    const req = {
      applicationID(id: bigint) {
        call.applicationID = id
        return req
      },
      exclude(value: string) {
        call.exclude = value
        return req
      },
      limit(value: number) {
        call.limit = value
        return req
      },
      nextToken(token: string) {
        call.nextToken = token
        return req
      },
      do: () => Promise.resolve(pages[i++]),
    }
    return req
  })
  return calls
}

function accounts(n: number): unknown[] {
  return Array.from({ length: n }, (_, k) => ({ address: `A${k}` }))
}

beforeEach(() => {
  searchAccounts.mockReset()
})

describe('countEscrowOptIns', () => {
  it('counts a single page and applies the app-id / exclude filters', async () => {
    const calls = stubPages([{ accounts: accounts(7), currentRound: 100n }])
    await expect(countEscrowOptIns()).resolves.toEqual({
      count: 7,
      currentRound: 100n,
      truncated: false,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({ applicationID: 12345n, exclude: 'all', limit: 1000 })
  })

  it('keeps paging after a SHORT page that still carries a next-token', async () => {
    // The regression this guards: the live indexer returns a next-token even
    // when the page it just served was well under `limit`. Stopping on a short
    // page would silently drop everything past the first partial page.
    const calls = stubPages([
      { accounts: accounts(40), currentRound: 100n, nextToken: 'tok-1' },
      { accounts: accounts(3), currentRound: 101n, nextToken: 'tok-2' },
      { accounts: [], currentRound: 102n },
    ])
    await expect(countEscrowOptIns()).resolves.toEqual({
      count: 43,
      currentRound: 102n,
      truncated: false,
    })
    expect(calls.map((c) => c.nextToken)).toEqual([undefined, 'tok-1', 'tok-2'])
  })

  it('stops when a page omits the next-token', async () => {
    const calls = stubPages([
      { accounts: accounts(1000), currentRound: 100n, nextToken: 'tok-1' },
      { accounts: accounts(12), currentRound: 101n },
    ])
    await expect(countEscrowOptIns()).resolves.toEqual({
      count: 1012,
      currentRound: 101n,
      truncated: false,
    })
    expect(calls).toHaveLength(2)
  })

  it('caps runaway pagination and reports the count as truncated', async () => {
    // An indexer that never stops handing back tokens must not spin the tab.
    const pages: Page[] = Array.from({ length: 40 }, (_, i) => ({
      accounts: accounts(1000),
      currentRound: 100n,
      nextToken: `tok-${i}`,
    }))
    const calls = stubPages(pages)
    const result = await countEscrowOptIns()
    expect(result.truncated).toBe(true)
    expect(result.count).toBe(25_000)
    expect(calls).toHaveLength(25)
  })
})
