import type { QueryClient } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { setActiveQueryClient } from '../operators/active-query-client.ts'
import { requestBalanceRefresh } from './balance-refresh.ts'
import {
  sessionCleared,
  settlementWindowOpened,
  ticketSettleConfirmed,
} from './conversation/slice.ts'
import { startAppListening, store } from './store.ts'

function mockQueryClient(): ReturnType<typeof vi.fn> {
  const invalidateQueries = vi.fn()
  setActiveQueryClient({ invalidateQueries } as unknown as QueryClient)
  return invalidateQueries
}

const open = (ticketId: string) => settlementWindowOpened({ ticketId })

const confirm = (ticketId: string) =>
  ticketSettleConfirmed({ conversationId: 'c1', messageId: 'm1', ticketId, txid: 'S' })

describe('requestBalanceRefresh', () => {
  afterEach(() => {
    // Reset the shared singleton store + query-client slot between tests.
    store.dispatch(sessionCleared())
    setActiveQueryClient(null)
  })

  it('no-ops while any settlement window is open', () => {
    const invalidate = mockQueryClient()
    store.dispatch(open('t1'))

    requestBalanceRefresh()

    expect(invalidate).not.toHaveBeenCalled()
  })

  it('fires once the last window closes (the count it reads is 0)', () => {
    const invalidate = mockQueryClient()
    store.dispatch(open('t1'))
    store.dispatch(open('t2'))

    // One of two windows confirmed — still suppressed.
    store.dispatch(confirm('t1'))
    requestBalanceRefresh()
    expect(invalidate).not.toHaveBeenCalled()

    // Last window confirmed — refresh fires.
    store.dispatch(confirm('t2'))
    requestBalanceRefresh()
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['balance'] })
  })

  it('does not throw when no QueryClient is mounted', () => {
    setActiveQueryClient(null)
    expect(() => requestBalanceRefresh()).not.toThrow()
  })

  // Mirrors the persistence-listener wiring: the `ticketSettleConfirmed`
  // reducer closes the window BEFORE the listener effect calls
  // `requestBalanceRefresh`, so the window-closing confirm sees count 0 and
  // the guarded refresh fires exactly once.
  it('ordering: the post-reducer listener sees count 0 and fires exactly once', async () => {
    const invalidate = mockQueryClient()
    const unsub = startAppListening({
      actionCreator: ticketSettleConfirmed,
      effect: () => requestBalanceRefresh(),
    })
    try {
      store.dispatch(open('t1'))
      store.dispatch(open('t2'))
      store.dispatch(confirm('t1')) // listener fires, t2 still open → no-op
      store.dispatch(confirm('t2')) // listener fires, count 0 → invalidate

      // Listener-middleware effects run on a microtask.
      await Promise.resolve()
      await Promise.resolve()

      expect(invalidate).toHaveBeenCalledTimes(1)
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ['balance'] })
    } finally {
      unsub()
    }
  })
})
