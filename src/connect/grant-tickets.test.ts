import type { OwnedGrantTicket } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { testAddress } from '../test/grants'

const lastRound = vi.fn(async () => ({ lastRound: 777n }))
const sdkAlgod = { status: () => ({ do: lastRound }) }
const retryingAlgod = vi.fn((_o: unknown) => sdkAlgod)
const tickets = vi.fn(async (_grantId: string): Promise<OwnedGrantTicket[]> => [])
const endTicket = vi.fn(async (_t: OwnedGrantTicket, _signal?: AbortSignal) => 'TX')
const algorandGrantOwner = vi.fn(async (_o: Record<string, unknown>, _signal?: AbortSignal) => ({
  tickets,
  endTicket,
}))
vi.mock('@txnlab/zerosignal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@txnlab/zerosignal')>()),
  retryingAlgod: (o: unknown) => retryingAlgod(o),
  algorandGrantOwner: (o: Record<string, unknown>, ...rest: AbortSignal[]) =>
    algorandGrantOwner(o, ...rest),
}))
vi.mock('../algorand/algod', () => ({
  resolveAlgodConfig: () => ({ network: 'mainnet', endpoint: 'https://node.example', token: 't' }),
}))
vi.mock('../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => 3628061142n }))

import { ConnectChainReadError } from './chain'
import { END_TIMEOUT_MS, MAX_LAPSE_FEES, endTickets, readOverdueTickets } from './grant-tickets'
import { readRevokeFloor, resetRevokeFloorForTests } from './revoke-floor'

const OWNER = testAddress(1)
const ticket = (id: string, verdict: OwnedGrantTicket['verdict'] = 'refundInactive') =>
  ({ id, grantId: '7', verdict }) as OwnedGrantTicket
const end = (...list: OwnedGrantTicket[]) =>
  endTickets({
    network: 'mainnet',
    owner: OWNER,
    sign,
    minFee: 1_000n,
    tickets: list,
  })
const sign = vi.fn(async () => new Uint8Array(64))
const floor = () => readRevokeFloor('mainnet', OWNER)

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  resetRevokeFloorForTests()
})

describe('readOverdueTickets', () => {
  it('keeps the tickets someone other than the admin can end now', async () => {
    tickets.mockResolvedValueOnce([
      ticket('a', 'wait'),
      ticket('b', 'refundInactive'),
      ticket('c', 'settleLapsed'),
      ticket('d', 'arbitrate'),
      ticket('e', 'unknown'),
    ])
    const read = await readOverdueTickets({ owner: OWNER, grantId: '7' })
    expect(read.map((t) => t.id)).toEqual(['b', 'c'])
    expect(tickets).toHaveBeenCalledWith('7')
    expect(algorandGrantOwner).toHaveBeenCalledWith({
      algod: sdkAlgod,
      appId: 3628061142n,
      owner: OWNER,
    })
  })

  // The SDK's calls set deadlines that the app's usual client drops.
  it('reads through the SDK’s own client, on the node the user set', async () => {
    await readOverdueTickets({ owner: OWNER, grantId: '7' })
    expect(retryingAlgod).toHaveBeenCalledWith({ endpoint: 'https://node.example', token: 't' })
  })

  it('gives up on a node that does not answer', async () => {
    vi.useFakeTimers()
    try {
      tickets.mockReturnValueOnce(new Promise(() => {}))
      const read = readOverdueTickets({ owner: OWNER, grantId: '7' })
      const failed = expect(read).rejects.toBeInstanceOf(ConnectChainReadError)
      await vi.advanceTimersByTimeAsync(15_000)
      await failed
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('endTickets', () => {
  it('ends each, says how many, and makes the next read wait for them', async () => {
    expect(await end(ticket('a'), ticket('b'))).toBe(2)
    expect(endTicket.mock.calls.map(([t]) => t.id)).toEqual(['a', 'b'])
    expect(algorandGrantOwner.mock.calls[0][0]).toMatchObject({
      owner: OWNER,
      signer: { address: OWNER },
    })
    expect(floor()).toBe(777n)
  })

  it('asks the chain nothing for none', async () => {
    expect(await end()).toBe(0)
    expect(algorandGrantOwner).not.toHaveBeenCalled()
  })

  it('counts the ones that ended when another fails', async () => {
    endTicket.mockRejectedValueOnce(new Error('already ended'))
    expect(await end(ticket('a'), ticket('b'))).toBe(1)
    expect(floor()).toBe(777n)
  })

  it('throws the failure when none ended', async () => {
    const failure = new Error('offline')
    endTicket.mockRejectedValueOnce(failure)
    await expect(end(ticket('a'))).rejects.toBe(failure)
    expect(floor()).toBe(0n)
  })

  // The SDK reads the minimum fee from the node again for each ending, and a
  // user's own node can report anything.
  describe('the fee it signs', () => {
    const signerOf = async (...list: OwnedGrantTicket[]) => {
      await end(...list)
      const { signer } = algorandGrantOwner.mock.calls[0][0] as {
        signer: { signTransactions: algosdk.TransactionSigner }
      }
      return (fee: bigint) => async () =>
        signer.signTransactions(
          [
            algosdk.makePaymentTxnWithSuggestedParamsFromObject({
              sender: OWNER,
              receiver: OWNER,
              amount: 0,
              suggestedParams: {
                flatFee: true,
                fee,
                minFee: 1_000,
                firstValid: 1,
                lastValid: 10,
                genesisHash: new Uint8Array(32).fill(1),
              },
            }),
          ],
          [0],
        )
    }

    it('is the checked minimum for a refund, and no more', async () => {
      const ending = await signerOf(ticket('a'))
      await expect(ending(1_000n)()).resolves.toHaveLength(1)
      sign.mockClear()
      await expect(ending(1_001n)).rejects.toBeInstanceOf(ConnectChainReadError)
      expect(sign).not.toHaveBeenCalled()
    })

    it('covers a lapse’s payments and its budget, and is bounded still', async () => {
      const ending = await signerOf(ticket('a'), ticket('b', 'settleLapsed'))
      const most = 1_000n * MAX_LAPSE_FEES
      await expect(ending(most)()).resolves.toHaveLength(1)
      await expect(ending(most + 1n)).rejects.toBeInstanceOf(ConnectChainReadError)
      expect(MAX_LAPSE_FEES).toBe(12n)
    })
  })

  // The popup hands the app its token after this, and a switch-off waits on it.
  it('stops waiting for a node that no longer answers', async () => {
    vi.useFakeTimers()
    try {
      endTicket.mockImplementationOnce(
        (_t, signal) =>
          new Promise((_, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason as Error))
          }),
      )
      const failed = expect(end(ticket('a'))).rejects.toBeInstanceOf(ConnectChainReadError)
      await vi.advanceTimersByTimeAsync(END_TIMEOUT_MS)
      await failed
      // The signal reaches the SDK's first reads as well.
      expect(algorandGrantOwner.mock.calls[0][1]?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not wait on the round for good', async () => {
    vi.useFakeTimers()
    try {
      lastRound.mockReturnValueOnce(new Promise(() => {}))
      const ended = end(ticket('a'))
      await vi.advanceTimersByTimeAsync(15_000)
      expect(await ended).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('still counts them when the round cannot be read', async () => {
    lastRound.mockRejectedValueOnce(new Error('offline'))
    expect(await end(ticket('a'))).toBe(1)
    expect(floor()).toBe(0n)
  })
})
