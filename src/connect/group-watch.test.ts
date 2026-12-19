import { describe, expect, it, vi } from 'vitest'

import { FUND_VALIDITY_ROUNDS } from './fund-group'
import { GROUP_WATCH_MAX_WINDOW_ROUNDS, watchGroup, type GroupWatchDeps } from './group-watch'
import { REVOKE_VALIDITY_ROUNDS } from './revoke-group'
import { SWAP_VALIDITY_ROUNDS, watchSwap } from './swap-watch'

// The watch's behaviour is pinned through its swap names in swap-watch.test.ts.

function deps(blocks: Record<string, string[]>): GroupWatchDeps {
  return {
    checkNetwork: vi.fn(async () => {}),
    blockTxIds: vi.fn(async (round: bigint) => blocks[round.toString()] ?? ['STRANGER']),
    pause: vi.fn(async () => {}),
    now: () => 0,
  }
}

describe('watchGroup', () => {
  // A group signed for longer than the watch waits out would read as
  // undecided every time its confirmation was lost.
  it('waits out every window Connect signs', () => {
    expect(SWAP_VALIDITY_ROUNDS).toBeLessThanOrEqual(GROUP_WATCH_MAX_WINDOW_ROUNDS)
    expect(FUND_VALIDITY_ROUNDS).toBeLessThanOrEqual(GROUP_WATCH_MAX_WINDOW_ROUNDS)
    expect(REVOKE_VALIDITY_ROUNDS).toBeLessThanOrEqual(GROUP_WATCH_MAX_WINDOW_ROUNDS)
  })

  it('is the watch the swap path uses', () => {
    expect(watchSwap).toBe(watchGroup)
  })

  it('confirms a group on any of its ids, and expires one found nowhere', async () => {
    const ref = { txIds: ['A', 'B'], firstValid: 10n, lastValid: 20n }
    expect(await watchGroup(ref, deps({ '13': ['B'] }))).toEqual({ kind: 'confirmed', round: 13n })
    expect(await watchGroup(ref, deps({}))).toEqual({ kind: 'expired' })
  })

  // performance.now() counts from the page's load, not from zero: two minutes
  // are counted from when this watch began.
  it('counts its two minutes from its own start, on a clock that began long before', async () => {
    const ref = { txIds: ['A'], firstValid: 10n, lastValid: 12n }
    let clock = 500_000
    let firstPass = true
    const d: GroupWatchDeps = {
      checkNetwork: async () => {},
      blockTxIds: async (round) => {
        if (firstPass) {
          firstPass = false
          throw new Error('404')
        }
        return round === 11n ? ['A'] : []
      },
      pause: vi.fn(async (ms: number) => {
        clock += ms
      }),
      now: () => clock,
    }
    expect(await watchGroup(ref, d)).toEqual({ kind: 'confirmed', round: 11n })
    expect(d.pause).toHaveBeenCalledTimes(1)
  })
})
