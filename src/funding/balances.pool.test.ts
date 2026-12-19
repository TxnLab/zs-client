import { describe, expect, it, vi } from 'vitest'

vi.mock('../algorand/escrow', () => ({
  resolvePayerDeposit: vi.fn(async () => ({ algoBalance: 5n * 115_000n + 7n, openTickets: 2n })),
  resolveTicketMbr: vi.fn(async () => 115_000n),
}))

import { readMbrPool } from './balances'

describe('readMbrPool', () => {
  it('resolves the payer deposit against the ticket MBR', async () => {
    expect(await readMbrPool('P')).toEqual({
      depositedMicroalgos: 5n * 115_000n + 7n,
      openTickets: 2n,
      ticketMbrMicroalgos: 115_000n,
      reservedMicroalgos: 2n * 115_000n,
      availableMicroalgos: 3n * 115_000n + 7n,
    })
  })
})
