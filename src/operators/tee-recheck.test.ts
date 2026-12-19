import type { Operator } from '@txnlab/zerosignal'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { reprobeMock } = vi.hoisted(() => ({ reprobeMock: vi.fn() }))

vi.mock('./discovery.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./discovery.ts')>()
  return {
    ...actual,
    discoveryRegistry: { ...actual.discoveryRegistry, reprobeEphemeral: reprobeMock },
  }
})

import { fakeOperator, fakeTeeStatus, seedDiscovery } from '../test/fake-discovery.ts'
import { teeVerdict } from '../test/tee-verdict.ts'
import { recheckConnectorVerdict } from './tee-recheck.ts'

const NODE = { operatorId: 42n, nodeId: 1n }

// A node published with no key and no verdict, as a carried row leaves it.
const unreached = () =>
  fakeOperator({
    id: 42,
    probed: undefined,
    reachableAsOf: Date.now() - 60_000,
    ephemeralRecipient: undefined,
    ephemeralExpiry: 0,
    tee: undefined,
  })

const sealedLocal = fakeTeeStatus({
  detail: teeVerdict({ posture: { plaintext_terminates: 'in_enclave' } }).detail,
})

beforeEach(() => {
  reprobeMock.mockReset()
})

describe('recheckConnectorVerdict', () => {
  it('judges the verdict the re-probe reached against the key it brought', async () => {
    const op = unreached()
    seedDiscovery([op])
    const fresh = fakeOperator({ id: 42, ephemeralRecipient: 'age1fresh', tee: sealedLocal })
    reprobeMock.mockResolvedValue(fresh)

    const r = await recheckConnectorVerdict(NODE, 1_000)

    expect(reprobeMock).toHaveBeenCalledWith(op, expect.any(AbortSignal))
    expect(r?.verdict).toBe('sealed-local')
    expect(r?.recipient).toBe('age1fresh')
    expect(r?.row.ephemeralRecipient).toBe('age1fresh')
  })

  it('reads a node probed against its key with no TEE as not attested', async () => {
    seedDiscovery([unreached()])
    reprobeMock.mockResolvedValue(fakeOperator({ id: 42, ephemeralRecipient: 'age1fresh' }))
    expect((await recheckConnectorVerdict(NODE, 1_000))?.verdict).toBe('not-attested')
  })

  // Node ids are per operator.
  it('re-probes only the node asked about', async () => {
    seedDiscovery([fakeOperator({ id: 7 }), fakeOperator({ id: 42, nodeId: 2 })])
    expect(await recheckConnectorVerdict(NODE, 1_000)).toBeUndefined()
    expect(reprobeMock).not.toHaveBeenCalled()
  })

  it.each([
    ['the probe fails', () => reprobeMock.mockRejectedValue(new Error('down'))],
    ['the registry finds no usable key', () => reprobeMock.mockResolvedValue(null)],
    [
      'the probe brings no key',
      () =>
        reprobeMock.mockResolvedValue({
          ...unreached(),
          reachableAsOf: Date.now(),
          tee: sealedLocal,
        } as Operator),
    ],
  ])('has nothing to judge when %s', async (_label, arrange) => {
    seedDiscovery([unreached()])
    arrange()
    expect(await recheckConnectorVerdict(NODE, 1_000)).toBeUndefined()
  })

  // The registry hands a probe that didn't reach the node back as the node it
  // was given, key and verdict and all: nothing it learned.
  it('has nothing to judge when the probe hands the node back unanswered', async () => {
    const op = fakeOperator({
      id: 42,
      probed: undefined,
      reachableAsOf: Date.now() - 60_000,
      tee: sealedLocal,
    })
    seedDiscovery([op])
    reprobeMock.mockImplementation(async (o: Operator) => ({ ...o, lastRefreshAt: Date.now() }))
    expect(await recheckConnectorVerdict(NODE, 1_000)).toBeUndefined()
  })

  it('leaves no listener on the turn’s signal and no timer behind', async () => {
    seedDiscovery([unreached()])
    reprobeMock.mockResolvedValue(fakeOperator({ id: 42, ephemeralRecipient: 'age1fresh' }))
    const turn = new AbortController()
    const add = vi.spyOn(turn.signal, 'addEventListener')
    const remove = vi.spyOn(turn.signal, 'removeEventListener')
    vi.useFakeTimers()
    try {
      await recheckConnectorVerdict(NODE, 1_000, turn.signal)
      expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0]![1])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels the probe at the timeout', async () => {
    seedDiscovery([unreached()])
    let seen: AbortSignal | undefined
    reprobeMock.mockImplementation(
      (_op: Operator, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          seen = signal
          signal.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    )
    vi.useFakeTimers()
    try {
      const r = recheckConnectorVerdict(NODE, 1_000)
      await vi.advanceTimersByTimeAsync(999)
      expect(seen?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(seen?.aborted).toBe(true)
      expect(await r).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels the probe with the turn, and starts none for a turn already cancelled', async () => {
    seedDiscovery([unreached()])
    let seen: AbortSignal | undefined
    reprobeMock.mockImplementation(
      (_op: Operator, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          seen = signal
          signal.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    )
    const turn = new AbortController()
    const r = recheckConnectorVerdict(NODE, 60_000, turn.signal)
    turn.abort()
    expect(await r).toBeUndefined()
    expect(seen?.aborted).toBe(true)

    reprobeMock.mockClear()
    expect(await recheckConnectorVerdict(NODE, 60_000, turn.signal)).toBeUndefined()
    expect(reprobeMock).not.toHaveBeenCalled()
  })
})
