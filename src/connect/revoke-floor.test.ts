import algosdk from 'algosdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SWAP_SETTLE_PAUSE_MS, SWAP_SETTLE_READS } from './fund'
import {
  FLOOR_LIFETIME_MS,
  READ_AT_OR_AFTER_PAUSE_MS,
  READ_AT_OR_AFTER_RETRIES,
  ReadBehindError,
  raiseRevokeFloor,
  readAtOrAfter,
  readRevokeFloor,
  resetRevokeFloorForTests,
  type FloorStorage,
} from './revoke-floor'

const MAIN = algosdk.encodeAddress(new Uint8Array(32).fill(1))
const OTHER = algosdk.encodeAddress(new Uint8Array(32).fill(2))

function memory(): FloorStorage & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value)
    },
  }
}

const refusing: FloorStorage = {
  getItem: () => {
    throw new DOMException('denied', 'SecurityError')
  },
  setItem: () => {
    throw new DOMException('full', 'QuotaExceededError')
  },
}

beforeEach(() => {
  resetRevokeFloorForTests()
  localStorage.clear()
})

describe('the revoke floor', () => {
  it('is 0 when nothing raised it', () => {
    expect(readRevokeFloor('mainnet', MAIN, memory())).toBe(0n)
  })

  it('is kept per network and per account', () => {
    const s = memory()
    raiseRevokeFloor('mainnet', MAIN, 100n, s)
    resetRevokeFloorForTests()
    expect(readRevokeFloor('mainnet', MAIN, s)).toBe(100n)
    expect(readRevokeFloor('testnet', MAIN, s)).toBe(0n)
    expect(readRevokeFloor('mainnet', OTHER, s)).toBe(0n)
  })

  it('never goes down', () => {
    const s = memory()
    raiseRevokeFloor('mainnet', MAIN, 100n, s)
    raiseRevokeFloor('mainnet', MAIN, 99n, s)
    resetRevokeFloorForTests()
    expect(readRevokeFloor('mainnet', MAIN, s)).toBe(100n)
  })

  // Another tab may have raised it further since this one last looked.
  it('does not write over a higher floor another tab stored', () => {
    const s = memory()
    raiseRevokeFloor('mainnet', MAIN, 100n, s)
    const [key] = [...s.data.keys()]
    const stamped = `250@${Date.now()}`
    s.data.set(key, stamped)
    raiseRevokeFloor('mainnet', MAIN, 200n, s)
    expect(s.data.get(key)).toBe(stamped)
    expect(readRevokeFloor('mainnet', MAIN, s)).toBe(250n)
  })

  it('is shared through localStorage by default, so another window reads it', () => {
    raiseRevokeFloor('mainnet', MAIN, 321n)
    resetRevokeFloorForTests()
    expect(readRevokeFloor('mainnet', MAIN)).toBe(321n)
    expect(
      Object.keys(localStorage).some((k) => k.startsWith('zs-connect-revoke-floor:mainnet:')),
    ).toBe(true)
  })

  it('still holds the floor within the tab when storage refuses', () => {
    raiseRevokeFloor('mainnet', MAIN, 77n, refusing)
    expect(readRevokeFloor('mainnet', MAIN, refusing)).toBe(77n)
    expect(readRevokeFloor('mainnet', MAIN, null)).toBe(77n)
  })

  it('reads the higher of the tab’s copy and the stored value', () => {
    const s = memory()
    raiseRevokeFloor('mainnet', MAIN, 500n, refusing)
    raiseRevokeFloor('mainnet', MAIN, 300n, s)
    expect(readRevokeFloor('mainnet', MAIN, s)).toBe(500n)
  })

  const NOW = 1_800_000_000_000

  it.each([
    '',
    '-5',
    '12.5',
    '0x10',
    ' 10',
    '10 ',
    '1e9',
    'NaN',
    '007',
    '18446744073709551616',
    '123456789012345678901',
  ])('reads a stored round %j as no floor', (raw) => {
    const s = memory()
    raiseRevokeFloor('mainnet', MAIN, 1n, s, NOW)
    resetRevokeFloorForTests()
    const [key] = [...s.data.keys()]
    s.data.set(key, `${raw}@${NOW}`)
    expect(readRevokeFloor('mainnet', MAIN, s, NOW)).toBe(0n)
    s.data.set(key, raw)
    expect(readRevokeFloor('mainnet', MAIN, s, NOW)).toBe(0n)
  })

  // An earlier build's bare round: no stamp, so no telling how old it is.
  it.each(['7', '48000000', '18446744073709551615'])('reads a bare round %j as no floor', (raw) => {
    const s = memory()
    raiseRevokeFloor('mainnet', MAIN, 1n, s, NOW)
    resetRevokeFloorForTests()
    const [key] = [...s.data.keys()]
    s.data.set(key, raw)
    expect(readRevokeFloor('mainnet', MAIN, s, NOW)).toBe(0n)
  })

  it.each([
    `7@${NOW}@1`,
    '7@',
    '@1',
    `7@-${NOW}`,
    `7@0${NOW}`,
    `7@${NOW}.5`,
    '7@99999999999999999',
  ])('reads a stored %j as no floor', (raw) => {
    const s = memory()
    raiseRevokeFloor('mainnet', MAIN, 1n, s, NOW)
    resetRevokeFloorForTests()
    const [key] = [...s.data.keys()]
    s.data.set(key, raw)
    expect(readRevokeFloor('mainnet', MAIN, s, NOW)).toBe(0n)
  })

  it.each(['0', '7', '48000000', '18446744073709551615'])('reads a stored round %j', (raw) => {
    const s = memory()
    raiseRevokeFloor('mainnet', MAIN, 1n, s, NOW)
    resetRevokeFloorForTests()
    const [key] = [...s.data.keys()]
    s.data.set(key, `${raw}@${NOW}`)
    expect(readRevokeFloor('mainnet', MAIN, s, NOW)).toBe(BigInt(raw))
  })
})

