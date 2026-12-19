import { describe, expect, it, vi } from 'vitest'

import {
  SWAP_VALIDITY_ROUNDS,
  SWAP_WATCH_MAX_MS,
  SWAP_WATCH_PAUSE_MS,
  watchSwap,
  type SwapRef,
  type SwapWatchDeps,
} from './swap-watch'

const FIRST = 1_000n
const LAST = FIRST + SWAP_VALIDITY_ROUNDS
const REF: SwapRef = { txIds: ['SWAPLEG'], firstValid: FIRST, lastValid: LAST }
const rounds = (from: bigint, to: bigint) => {
  const out: bigint[] = []
  for (let r = from; r <= to; r++) out.push(r)
  return out
}

/**
 * A chain whose blocks hold `blocks[round]` (others hold a stranger's
 * transaction), with a clock that moves only when the watch pauses.
 */
function chain(
  over: {
    blocks?: Record<string, string[]>
    blockTxIds?: (round: bigint) => Promise<string[]>
    checkNetwork?: () => Promise<void>
  } = {},
) {
  const log: string[] = []
  const read: bigint[] = []
  let clock = 0
  const deps = {
    checkNetwork: vi.fn(async () => {
      log.push('network')
      await over.checkNetwork?.()
    }),
    blockTxIds: vi.fn(async (round: bigint) => {
      log.push(`block:${round}`)
      if (over.blockTxIds) {
        const ids = await over.blockTxIds(round)
        read.push(round)
        return ids
      }
      read.push(round)
      return over.blocks?.[round.toString()] ?? ['STRANGER']
    }),
    pause: vi.fn(async (ms: number) => {
      log.push(`pause:${ms}`)
      clock += ms
    }),
    now: vi.fn(() => clock),
  } satisfies SwapWatchDeps
  return {
    deps,
    log,
    read,
    setClock: (ms: number) => {
      clock = ms
    },
  }
}

describe('watchSwap, a window it can read', () => {
  it.each([
    ['the first valid round', FIRST],
    ['a middle round', FIRST + 4n],
    ['the last valid round', LAST],
  ])('confirms a swap found in %s, at that round', async (_name, round) => {
    const { deps, read } = chain({ blocks: { [round.toString()]: ['OTHER', 'SWAPLEG'] } })
    expect(await watchSwap(REF, deps)).toEqual({ kind: 'confirmed', round })
    // In order, each once, and nothing past the match.
    expect(read).toEqual(rounds(FIRST, round))
  })

  it('confirms on any one of the swap’s ids', async () => {
    const ref = { ...REF, txIds: ['LEG0', 'LEG1', 'LEG2'] }
    const { deps } = chain({ blocks: { [(FIRST + 2n).toString()]: ['LEG2'] } })
    expect(await watchSwap(ref, deps)).toEqual({ kind: 'confirmed', round: FIRST + 2n })
  })

  it('says expired once every block in the window has been read without it', async () => {
    const { deps, read, log } = chain()
    expect(await watchSwap(REF, deps)).toEqual({ kind: 'expired' })
    expect(read).toEqual(rounds(FIRST, LAST))
    expect(log[0]).toBe('network')
    expect(log.at(-1)).toBe('network')
    expect(deps.pause).not.toHaveBeenCalled()
  })

  // The window is inclusive: the group can still confirm in lastValid itself.
  it('does not say expired before the block at lastValid has been read', async () => {
    const { deps, read } = chain({
      blockTxIds: async (round) => {
        if (round === LAST) throw new Error('404: no such round yet')
        return ['STRANGER']
      },
    })
    expect(await watchSwap(REF, deps)).toEqual({ kind: 'unknown' })
    expect(read).toEqual(rounds(FIRST, LAST - 1n))
  })
})

describe('watchSwap, a read that fails', () => {
  it('decides nothing on that pass, and resumes from the round it could not read', async () => {
    let failed = false
    const { deps, log, read } = chain({
      blockTxIds: async (round) => {
        if (round === FIRST + 3n && !failed) {
          failed = true
          throw new Error('404: no such round yet')
        }
        return round === FIRST + 5n ? ['SWAPLEG'] : ['STRANGER']
      },
    })
    expect(await watchSwap(REF, deps)).toEqual({ kind: 'confirmed', round: FIRST + 5n })
    // Each round read once, the one that failed included, and none skipped.
    expect(read).toEqual(rounds(FIRST, FIRST + 5n))
    expect(deps.pause).toHaveBeenCalledExactlyOnceWith(SWAP_WATCH_PAUSE_MS)
    expect(SWAP_WATCH_PAUSE_MS).toBe(3_000)
    const at = log.indexOf(`pause:${SWAP_WATCH_PAUSE_MS}`)
    expect(log.slice(at - 1, at + 3)).toEqual([
      `block:${FIRST + 3n}`,
      `pause:${SWAP_WATCH_PAUSE_MS}`,
      'network',
      `block:${FIRST + 3n}`,
    ])
  })

  it('reads no block on a pass whose network check fails', async () => {
    let checks = 0
    const { deps, log } = chain({
      checkNetwork: async () => {
        if (++checks === 1) throw new Error('this algod does not serve mainnet')
      },
    })
    expect(await watchSwap(REF, deps)).toEqual({ kind: 'expired' })
    expect(log.slice(0, 3)).toEqual(['network', `pause:${SWAP_WATCH_PAUSE_MS}`, 'network'])
    expect(deps.blockTxIds).toHaveBeenCalledTimes(Number(SWAP_VALIDITY_ROUNDS) + 1)
  })

  // A node on another network has clean blocks at the same round numbers.
  it('does not say expired when the network check after the last block fails', async () => {
    let checks = 0
    const { deps, read } = chain({
      checkNetwork: async () => {
        if (++checks > 1) throw new Error('this algod does not serve mainnet')
      },
    })
    expect(await watchSwap(REF, deps)).toEqual({ kind: 'unknown' })
    expect(read).toEqual(rounds(FIRST, LAST))
    expect(deps.checkNetwork.mock.calls.length).toBeGreaterThan(1)
  })

  it('needs the network check after the last block, not only before the first', async () => {
    let checks = 0
    const { deps } = chain({
      checkNetwork: async () => {
        if (++checks === 2) throw new Error('flaked')
      },
    })
    // The check after the last block fails; the next pass checks twice, around
    // no block, since every block has been read already.
    expect(await watchSwap(REF, deps)).toEqual({ kind: 'expired' })
    expect(deps.checkNetwork).toHaveBeenCalledTimes(4)
    expect(deps.pause).toHaveBeenCalledTimes(1)
    expect(deps.blockTxIds).toHaveBeenCalledTimes(Number(SWAP_VALIDITY_ROUNDS) + 1)
  })
})

