import { TOMBSTONE_READ_MAX } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { describe, expect, it, vi } from 'vitest'

import {
  GENERATION_WALK_BATCH,
  GenerationWalkError,
  MAX_GENERATION_WALK,
  resolveLiveGeneration,
  type GenerationKeys,
} from './generation'

// Distinct, recognisable keys: card g is 32 bytes of (g + 1), tombstone g is
// 32 bytes of (g + 101).
const keysFor = (generation: number): GenerationKeys => ({
  card: new Uint8Array(32).fill(generation + 1),
  tombstone: new Uint8Array(32).fill(generation + 101),
})
const tombstoneAddress = (g: number) => algosdk.encodeAddress(keysFor(g).tombstone)
const cardAddress = (g: number) => algosdk.encodeAddress(keysFor(g).card)
const tombstones = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => tombstoneAddress(from + i))

function chain(revoked: number[]) {
  const written = new Set(revoked.map(tombstoneAddress))
  return vi.fn(async (addresses: string[]) => addresses.map((a) => written.has(a)))
}

const keys = async (g: number) => keysFor(g)
const range = (n: number) => Array.from({ length: n }, (_, i) => i)

describe('resolveLiveGeneration', () => {
  it('is generation 0 for an app never revoked, from one read of the first batch', async () => {
    const tombstonesSet = chain([])
    expect(await resolveLiveGeneration({ keys, tombstonesSet })).toEqual({
      generation: 0,
      cardAddress: cardAddress(0),
    })
    expect(tombstonesSet.mock.calls).toEqual([[tombstones(0, 15)]])
  })

  it('is the first generation after the revoked ones', async () => {
    const tombstonesSet = chain([0, 1, 2])
    expect(await resolveLiveGeneration({ keys, tombstonesSet })).toEqual({
      generation: 3,
      cardAddress: cardAddress(3),
    })
    expect(tombstonesSet).toHaveBeenCalledTimes(1)
  })

  // The tombstone is the record, not the card: a card that holds funds, or
  // one the app rekeyed, says nothing about whether its key was revoked.
  it('asks about tombstones only, never the card account', async () => {
    const tombstonesSet = chain([0])
    await resolveLiveGeneration({ keys, tombstonesSet })
    const asked = tombstonesSet.mock.calls.flatMap(([addresses]) => addresses)
    for (let g = 0; g < 15; g++) expect(asked).not.toContain(cardAddress(g))
  })

  // A hole cannot come from revoke, which always marks the live generation;
  // the walk still stops at the first unmarked one rather than skipping past.
  it('takes the lowest generation not set, though a later one in the batch is not set either', async () => {
    const out = await resolveLiveGeneration({ keys, tombstonesSet: chain([0, 2]) })
    expect(out).toEqual({ generation: 1, cardAddress: cardAddress(1) })
  })

  it('moves to the next batch when every tombstone in one is set', async () => {
    const tombstonesSet = chain(range(15))
    expect(await resolveLiveGeneration({ keys, tombstonesSet })).toEqual({
      generation: 15,
      cardAddress: cardAddress(15),
    })
    expect(tombstonesSet.mock.calls).toEqual([[tombstones(0, 15)], [tombstones(15, 30)]])
  })

  it('reads in batches of the size it is given', async () => {
    const tombstonesSet = chain([0, 1, 2])
    const out = await resolveLiveGeneration({ keys, tombstonesSet, batch: 2 })
    expect(out.generation).toBe(3)
    expect(tombstonesSet.mock.calls).toEqual([[tombstones(0, 2)], [tombstones(2, 4)]])
  })

  // One simulate group is the batch: a batch the read cannot take would fail
  // every walk. Held to the SDK's own limit, which is the read's.
  it('reads as many generations at once as one tombstone read takes', () => {
    expect(GENERATION_WALK_BATCH).toBe(TOMBSTONE_READ_MAX)
  })

  it.each([[0], [-1], [1.5], [Number.NaN]])('refuses a batch of %s', async (batch) => {
    const tombstonesSet = chain([])
    await expect(resolveLiveGeneration({ keys, tombstonesSet, batch })).rejects.toThrow()
    expect(tombstonesSet).not.toHaveBeenCalled()
  })

  // Treating an unread tombstone as absent would hand out a revoked key
  // whenever algod is down.
  it('throws when the chain cannot be read', async () => {
    const tombstonesSet = vi
      .fn<(addresses: string[]) => Promise<boolean[]>>()
      .mockResolvedValueOnce(range(15).map(() => true))
      .mockRejectedValueOnce(new Error('algod unreachable'))
    await expect(resolveLiveGeneration({ keys, tombstonesSet })).rejects.toThrow(
      'algod unreachable',
    )
    expect(tombstonesSet).toHaveBeenCalledTimes(2)
  })

  // A short answer read entry by entry would leave the missing ones
  // undefined: never "not set", whatever the answers before them say.
  it.each([
    ['short by one, every answer given set', range(14).map(() => true)],
    ['short by one, though it holds a false', [true, false, ...range(12).map(() => true)]],
    ['empty', []],
    ['one too long', range(16).map(() => true)],
  ])('throws for an answer %s', async (_name, answer) => {
    const tombstonesSet = vi.fn(async () => answer)
    const err = await resolveLiveGeneration({ keys, tombstonesSet }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(GenerationWalkError)
  })

  it('throws for an answer that is not a bool, before any later one is taken', async () => {
    const answer = [true, undefined, false] as unknown as boolean[]
    const tombstonesSet = vi.fn(async () => answer)
    await expect(
      resolveLiveGeneration({ keys, tombstonesSet, batch: 3, maxWalk: 3 }),
    ).rejects.toThrow(/not a bool/)
  })

  it('throws when the worker cannot derive the keys', async () => {
    const failing = vi.fn(async () => {
      throw new Error('no-session-key')
    })
    const tombstonesSet = chain([])
    await expect(resolveLiveGeneration({ keys: failing, tombstonesSet })).rejects.toThrow(
      'no-session-key',
    )
    expect(tombstonesSet).not.toHaveBeenCalled()
  })

  it('walks nothing when the bound is 0', async () => {
    const keysSpy = vi.fn(keys)
    await expect(
      resolveLiveGeneration({ keys: keysSpy, tombstonesSet: chain([]), maxWalk: 0 }),
    ).rejects.toThrow(GenerationWalkError)
    expect(keysSpy).not.toHaveBeenCalled()
  })

  it('returns the last generation inside the bound', async () => {
    const out = await resolveLiveGeneration({ keys, tombstonesSet: chain([0, 1, 2]), maxWalk: 4 })
    expect(out.generation).toBe(3)
  })

  it('throws once every generation inside the bound is revoked, asking about none past it', async () => {
    const keysSpy = vi.fn(keys)
    const tombstonesSet = chain([0, 1, 2, 3, 4])
    await expect(
      resolveLiveGeneration({ keys: keysSpy, tombstonesSet, maxWalk: 4 }),
    ).rejects.toThrow(GenerationWalkError)
    expect(tombstonesSet.mock.calls).toEqual([[tombstones(0, 4)]])
    expect(keysSpy).toHaveBeenCalledTimes(4)
  })

  it('walks 64 generations by default, in five reads, the last cut to the cap', async () => {
    expect(MAX_GENERATION_WALK).toBe(64)
    const all = range(MAX_GENERATION_WALK)
    const tombstonesSet = chain(all)
    await expect(resolveLiveGeneration({ keys, tombstonesSet })).rejects.toThrow(
      GenerationWalkError,
    )
    expect(tombstonesSet.mock.calls.map(([addresses]) => addresses.length)).toEqual([
      15, 15, 15, 15, 4,
    ])
    expect(tombstonesSet.mock.calls.flatMap(([addresses]) => addresses)).toEqual(tombstones(0, 64))
    expect(
      (await resolveLiveGeneration({ keys, tombstonesSet: chain(all.slice(0, -1)) })).generation,
    ).toBe(63)
  })
})