describe('the revoke floor’s lifetime', () => {
  const T0 = 1_800_000_000_000

  it('holds for its lifetime, then reads as no floor', () => {
    const s = memory()
    raiseRevokeFloor('mainnet', MAIN, 100n, s, T0)
    expect(readRevokeFloor('mainnet', MAIN, s, T0 + FLOOR_LIFETIME_MS)).toBe(100n)
    expect(readRevokeFloor('mainnet', MAIN, s, T0 + FLOOR_LIFETIME_MS + 1)).toBe(0n)
    expect(FLOOR_LIFETIME_MS).toBe(5 * 60_000)
  })

  // The wedge it exists to undo: a round no node will reach.
  it('lets a floor no node reaches run out', () => {
    const s = memory()
    raiseRevokeFloor('mainnet', MAIN, 0xffff_ffff_ffff_ffffn, s, T0)
    resetRevokeFloorForTests()
    expect(readRevokeFloor('mainnet', MAIN, s, T0 + FLOOR_LIFETIME_MS + 1)).toBe(0n)
  })

  it('ignores a stamp well ahead of the clock, and takes one just ahead', () => {
    const s = memory()
    raiseRevokeFloor('mainnet', MAIN, 1n, s, T0)
    resetRevokeFloorForTests()
    const [key] = [...s.data.keys()]
    s.data.set(key, `100@${T0 + 60_000}`)
    expect(readRevokeFloor('mainnet', MAIN, s, T0)).toBe(100n)
    s.data.set(key, `100@${T0 + 60_001}`)
    expect(readRevokeFloor('mainnet', MAIN, s, T0)).toBe(0n)
    s.data.set(key, `100@${T0 + 365 * 86_400_000}`)
    expect(readRevokeFloor('mainnet', MAIN, s, T0)).toBe(0n)
  })

  it('restamps only on a raise: meeting the floor again does not keep it alive', () => {
    const s = memory()
    raiseRevokeFloor('mainnet', MAIN, 100n, s, T0)
    raiseRevokeFloor('mainnet', MAIN, 100n, s, T0 + 60_000)
    raiseRevokeFloor('mainnet', MAIN, 90n, s, T0 + 120_000)
    expect(readRevokeFloor('mainnet', MAIN, s, T0 + 120_000)).toBe(100n)
    expect(readRevokeFloor('mainnet', MAIN, s, T0 + FLOOR_LIFETIME_MS + 1)).toBe(0n)
    resetRevokeFloorForTests()
    expect(readRevokeFloor('mainnet', MAIN, s, T0 + FLOOR_LIFETIME_MS + 1)).toBe(0n)
  })

  it('restamps on a raise, and never lowers a floor that holds', () => {
    const s = memory()
    raiseRevokeFloor('mainnet', MAIN, 100n, s, T0)
    raiseRevokeFloor('mainnet', MAIN, 101n, s, T0 + 240_000)
    resetRevokeFloorForTests()
    expect(readRevokeFloor('mainnet', MAIN, s, T0 + FLOOR_LIFETIME_MS + 1)).toBe(101n)
  })

  it('takes a lower round once the higher one has run out', () => {
    const s = memory()
    raiseRevokeFloor('mainnet', MAIN, 500n, s, T0)
    raiseRevokeFloor('mainnet', MAIN, 200n, s, T0 + FLOOR_LIFETIME_MS + 1)
    resetRevokeFloorForTests()
    expect(readRevokeFloor('mainnet', MAIN, s, T0 + FLOOR_LIFETIME_MS + 1)).toBe(200n)
  })

  it('runs the tab’s own copy out by the same rule when storage refuses', () => {
    raiseRevokeFloor('mainnet', MAIN, 77n, refusing, T0)
    raiseRevokeFloor('mainnet', MAIN, 77n, refusing, T0 + 120_000)
    expect(readRevokeFloor('mainnet', MAIN, null, T0 + FLOOR_LIFETIME_MS)).toBe(77n)
    expect(readRevokeFloor('mainnet', MAIN, null, T0 + FLOOR_LIFETIME_MS + 1)).toBe(0n)
    expect(readRevokeFloor('mainnet', MAIN, refusing, T0 + FLOOR_LIFETIME_MS + 1)).toBe(0n)
  })
})