describe('watchSwap, how long it waits', () => {
  const never = async (): Promise<string[]> => {
    throw new Error('503')
  }

  it('gives up as unknown once the clock reaches the cap, and not a millisecond before', async () => {
    expect(SWAP_WATCH_MAX_MS).toBe(120_000)
    // 39 pauses of 3 s reach 117,000; the clock is then set by hand.
    const { deps, setClock } = chain({ blockTxIds: never })
    let fails = 0
    deps.blockTxIds.mockImplementation(async () => {
      fails += 1
      if (fails === 2) setClock(119_999)
      if (fails === 3) setClock(120_000)
      throw new Error('503')
    })
    expect(await watchSwap(REF, deps)).toEqual({ kind: 'unknown' })
    // At 119,999 it paused and tried again; at 120,000 it stopped.
    expect(fails).toBe(3)
    expect(deps.pause).toHaveBeenCalledTimes(2)
  })

  it('stops reading once the cap is reached, with reads failing forever', async () => {
    const { deps } = chain({ blockTxIds: never })
    expect(await watchSwap(REF, deps)).toEqual({ kind: 'unknown' })
    expect(deps.pause).toHaveBeenCalledTimes(SWAP_WATCH_MAX_MS / SWAP_WATCH_PAUSE_MS)
  })

  it('keeps a verdict found on a pass that ends past the cap', async () => {
    const { deps, setClock } = chain()
    let calls = 0
    deps.blockTxIds.mockImplementation(async (round: bigint) => {
      calls += 1
      if (calls === 1) throw new Error('503')
      // The pass that follows runs long, past the cap, and finds the swap.
      setClock(SWAP_WATCH_MAX_MS + 60_000)
      return round === FIRST + 1n ? ['SWAPLEG'] : ['STRANGER']
    })
    expect(await watchSwap(REF, deps)).toEqual({ kind: 'confirmed', round: FIRST + 1n })
  })

  it('keeps an expiry found on a pass that ends past the cap', async () => {
    const { deps, setClock } = chain()
    let calls = 0
    deps.blockTxIds.mockImplementation(async () => {
      calls += 1
      if (calls === 1) throw new Error('503')
      setClock(SWAP_WATCH_MAX_MS + 60_000)
      return ['STRANGER']
    })
    expect(await watchSwap(REF, deps)).toEqual({ kind: 'expired' })
  })
})

describe('watchSwap, what it will not watch', () => {
  it('says unknown, reading nothing, for a swap with no ids', async () => {
    const { deps } = chain()
    expect(await watchSwap({ ...REF, txIds: [] }, deps)).toEqual({ kind: 'unknown' })
    expect(deps.checkNetwork).not.toHaveBeenCalled()
    expect(deps.blockTxIds).not.toHaveBeenCalled()
  })

  // Approve caps its swap at ten rounds past firstValid; a wider window is not
  // one it signed, and waiting it out would hold the lock for minutes.
  it('says unknown, reading nothing, for a window one round wider than the cap', async () => {
    const { deps } = chain()
    const wide = { ...REF, lastValid: FIRST + SWAP_VALIDITY_ROUNDS + 1n }
    expect(await watchSwap(wide, deps)).toEqual({ kind: 'unknown' })
    expect(deps.checkNetwork).not.toHaveBeenCalled()
    expect(deps.blockTxIds).not.toHaveBeenCalled()
  })

  it('watches a window exactly as wide as the cap', async () => {
    expect(SWAP_VALIDITY_ROUNDS).toBe(10n)
    const { deps, read } = chain()
    expect(await watchSwap({ ...REF, lastValid: FIRST + 10n }, deps)).toEqual({
      kind: 'expired',
    })
    expect(read).toHaveLength(11)
  })

  it('says expired for an empty window after checking the network, reading no block', async () => {
    const { deps } = chain()
    expect(await watchSwap({ ...REF, lastValid: FIRST - 1n }, deps)).toEqual({ kind: 'expired' })
    expect(deps.checkNetwork).toHaveBeenCalled()
    expect(deps.blockTxIds).not.toHaveBeenCalled()
  })

  it('does not say expired for an empty window on a node of another network', async () => {
    const { deps } = chain({
      checkNetwork: async () => {
        throw new Error('this algod does not serve mainnet')
      },
    })
    expect(await watchSwap({ ...REF, lastValid: FIRST - 1n }, deps)).toEqual({ kind: 'unknown' })
  })
})
