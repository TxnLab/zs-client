import { grantCalls, grantCallsFee, type OwnedGrantTicket } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { NO_LIMIT, ownedGrant, testAddress } from '../test/grants'
import type { AccountSnapshot } from './chain'
import type { GrantsRead } from './grant-read'

const MAIN = testAddress(1)
const order: string[] = []
const account: AccountSnapshot = {
  address: MAIN,
  balance: 3_000_000n,
  minBalance: 471_000n,
  authAddress: null,
  usdc: 10_000_000n,
  escrowOptedIn: true,
  round: 9n,
}
const readCheckedParams = vi.fn(async (_network: string) => {
  order.push('params')
  return { minFee: 1_000 }
})
const readAccount = vi.fn(async (_address: string, _ids: unknown) => {
  order.push('account')
  return account
})
const readOwnedGrants = vi.fn(async (_args: unknown): Promise<GrantsRead> => {
  order.push('grants')
  return { grants: [ownedGrant()], round: 9n }
})
const sendGrantCalls = vi.fn(async (_calls: unknown, _args: unknown) => ({ confirmedRound: 12n }))
const readOverdueTickets = vi.fn(async (_args: unknown): Promise<OwnedGrantTicket[]> => [])
const endTickets = vi.fn(async (_args: unknown) => 2)

