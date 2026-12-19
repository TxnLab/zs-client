import { ed25519 } from '@noble/curves/ed25519.js'
import algosdk from 'algosdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CardSnapshot, TombstoneReadContext } from './chain'

const MAIN_SEED = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff)
const MAIN_KEY = ed25519.getPublicKey(MAIN_SEED)
const MAIN = algosdk.encodeAddress(MAIN_KEY)
const OTHER_KEY = new Uint8Array(32).fill(201)
const CARD_KEY = new Uint8Array(32).fill(2)
const CARD = algosdk.encodeAddress(CARD_KEY)
const TOMBSTONE_KEY = new Uint8Array(32).fill(102)
const TOMBSTONE = algosdk.encodeAddress(TOMBSTONE_KEY)
const ORIGIN = 'https://app.example.com'
const USDC = 31566704n
const ESCROW = 3628061142n

const order: string[] = []
const PARAMS = {
  fee: 0,
  flatFee: false,
  firstValid: 500n,
  lastValid: 1_500n,
  genesisID: 'mainnet-v1.0',
  genesisHash: new Uint8Array(32).fill(3),
  minFee: 1_000,
}
const readCheckedParams = vi.fn(async (network: string, _t?: number, _a?: unknown) => {
  order.push(`params:${network}`)
  return PARAMS
})
let round = 20n
const account = (address: string): CardSnapshot => ({
  address,
  balance: address === MAIN ? 3_000_000n : 481_000n,
  minBalance: 471_000n,
  authAddress: null,
  usdc: 250_000n,
  escrowOptedIn: true,
  round,
  escrowLocal: { algoBalance: 253_100n, openTickets: 0n },
})
async function accountAsRead(address: string, _ids: unknown, _t?: number, _a?: unknown) {
  order.push(`account:${address === MAIN ? 'main' : 'card'}`)
  return account(address)
}
const readAccount = vi.fn(accountAsRead)
async function tombstonesAsRead(
  addresses: string[],
  _ctx: TombstoneReadContext,
  _t?: number,
  _a?: unknown,
): Promise<{ revoked: boolean[]; mbr: bigint; round: bigint }> {
  order.push('tombstone')
  return { revoked: addresses.map(() => false), mbr: 15_700n, round }
}
const readTombstones = vi.fn(tombstonesAsRead)
const sent: { group: algosdk.AtomicTransactionComposer; signed: Uint8Array[]; deps: unknown }[] = []
const sendAndConfirm = vi.fn(async (group: algosdk.AtomicTransactionComposer, deps: unknown) => {
  const signed = await group.gatherSignatures()
  sent.push({ group, signed, deps })
  return { confirmedRound: 777n, txIds: group.buildGroup().map((t) => t.txn.txID()) }
})

const algod = { name: 'the algod in use' }
const sendOnceAlgod = { name: 'the algod that sends each request once' }
let algodCalls = 0

