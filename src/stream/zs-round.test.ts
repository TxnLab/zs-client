import { describe, expect, it, vi } from 'vitest'
import type { Stream } from '@txnlab/zerosignal'

import { reportSettle } from './zs-round.ts'

const settled = (ticketId: string, txId: string) =>
  ({
    wait: async () => ({
      settlement: {
        ticketId,
        txId,
        kind: txId === '' ? '' : 'atomic',
        feesMicroAlgos: 0,
        networkFees: 0,
      },
    }),
  }) as unknown as Stream

describe('reportSettle', () => {
  it('reports a submit', async () => {
    const report = vi.fn()
    reportSettle(settled('t1', 'TX'), report)
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith({ ticketId: 't1', txId: 'TX' }))
  })

  // A turn that never paid, or whose submit never went out, has nothing that
  // could close a balance freeze.
  it('reports nothing for a turn with no submit', async () => {
    const report = vi.fn()
    const stream = settled('', '')
    const waited = vi.spyOn(stream, 'wait')
    reportSettle(stream, report)
    await waited.mock.results[0].value
    await new Promise((r) => setTimeout(r, 0))
    expect(report).not.toHaveBeenCalled()
  })
})