vi.mock('./chain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./chain')>()),
  readCheckedParams: (network: string) => readCheckedParams(network),
  readAccount: (address: string, ids: unknown) => readAccount(address, ids),
}))
vi.mock('./grant-read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./grant-read')>()),
  readOwnedGrants: (args: unknown) => readOwnedGrants(args),
}))
vi.mock('./grant-send', () => ({
  sendGrantCalls: (calls: unknown, args: unknown) => sendGrantCalls(calls, args),
}))
vi.mock('./grant-tickets', () => ({
  readOverdueTickets: (args: unknown) => readOverdueTickets(args),
  endTickets: (args: unknown) => endTickets(args),
}))
vi.mock('../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => 3628061142n }))
vi.mock('../algorand/escrow', () => ({
  resolveUsdcAssetId: async () => 31566704n,
  resolveTicketMbr: async () => 115_300n,
}))

import { ConnectChainReadError } from './chain'
import {
  changeGrant,
  changeOperators,
  grantOffDeps,
  readOwner,
  releaseTickets,
} from './grant-owner'
import { RevokeReadRefusedError } from './revoke'
import { ReadBehindError, raiseRevokeFloor, resetRevokeFloorForTests } from './revoke-floor'

const key = (address: string) => algosdk.decodeAddress(address).publicKey
const client = {
  status: vi.fn(async (): Promise<{ publicKey: Uint8Array | null }> => ({ publicKey: key(MAIN) })),
}
const sign = vi.fn(async () => new Uint8Array(64))
const args = { network: 'mainnet', mainAddress: MAIN, grantId: '7', client, sign } as const
const owner = { network: 'mainnet', mainAddress: MAIN } as const
const holds = (...grants: ReturnType<typeof ownedGrant>[]) =>
  readOwnedGrants.mockResolvedValue({ grants, round: 9n })

beforeEach(() => {
  order.length = 0
  localStorage.clear()
  resetRevokeFloorForTests()
  vi.clearAllMocks()
  client.status.mockReset().mockResolvedValue({ publicKey: key(MAIN) })
  readAccount.mockReset().mockImplementation(async () => {
    order.push('account')
    return account
  })
  readOwnedGrants.mockReset().mockImplementation(async () => {
    order.push('grants')
    return { grants: [ownedGrant()], round: 9n }
  })
  readOverdueTickets.mockReset().mockResolvedValue([])
})
afterEach(() => {
  vi.useRealTimers()
})

describe('readOwner', () => {
  // On another network the account owns no grant, and none reads as every one
  // of them switched off.
  it('checks the algod’s network before it reads a grant', async () => {
    const read = await readOwner(owner)
    expect(read).toEqual({
      main: account,
      grants: [ownedGrant()],
      ticketMbr: 115_300n,
      minFee: 1_000n,
    })
    expect(order[0]).toBe('params')
    expect(readCheckedParams).toHaveBeenCalledWith('mainnet')
    expect(readOwnedGrants).toHaveBeenCalledWith({ owner: MAIN })
    expect(readAccount).toHaveBeenCalledWith(MAIN, {
      usdcAssetId: 31566704n,
      escrowAppId: 3628061142n,
    })
  })

  it.each([
    ['serves another network', () => Promise.reject(new Error('does not serve mainnet'))],
    ['reports an absurd minimum fee', async () => ({ minFee: 10_001 })],
  ])('reads nothing when it %s', async (_name, params) => {
    readCheckedParams.mockImplementationOnce(params)
    await expect(readOwner(owner)).rejects.toThrow()
    expect(readOwnedGrants).not.toHaveBeenCalled()
  })

  it.each([
    ['the account', { ...account, round: 11n }, 12n],
    ['the grants', { ...account, round: 12n }, 11n],
  ])('reads again while %s is behind the floor', async (_name, first, round) => {
    vi.useFakeTimers()
    raiseRevokeFloor('mainnet', MAIN, 12n)
    readAccount.mockResolvedValueOnce(first).mockResolvedValue({ ...account, round: 12n })
    readOwnedGrants
      .mockResolvedValueOnce({ grants: [], round })
      .mockResolvedValue({ grants: [ownedGrant()], round: 12n })
    const pending = readOwner(owner)
    await vi.advanceTimersByTimeAsync(3_000)
    expect((await pending).grants).toHaveLength(1)
    expect(readOwnedGrants).toHaveBeenCalledTimes(2)
  })

  it('takes the later of the floor and the round it was asked for', async () => {
    vi.useFakeTimers()
    raiseRevokeFloor('mainnet', MAIN, 8n)
    const pending = readOwner({ ...owner, minRound: 12n }).catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(12_000)
    expect(await pending).toBeInstanceOf(ReadBehindError)
    raiseRevokeFloor('mainnet', MAIN, 12n)
    const floored = readOwner({ ...owner, minRound: 8n }).catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(12_000)
    expect(await floored).toBeInstanceOf(ReadBehindError)
  })

  it('passes a failed read straight through', async () => {
    readOwnedGrants.mockRejectedValue(new ConnectChainReadError('timed out'))
    await expect(readOwner(owner)).rejects.toBeInstanceOf(ConnectChainReadError)
    expect(readOwnedGrants).toHaveBeenCalledTimes(1)
  })
})

describe('grantOffDeps', () => {
  it('reads the one grant, and says null once it is gone', async () => {
    const deps = grantOffDeps(args)
    expect((await deps.readSnapshot(0n)).grant).toEqual(ownedGrant())
    expect(readOwnedGrants).toHaveBeenCalledWith({ owner: MAIN, grantId: '7' })
    holds()
    expect((await deps.readSnapshot(0n)).grant).toBeNull()
  })

  // The worker signs as whichever account is loaded when it is asked.
  it.each([
    ['another account’s', key(testAddress(2))],
    ['cleared', null],
  ])('refuses to read when the session is %s', async (_name, publicKey) => {
    client.status.mockResolvedValue({ publicKey })
    await expect(grantOffDeps(args).readSnapshot(0n)).rejects.toBeInstanceOf(RevokeReadRefusedError)
    expect(readOwnedGrants).not.toHaveBeenCalled()
  })

  it('sends as the owner, at the fee it read', async () => {
    const deps = grantOffDeps(args)
    const calls = [grantCalls.revoke('7')]
    const onSend = vi.fn()
    const s = { ...(await deps.readSnapshot(0n)), minFee: 2_000n }
    expect(await deps.send(calls, s, onSend)).toEqual({ confirmedRound: 12n })
    expect(sendGrantCalls).toHaveBeenCalledWith(calls, {
      network: 'mainnet',
      owner: MAIN,
      sign,
      minFee: 2_000n,
      onSend,
    })
  })

  it('ends the grant’s overdue requests, and counts a failure as none', async () => {
    const overdue = [{ id: 'a' } as OwnedGrantTicket]
    readOverdueTickets.mockResolvedValue(overdue)
    expect(await grantOffDeps(args).endStuck()).toBe(2)
    expect(readOverdueTickets).toHaveBeenCalledWith({ owner: MAIN, grantId: '7' })
    expect(endTickets).toHaveBeenCalledWith({
      network: 'mainnet',
      owner: MAIN,
      sign,
      minFee: 1_000n,
      tickets: overdue,
    })
    readOverdueTickets.mockRejectedValue(new Error('offline'))
    expect(await grantOffDeps(args).endStuck()).toBe(0)
    // The user asked for this one by itself, so it must say it failed.
    await expect(releaseTickets(args)).rejects.toThrow('offline')
  })

  it.each([
    ['serves another network', () => Promise.reject(new Error('does not serve mainnet'))],
    ['reports an absurd minimum fee', async () => ({ minFee: 10_001 })],
  ])('ends nothing through a node that %s', async (_name, params) => {
    readOverdueTickets.mockResolvedValue([{ id: 'a' } as OwnedGrantTicket])
    readCheckedParams.mockImplementationOnce(params)
    await expect(releaseTickets(args)).rejects.toThrow()
    expect(endTickets).not.toHaveBeenCalled()
  })
})

describe('changeOperators', () => {
  const change = (operators: bigint[]) => changeOperators(args, operators, () => {})

  it('sends one update that changes the operators and nothing else', async () => {
    holds(ownedGrant({ expiresAt: 99n, dailyLimit: 5n }))
    expect(await change([4n])).toEqual({ kind: 'changed' })
    expect(sendGrantCalls).toHaveBeenCalledTimes(1)
    expect(sendGrantCalls.mock.calls[0][0]).toEqual([
      grantCalls.update('7', {
        expiresAt: 99n,
        dailyLimit: 5n,
        operators: [4n, 0n, 0n, 0n, 0n, 0n, 0n, 0n],
      }),
    ])
  })

  it('keeps a grant without a limit without one', async () => {
    await change([4n])
    expect(sendGrantCalls.mock.calls[0][0]).toEqual([
      grantCalls.update('7', {
        expiresAt: NO_LIMIT,
        dailyLimit: NO_LIMIT,
        operators: [4n, 0n, 0n, 0n, 0n, 0n, 0n, 0n],
      }),
    ])
  })

  it.each([
    ['the same operators in another order', [9n, 3n], () => {}, { kind: 'nothing-to-do' }],
    [
      'a grant switched off meanwhile',
      [4n],
      () => holds(ownedGrant({ status: 2 })),
      { kind: 'refused', reason: 'switched-off' },
    ],
    ['a grant that is gone', [4n], () => holds(), { kind: 'refused', reason: 'switched-off' }],
    [
      'an account that can’t pay the fee',
      [4n],
      () => readAccount.mockResolvedValue({ ...account, balance: 471_999n }),
      { kind: 'refused', reason: 'needs-algo', shortfall: 1n },
    ],
    [
      'another account’s session',
      [4n],
      () => client.status.mockResolvedValue({ publicKey: key(testAddress(2)) }),
      { kind: 'refused', reason: 'account-changed' },
    ],
  ])('sends nothing for %s', async (_name, operators, arrange, outcome) => {
    arrange()
    expect(await change(operators)).toEqual(outcome)
    expect(sendGrantCalls).not.toHaveBeenCalled()
  })

  it('sends with exactly the fee to spare', async () => {
    readAccount.mockResolvedValue({ ...account, balance: 472_000n })
    expect(await change([4n])).toEqual({ kind: 'changed' })
  })

  it('passes a failed read or send through', async () => {
    readOwnedGrants.mockRejectedValueOnce(new Error('offline'))
    await expect(change([4n])).rejects.toThrow('offline')
    sendGrantCalls.mockRejectedValueOnce(new Error('refused'))
    await expect(change([4n])).rejects.toThrow('refused')
  })
})

describe('changeGrant', () => {
  // What a change pays into the escrow leaves the account too, beside its fee.
  it('counts the deposit a plan asks for against what the account can spare', async () => {
    const calls = [grantCalls.fund('7', { deposit: 230_600n })]
    const fee = grantCallsFee(calls, 1_000n)
    const plan = vi.fn(async (_grant: unknown, _mbr: bigint) => ({ calls, deposit: 230_600n }))
    const spare = 471_000n + 230_600n + fee
    readAccount.mockResolvedValue({ ...account, balance: spare - 1n })
    expect(await changeGrant(args, plan, () => {})).toEqual({
      kind: 'refused',
      reason: 'needs-algo',
      shortfall: 1n,
    })
    expect(sendGrantCalls).not.toHaveBeenCalled()
    readAccount.mockResolvedValue({ ...account, balance: spare })
    expect(await changeGrant(args, plan, () => {})).toEqual({ kind: 'changed' })
    expect(sendGrantCalls).toHaveBeenCalledTimes(1)
    expect(plan).toHaveBeenCalledWith(ownedGrant(), 115_300n)
  })

  it('pays in no more than the user was shown', async () => {
    const calls = [grantCalls.fund('7', { deposit: 230_600n })]
    const plan = () => ({ calls, deposit: 230_600n })
    expect(await changeGrant(args, plan, () => {}, 230_599n)).toEqual({
      kind: 'refused',
      reason: 'costs-more',
    })
    expect(sendGrantCalls).not.toHaveBeenCalled()
    expect(await changeGrant(args, plan, () => {}, 230_600n)).toEqual({ kind: 'changed' })
  })

  it('sends nothing for a plan that can’t be made, and says why', async () => {
    const calls = [grantCalls.fund('7', { deposit: 1n })]
    const plan = () => ({ calls, deposit: 1n, refused: 'no-secret' as const })
    expect(await changeGrant(args, plan, () => {})).toEqual({
      kind: 'refused',
      reason: 'no-secret',
    })
    expect(sendGrantCalls).not.toHaveBeenCalled()
  })
})