describe('readAtOrAfter', () => {
  let pauses: number[]
  const pause = async (ms: number) => {
    pauses.push(ms)
  }
  beforeEach(() => {
    pauses = []
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // A node behind is waited on as long, and as often, as after a setup swap:
  // both wait only on a node catching up to a round already final.
  it('waits as long and as often as the read after a setup swap', () => {
    expect(READ_AT_OR_AFTER_PAUSE_MS).toBe(SWAP_SETTLE_PAUSE_MS)
    expect(READ_AT_OR_AFTER_RETRIES).toBe(SWAP_SETTLE_READS)
  })

  it('returns the first read whose rounds all reach the floor', async () => {
    const read = vi
      .fn<() => Promise<bigint[]>>()
      .mockResolvedValueOnce([10n, 9n])
      .mockResolvedValueOnce([10n, 10n])
    expect(await readAtOrAfter(read, (r) => r, 10n, pause)).toEqual([10n, 10n])
    expect(read).toHaveBeenCalledTimes(2)
    expect(pauses).toEqual([READ_AT_OR_AFTER_PAUSE_MS])
  })

  it('reads once when the first answer is at the floor', async () => {
    const read = vi.fn(async () => [5n])
    await readAtOrAfter(read, (r) => r, 5n, pause)
    expect(read).toHaveBeenCalledTimes(1)
    expect(pauses).toEqual([])
  })

  it('gives up after its retries, as behind', async () => {
    const read = vi.fn(async () => [9n])
    const err = await readAtOrAfter(read, (r) => r, 10n, pause).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ReadBehindError)
    expect((err as ReadBehindError).minRound).toBe(10n)
    expect((err as ReadBehindError).cause).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(READ_AT_OR_AFTER_RETRIES + 1)
    expect(pauses).toHaveLength(READ_AT_OR_AFTER_RETRIES)
  })

  it('retries a read that throws, and keeps the last error as the cause', async () => {
    const last = new Error('second')
    const read = vi
      .fn<() => Promise<bigint[]>>()
      .mockRejectedValueOnce(new Error('first'))
      .mockRejectedValue(last)
    const err = await readAtOrAfter(read, (r) => r, 1n, pause).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ReadBehindError)
    expect((err as Error).cause).toBe(last)
  })

  it('recovers when a read that threw is followed by one that reaches the floor', async () => {
    const read = vi
      .fn<() => Promise<bigint[]>>()
      .mockRejectedValueOnce(new Error('503'))
      .mockResolvedValueOnce([12n])
    expect(await readAtOrAfter(read, (r) => r, 12n, pause)).toEqual([12n])
  })

  it('passes an error the caller marks final straight through, unretried', async () => {
    class Final extends Error {}
    const read = vi.fn(async (): Promise<bigint[]> => {
      throw new Final('account changed')
    })
    await expect(
      readAtOrAfter(read, (r) => r, 1n, pause, { isFinal: (e) => e instanceof Final }),
    ).rejects.toBeInstanceOf(Final)
    expect(read).toHaveBeenCalledTimes(1)
  })
})