vi.mock('./chain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./chain')>()),
  readCheckedParams: (n: string, t?: number, a?: unknown) => readCheckedParams(n, t, a),
  readAccount: (address: string, ids: unknown, t?: number, a?: unknown) =>
    readAccount(address, ids, t, a),
  readTombstones: (addresses: string[], ctx: TombstoneReadContext, t?: number, a?: unknown) =>
    readTombstones(addresses, ctx, t, a),
}))
vi.mock('./send-group', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./send-group')>()),
  sendAndConfirm: (group: algosdk.AtomicTransactionComposer, deps: unknown) =>
    sendAndConfirm(group, deps),
}))
vi.mock('../algorand/algod', () => ({
  getAlgodClient: () => {
    algodCalls++
    return algod
  },
  getAlgodClientNoRetry: () => sendOnceAlgod,
  resolveAlgodConfig: () => ({ network: 'mainnet', endpoint: '', token: '' }),
}))
vi.mock('../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => ESCROW }))
// Written out, not taken from the SDK's table: what the kill must call.
const SET_TOMBSTONE = algosdk.ABIMethod.fromSignature('setTombstone(pay)void')
vi.mock('../algorand/escrow', () => ({ resolveUsdcAssetId: async () => USDC }))

import { ConnectChainReadError } from './chain'
import { RevokeReadRefusedError } from './revoke'
import { revokeChainDeps } from './revoke-chain'
import { readRevokeFloor, resetRevokeFloorForTests } from './revoke-floor'
import { planKill, planSweep, type RevokeSnapshot } from './revoke-plan'

const client = {
  connectKeys: vi.fn(async (_origin: string, _generation: number) => ({
    card: CARD_KEY,
    tombstone: TOMBSTONE_KEY,
  })),
  connectSign: vi.fn(async (_o: string, _g: number, _m: Uint8Array, _k?: 'card' | 'tombstone') =>
    new Uint8Array(64).fill(9),
  ),
  status: vi.fn(async (): Promise<{ publicKey: Uint8Array | null }> => {
    order.push('status')
    return { publicKey: MAIN_KEY }
  }),
}
const sign = vi.fn(async (message: Uint8Array) => ed25519.sign(message, MAIN_SEED))
const deps = () =>
  revokeChainDeps({
    origin: ORIGIN,
    generation: 3,
    cardAddress: CARD,
    mainAddress: MAIN,
    client,
    sign,
  })

beforeEach(() => {
  order.length = 0
  sent.length = 0
  round = 20n
  algodCalls = 0
  vi.clearAllMocks()
  client.status.mockReset().mockImplementation(async () => {
    order.push('status')
    return { publicKey: MAIN_KEY }
  })
  client.connectKeys.mockReset().mockResolvedValue({ card: CARD_KEY, tombstone: TOMBSTONE_KEY })
  readAccount.mockReset().mockImplementation(accountAsRead)
  readTombstones.mockReset().mockImplementation(tombstonesAsRead)
  readCheckedParams.mockReset().mockImplementation(async (network: string) => {
    order.push(`params:${network}`)
    return PARAMS
  })
  resetRevokeFloorForTests()
  localStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('revokeChainDeps.readSnapshot', () => {
  it('checks the network, then whose session it is on both sides of the keys, then reads', async () => {
    const s = await deps().readSnapshot(0n)
    expect(order).toEqual([
      'params:mainnet',
      'status',
      'status',
      'account:main',
      'account:card',
      'tombstone',
    ])
    expect(client.connectKeys).toHaveBeenCalledExactlyOnceWith(ORIGIN, 3)
    expect(s).toMatchObject({
      network: 'mainnet',
      minFee: 1_000n,
      cardClass: 'live',
      main: { address: MAIN },
      card: { address: CARD, escrowLocal: { algoBalance: 253_100n, openTickets: 0n } },
      tombstone: { address: TOMBSTONE, revoked: false, round: 20n },
      tombstoneMbr: 15_700n,
    })
    // The simulate is built for the params whose network was just checked,
    // against the build's escrow.
    expect(readTombstones).toHaveBeenCalledWith(
      [TOMBSTONE],
      {
        escrowAppId: ESCROW,
        params: PARAMS,
      },
      expect.any(Number),
      algod,
    )
  })

  it.each([
    ['set', true],
    ['not set', false],
  ])('reads a tombstone that is %s as the chain says', async (_name, revoked) => {
    readTombstones.mockImplementationOnce(async () => ({ revoked: [revoked], mbr: 15_700n, round }))
    expect((await deps().readSnapshot(0n)).tombstone.revoked).toBe(revoked)
  })

  // A missing answer is an unread tombstone, not an absent one: read as "not
  // revoked" it would plan a second record, and a row switched off as live.
  it.each([
    ['no answer', []],
    ['two answers', [false, false]],
    ['a non-bool answer', [undefined as unknown as boolean]],
  ])('refuses a tombstone read with %s', async (_name, answer) => {
    readTombstones.mockImplementationOnce(async () => ({ revoked: answer, mbr: 15_700n, round }))
    await expect(deps().readSnapshot(0n)).rejects.toBeInstanceOf(ConnectChainReadError)
  })

  it('reads every account through the one algod it checked', async () => {
    await deps().readSnapshot(0n)
    expect(algodCalls).toBe(1)
    expect(readCheckedParams.mock.calls[0][2]).toBe(algod)
    for (const call of readAccount.mock.calls) expect(call[3]).toBe(algod)
    for (const call of readTombstones.mock.calls) expect(call[3]).toBe(algod)
    expect(readAccount.mock.calls.map((c) => c[1])).toEqual([
      { usdcAssetId: USDC, escrowAppId: ESCROW },
      { usdcAssetId: USDC, escrowAppId: ESCROW },
    ])
  })

  // Every group the revoke sends pays legs times this, from a node the user
  // chose: a figure past ten times the protocol's plans nothing.
  it.each([
    [10_000, true],
    [10_001, false],
  ])('takes a minimum fee of %i only up to the bound', async (minFee, taken) => {
    readCheckedParams.mockResolvedValueOnce({ ...PARAMS, minFee })
    const read = deps().readSnapshot(0n)
    if (taken) {
      expect((await read).minFee).toBe(BigInt(minFee))
    } else {
      await expect(read).rejects.toBeInstanceOf(ConnectChainReadError)
      expect(client.connectKeys).not.toHaveBeenCalled()
    }
  })

  it('reads nothing more when the algod serves another network', async () => {
    readCheckedParams.mockRejectedValueOnce(new Error('this algod does not serve mainnet'))
    await expect(deps().readSnapshot(0n)).rejects.toThrow('does not serve')
    expect(client.connectKeys).not.toHaveBeenCalled()
    expect(readAccount).not.toHaveBeenCalled()
  })

  // A row from the device's list names a card; keys that derive another one
  // are another account's, or a row that was never this account's.
  it('refuses a card this account does not derive, reading no account', async () => {
    client.connectKeys.mockResolvedValueOnce({
      card: new Uint8Array(32).fill(3),
      tombstone: TOMBSTONE_KEY,
    })
    const err = await deps()
      .readSnapshot(0n)
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RevokeReadRefusedError)
    expect((err as RevokeReadRefusedError).reason).toBe('card-mismatch')
    expect(readAccount).not.toHaveBeenCalled()
    expect(readTombstones).not.toHaveBeenCalled()
  })

  it('refuses when the session is already another account’s, deriving nothing', async () => {
    client.status.mockResolvedValue({ publicKey: OTHER_KEY })
    const err = await deps()
      .readSnapshot(0n)
      .catch((e: unknown) => e)
    expect((err as RevokeReadRefusedError).reason).toBe('account-changed')
    expect(client.connectKeys).not.toHaveBeenCalled()
  })

  it('refuses when the account changes while the keys are derived', async () => {
    client.status
      .mockResolvedValueOnce({ publicKey: MAIN_KEY })
      .mockResolvedValueOnce({ publicKey: OTHER_KEY })
    const err = await deps()
      .readSnapshot(0n)
      .catch((e: unknown) => e)
    expect((err as RevokeReadRefusedError).reason).toBe('account-changed')
    expect(readAccount).not.toHaveBeenCalled()
  })

  it('refuses when the session has been cleared', async () => {
    client.status.mockResolvedValue({ publicKey: null })
    await expect(deps().readSnapshot(0n)).rejects.toBeInstanceOf(RevokeReadRefusedError)
  })

  it('reads again until every account is at or past the round asked for', async () => {
    vi.useFakeTimers()
    readTombstones.mockImplementationOnce(async () => ({
      revoked: [false],
      mbr: 15_700n,
      round: 19n,
    }))
    const pending = deps().readSnapshot(20n)
    await vi.advanceTimersByTimeAsync(3_000)
    const s = await pending
    expect(s.tombstone.round).toBe(20n)
    expect(readTombstones).toHaveBeenCalledTimes(2)
    expect(readAccount).toHaveBeenCalledTimes(4)
  })

  // The three reads can come from different nodes: whichever is behind, all
  // three are read again, and the snapshot is the later read's.
  it.each([
    ['the user’s account', MAIN],
    ['the card', CARD],
    ['the tombstone', TOMBSTONE],
  ])('reads again while %s is behind the round asked for', async (_name, behind) => {
    vi.useFakeTimers()
    let lagging = true
    const roundOf = (address: string) => {
      if (address !== behind || !lagging) return 20n
      lagging = false
      return 19n
    }
    readAccount.mockImplementation(async (address: string) => ({
      ...account(address),
      round: roundOf(address),
    }))
    readTombstones.mockImplementation(async (addresses: string[]) => ({
      revoked: [false],
      mbr: 15_700n,
      round: roundOf(addresses[0]),
    }))
    const pending = deps().readSnapshot(20n)
    await vi.advanceTimersByTimeAsync(3_000)
    const s = await pending
    expect([s.main.round, s.card.round, s.tombstone.round]).toEqual([20n, 20n, 20n])
    expect(readTombstones).toHaveBeenCalledTimes(2)
  })

  // Rekeyed to the user's own account is the kill a revoke throws; to any
  // other account, the app has given the card away.
  it.each([
    ['the user’s account', 'killed', MAIN],
    ['another account', 'foreign', algosdk.encodeAddress(OTHER_KEY)],
  ])('classes a card rekeyed to %s as %s', async (_name, cardClass, authAddress) => {
    readAccount.mockImplementation(async (address: string) => ({
      ...account(address),
      authAddress: address === CARD ? authAddress : null,
    }))
    expect((await deps().readSnapshot(0n)).cardClass).toBe(cardClass)
  })

  // A page the user is waiting on: a slow node that answers is still read.
  it('waits for a node that takes fourteen seconds to answer', async () => {
    vi.useFakeTimers()
    const real = await vi.importActual<typeof import('./chain')>('./chain')
    // ARC-4: a method's return is its last log, behind 151f7c75.
    const logged = (...value: number[]) => Uint8Array.of(0x15, 0x1f, 0x7c, 0x75, ...value)
    const later = <T>(value: T) =>
      new Promise<T>((resolve) => setTimeout(() => resolve(value), 14_000))
    const slow = {
      accountInformation: (address: string) => ({
        do: () => later({ address, amount: 1_000_000n, minBalance: 100_000n, round: 20n }),
      }),
      simulateTransactions: () => ({
        do: () =>
          later({
            lastRound: 20n,
            txnGroups: [
              {
                txnResults: [
                  { txnResult: { logs: [logged(0x00)] } },
                  { txnResult: { logs: [logged(...algosdk.bigIntToBytes(15_700n, 8))] } },
                ],
              },
            ],
          }),
      }),
    } as unknown as algosdk.Algodv2
    readAccount.mockImplementation((address: string, ids: unknown, t?: number) =>
      real.readAccount(address, ids as { usdcAssetId: bigint; escrowAppId: bigint }, t, slow),
    )
    readTombstones.mockImplementation(
      (addresses: string[], ctx: TombstoneReadContext, t?: number) =>
        real.readTombstones(addresses, ctx, t, slow),
    )
    const pending = deps()
      .readSnapshot(20n)
      .catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(14_000)
    expect(await pending).toMatchObject({
      card: { round: 20n },
      tombstone: { round: 20n, revoked: false },
      tombstoneMbr: 15_700n,
    })
    expect(readTombstones).toHaveBeenCalledTimes(1)
  })

  it('gives up on a node that stays behind', async () => {
    vi.useFakeTimers()
    const pending = deps()
      .readSnapshot(21n)
      .catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(12_000)
    expect((await pending) as Error).toMatchObject({ name: 'ReadBehindError', minRound: 21n })
    expect(readTombstones).toHaveBeenCalledTimes(5)
  })
})

async function snapshot(): Promise<RevokeSnapshot> {
  return deps().readSnapshot(0n)
}

describe('revokeChainDeps.sendKill', () => {
  it('signs main’s payment as main, the call through the tombstone key, the card’s as the card', async () => {
    const s = await snapshot()
    const plan = planKill(s, { cardLeg: true })
    const onSend = vi.fn()
    expect(await deps().sendKill(plan, s, onSend)).toEqual({ confirmedRound: 777n })

    const [{ group, signed, deps: sendDeps }] = sent
    const txns = group.buildGroup().map((t) => t.txn)
    expect(txns.map((t) => t.sender.toString())).toEqual([MAIN, TOMBSTONE, CARD])
    expect(txns[0].payment?.receiver.toString()).toBe(
      algosdk.getApplicationAddress(ESCROW).toString(),
    )
    expect(txns[0].payment?.amount).toBe(15_700n)
    expect(txns[1].applicationCall?.appIndex).toBe(ESCROW)
    expect(txns[1].applicationCall?.appArgs).toEqual([SET_TOMBSTONE.getSelector()])
    expect(txns[1].rekeyTo).toBeUndefined()
    expect(txns[2].rekeyTo?.toString()).toBe(MAIN)
    // Each signs as itself: no leg names another account as its signer.
    for (const blob of signed) expect(algosdk.decodeSignedTransaction(blob).sgnr).toBeUndefined()
    const tombstoneCalls = client.connectSign.mock.calls.filter((c) => c[3] === 'tombstone')
    expect(tombstoneCalls).toHaveLength(1)
    expect(tombstoneCalls[0].slice(0, 3)).toEqual([ORIGIN, 3, txns[1].bytesToSign()])
    const cardCalls = client.connectSign.mock.calls.filter((c) => c[3] !== 'tombstone')
    expect(cardCalls).toHaveLength(1)
    expect(cardCalls[0].slice(0, 3)).toEqual([ORIGIN, 3, txns[2].bytesToSign()])
    expect(sign).toHaveBeenCalledTimes(1)
    // Checked, sent, waited on and watched through the client that sends
    // once: a refusal is then the answer to the only attempt.
    expect((sendDeps as { algod: unknown; onStage: unknown }).algod).toBe(sendOnceAlgod)
    expect(readCheckedParams.mock.calls.at(-1)?.[2]).toBe(sendOnceAlgod)
    expect((sendDeps as { onStage: unknown }).onStage).toBe(onSend)
  })

  it('checks the network again at send, and signs nothing when it has changed', async () => {
    const s = await snapshot()
    readCheckedParams.mockRejectedValueOnce(new Error('this algod does not serve mainnet'))
    await expect(deps().sendKill(planKill(s, { cardLeg: true }), s)).rejects.toThrow(
      'does not serve',
    )
    expect(sendAndConfirm).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
    expect(client.connectSign).not.toHaveBeenCalled()
  })

  it('builds the group from the params read at send', async () => {
    const s = await snapshot()
    readCheckedParams.mockResolvedValueOnce({ ...PARAMS, firstValid: 900n })
    await deps().sendKill(planKill(s, { cardLeg: true }), s)
    expect(readCheckedParams.mock.calls.at(-1)?.[0]).toBe('mainnet')
    expect(sent[0].group.buildGroup()[0].txn.firstValid).toBe(900n)
  })
})

describe('revokeChainDeps.sendSweep', () => {
  // algod accepts a card leg only when its signer is the card's auth-addr,
  // which after the kill is main: the signed bytes must say so.
  it('signs every leg with main’s key, naming main as each card leg’s signer', async () => {
    const live = await snapshot()
    const card = { ...live.card, authAddress: MAIN }
    const s: RevokeSnapshot = { ...live, card, cardClass: 'killed' }
    const plan = planSweep(s)
    expect(plan.legs.map((l) => l.kind)).toEqual([
      'main-fee',
      'close-deposit',
      'close-usdc',
      'close-algo',
    ])
    await deps().sendSweep(plan, s)

    const [{ group, signed }] = sent
    const txns = group.buildGroup().map((t) => t.txn)
    expect(txns.map((t) => t.sender.toString())).toEqual([MAIN, CARD, CARD, CARD])
    signed.forEach((blob, i) => {
      const stxn = algosdk.decodeSignedTransaction(blob)
      if (i === 0) expect(stxn.sgnr).toBeUndefined()
      else expect(stxn.sgnr?.toString()).toBe(MAIN)
      expect(ed25519.verify(stxn.sig!, txns[i].bytesToSign(), MAIN_KEY)).toBe(true)
    })
    expect(client.connectSign).not.toHaveBeenCalled()
    expect(txns[1].applicationCall?.appIndex).toBe(ESCROW)
    expect(txns[2].assetTransfer?.assetIndex).toBe(USDC)
  })

  // A CloseOut with any other selector is refused by the escrow, or worse,
  // does something else: the pool must come back by the contract's own method.
  it('calls the escrow’s closeDeposit, by the contract’s own selector', async () => {
    const { APP_SPEC } = await import('@txnlab/zerosignal/escrow-client')
    const spec = APP_SPEC.methods.find((m) => m.name === 'closeDeposit')!
    const expected = new algosdk.ABIMethod({
      name: spec.name,
      args: spec.args.map((a) => ({ type: a.type, name: a.name })),
      returns: { type: spec.returns.type },
    }).getSelector()
    const live = await snapshot()
    const card = { ...live.card, authAddress: MAIN }
    const s: RevokeSnapshot = { ...live, card, cardClass: 'killed' }
    await deps().sendSweep(planSweep(s), s)
    const call = sent[0].group.buildGroup()[1].txn.applicationCall
    expect(call?.onComplete).toBe(algosdk.OnApplicationComplete.CloseOutOC)
    expect(call?.appArgs).toEqual([expected])
  })
})

describe('revokeChainDeps, the floor', () => {
  it('is kept for the row’s network and the user’s account', () => {
    const d = deps()
    d.raiseFloor(1_234n)
    resetRevokeFloorForTests()
    expect(d.floor()).toBe(1_234n)
    expect(readRevokeFloor('mainnet', MAIN)).toBe(1_234n)
    expect(readRevokeFloor('testnet', MAIN)).toBe(0n)
  })

  it('is kept in the storage it is handed', () => {
    const data = new Map<string, string>()
    const storage = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
    }
    revokeChainDeps({
      origin: ORIGIN,
      generation: 3,
      cardAddress: CARD,
      mainAddress: MAIN,
      client,
      sign,
      storage,
    }).raiseFloor(1_234n)
    resetRevokeFloorForTests()
    expect(readRevokeFloor('mainnet', MAIN, storage)).toBe(1_234n)
    expect(readRevokeFloor('mainnet', MAIN)).toBe(0n)
  })
})

// The row names its network; the app's algod setting is checked against it,
// never the other way round.
describe('revokeChainDeps, a row on a network other than the setting', () => {
  const testnetDeps = () =>
    revokeChainDeps({
      origin: ORIGIN,
      generation: 3,
      cardAddress: CARD,
      mainAddress: MAIN,
      network: 'testnet',
      client,
      sign,
    })

  it('checks the algod serves the row’s network, and keeps its floor there', async () => {
    const d = testnetDeps()
    expect((await d.readSnapshot(0n)).network).toBe('testnet')
    expect(readCheckedParams.mock.calls[0][0]).toBe('testnet')
    d.raiseFloor(55n)
    expect(readRevokeFloor('testnet', MAIN)).toBe(55n)
    expect(readRevokeFloor('mainnet', MAIN)).toBe(0n)
  })
})
