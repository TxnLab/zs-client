import algosdk from 'algosdk'
import { describe, expect, it, vi } from 'vitest'

import {
  FUND_VALIDITY_ROUNDS,
  buildFundGroup,
  executeFundGroup,
  type FundGroupContext,
} from './fund-group'
import { fundLease, legSender, planCardFunding, type CardFundingPlan } from './fund-plan'
import { GroupNotSentError, GroupRejectedError } from './send-group'

const MAIN = algosdk.encodeAddress(new Uint8Array(32).fill(1))
const CARD = algosdk.encodeAddress(new Uint8Array(32).fill(55))
const USDC = 31566704n
const ESCROW = 3628061142n
const APP_ADDRESS = algosdk.getApplicationAddress(ESCROW).toString()
const FIRST = 1_000n

// The real sealed note's length (./fund-note), with bytes no leg would hold
// by accident.
const NOTE = new Uint8Array(574).map((_, i) => (i * 31 + 7) & 0xff)

const mainSigner: algosdk.TransactionSigner = async () => []
const cardSigner: algosdk.TransactionSigner = async () => []

const ctx: FundGroupContext = {
  main: MAIN,
  card: CARD,
  usdcAssetId: USDC,
  escrowAppId: ESCROW,
  params: {
    fee: 0,
    flatFee: false,
    firstValid: FIRST,
    lastValid: FIRST + 1_000n,
    genesisID: 'mainnet-v1.0',
    genesisHash: new Uint8Array(32).fill(3),
    minFee: 1_000,
  },
  mainSigner,
  cardSigner,
  note: NOTE,
}

const base = {
  deposit: { algoBalance: 0n, openTickets: 0n },
  ticketMbr: 115_300n,
  quotaDue: 22_500n,
  minFee: 1_000n,
}
const NEW_CARD_PLAN = planCardFunding({
  ...base,
  card: { balance: 0n, minBalance: 100_000n, usdc: null, escrowOptedIn: false },
  targetUsdc: 250_000n,
})
const SET_UP = { balance: 481_000n, minBalance: 471_000n, usdc: 250_000n, escrowOptedIn: true }
const FULL_POOL = { algoBalance: 483_700n, openTickets: 0n }

const group = (plan: CardFundingPlan) => buildFundGroup(plan, ctx).buildGroup()
const addr = (a: algosdk.Address | undefined) => a?.toString()

describe('buildFundGroup, a new card', () => {
  const txns = group(NEW_CARD_PLAN)
  const [payCard, optIn, poolPay, deposit, sendUsdc] = txns.map((t) => t.txn)

  it('is the five transactions the plan counts, in one group', () => {
    expect(txns).toHaveLength(NEW_CARD_PLAN.transactions)
    const ids = txns.map((t) => Buffer.from(t.txn.group!).toString('hex'))
    expect(new Set(ids).size).toBe(1)
  })

  it('pays the card from the user’s account', () => {
    expect(payCard.type).toBe('pay')
    expect(addr(payCard.sender)).toBe(MAIN)
    expect(addr(payCard.payment?.receiver)).toBe(CARD)
    expect(payCard.payment?.amount).toBe(964_700n)
  })

  it('opts the card into USDC with a zero transfer to itself', () => {
    expect(optIn.type).toBe('axfer')
    expect(addr(optIn.sender)).toBe(CARD)
    expect(addr(optIn.assetTransfer?.receiver)).toBe(CARD)
    expect(optIn.assetTransfer?.assetIndex).toBe(USDC)
    expect(optIn.assetTransfer?.amount).toBe(0n)
  })

  // The contract takes the transaction before the call as the deposit, and
  // requires the card to have sent it.
  it('has the card pay the escrow app, then call depositMbr as an opt-in', () => {
    expect(poolPay.type).toBe('pay')
    expect(addr(poolPay.sender)).toBe(CARD)
    expect(addr(poolPay.payment?.receiver)).toBe(APP_ADDRESS)
    expect(poolPay.payment?.amount).toBe(483_700n)

    expect(deposit.type).toBe('appl')
    expect(addr(deposit.sender)).toBe(CARD)
    expect(deposit.applicationCall?.appIndex).toBe(ESCROW)
    expect(deposit.applicationCall?.onComplete).toBe(algosdk.OnApplicationComplete.OptInOC)
    // depositMbr(pay)void, written out: whatever the SDK's builder looks up,
    // this is the call the contract routes.
    expect(Buffer.from(deposit.applicationCall!.appArgs[0]).toString('hex')).toBe('330a3fc4')
    expect(algosdk.ABIMethod.fromSignature('depositMbr(pay)void').getSelector()).toEqual(
      deposit.applicationCall!.appArgs[0],
    )
    expect(deposit.applicationCall?.appArgs).toHaveLength(1)
  })

  // algod refuses a call whose references don't cover the escrow's program size.
  it('gives the deposit call the five empty box references the SDK pads to', () => {
    expect(deposit.applicationCall?.boxes).toEqual(
      Array.from({ length: 5 }, () => ({ appIndex: 0n, name: new Uint8Array() })),
    )
  })

  it('sends the USDC from the user’s account last', () => {
    expect(sendUsdc.type).toBe('axfer')
    expect(addr(sendUsdc.sender)).toBe(MAIN)
    expect(addr(sendUsdc.assetTransfer?.receiver)).toBe(CARD)
    expect(sendUsdc.assetTransfer?.assetIndex).toBe(USDC)
    expect(sendUsdc.assetTransfer?.amount).toBe(250_000n)
  })

  it('puts the whole fee on the first leg and none on the rest', () => {
    expect(txns.map((t) => t.txn.fee)).toEqual([5_000n, 0n, 0n, 0n, 0n])
  })

  it('leases only the fee-carrying leg, to the card’s lease', () => {
    expect(payCard.lease).toEqual(fundLease(algosdk.decodeAddress(CARD).publicKey))
    for (const t of [optIn, poolPay, deposit, sendUsdc]) expect(t.lease).toBeUndefined()
  })

  it('has each account sign its own legs', () => {
    expect(txns.map((t) => t.signer)).toEqual([
      mainSigner,
      cardSigner,
      cardSigner,
      cardSigner,
      mainSigner,
    ])
  })

  // algosdk's own default is 1,000 rounds: most of an hour in which a group
  // that seemed to fail could still land.
  it('is valid for ten rounds from the first, on the algod’s network', () => {
    for (const { txn } of txns) {
      expect(txn.firstValid).toBe(FIRST)
      expect(txn.lastValid).toBe(FIRST + FUND_VALIDITY_ROUNDS)
      expect(txn.genesisID).toBe('mainnet-v1.0')
      expect(txn.genesisHash).toEqual(new Uint8Array(32).fill(3))
    }
    expect(FUND_VALIDITY_ROUNDS).toBe(10n)
  })

  it('rekeys nothing and closes nothing', () => {
    for (const { txn } of txns) {
      expect(txn.rekeyTo).toBeUndefined()
      expect(txn.payment?.closeRemainderTo).toBeUndefined()
      expect(txn.assetTransfer?.closeRemainderTo).toBeUndefined()
    }
  })
})

describe('buildFundGroup, other plans', () => {
  it('tops up with the fee and the lease on the USDC leg, and the card’s proof beside it', () => {
    const plan = planCardFunding({
      ...base,
      card: SET_UP,
      deposit: FULL_POOL,
      targetUsdc: 500_000n,
    })
    const [usdc, proof] = group(plan)
    expect(usdc.txn.assetTransfer?.amount).toBe(250_000n)
    expect(usdc.txn.fee).toBe(2_000n)
    expect(usdc.txn.lease).toEqual(fundLease(algosdk.decodeAddress(CARD).publicKey))
    expect(usdc.signer).toBe(mainSigner)

    expect(proof.txn.type).toBe('pay')
    expect(addr(proof.txn.sender)).toBe(CARD)
    expect(addr(proof.txn.payment?.receiver)).toBe(CARD)
    expect(proof.txn.payment?.amount).toBe(0n)
    expect(proof.txn.fee).toBe(0n)
    expect(proof.signer).toBe(cardSigner)
  })

  it('refills a pool as a plain call, not a second opt-in', () => {
    const plan = planCardFunding({ ...base, card: SET_UP, quotaDue: 0n, targetUsdc: 250_000n })
    const txns = group(plan)
    expect(txns.map((t) => t.txn.type)).toEqual(['pay', 'pay', 'appl'])
    expect(txns[2].txn.applicationCall?.onComplete).toBe(algosdk.OnApplicationComplete.NoOpOC)
    expect(txns[2].txn.applicationCall?.boxes).toEqual(
      Array.from({ length: 5 }, () => ({ appIndex: 0n, name: new Uint8Array() })),
    )
    expect(txns[1].txn.payment?.amount).toBe(461_200n)
    expect(txns.map((t) => t.txn.fee)).toEqual([3_000n, 0n, 0n])
  })

  it('carries the fees on a zero payment when the card pays for its own pool', () => {
    const card = { ...SET_UP, balance: SET_UP.balance + 483_700n }
    const plan = planCardFunding({ ...base, card, quotaDue: 0n, targetUsdc: 250_000n })
    const [carrier] = group(plan)
    expect(addr(carrier.txn.sender)).toBe(MAIN)
    expect(carrier.txn.payment?.amount).toBe(0n)
    expect(carrier.txn.fee).toBe(3_000n)
    expect(carrier.txn.lease).toBeDefined()
  })

  // A card that holds the ALGO but was never opted into USDC: its leg comes
  // first, and it must not be the one that pays the fee or carries the lease.
  it('puts the fee and the lease on the user’s first leg when a card leg comes before it', () => {
    const card = { balance: 481_000n, minBalance: 371_000n, usdc: null, escrowOptedIn: true }
    const plan = planCardFunding({
      ...base,
      card,
      deposit: FULL_POOL,
      quotaDue: 0n,
      targetUsdc: 250_000n,
    })
    expect(plan.legs.map((l) => l.kind)).toEqual(['usdc-opt-in', 'send-usdc'])
    const [optIn, usdc] = group(plan)
    expect(addr(optIn.txn.sender)).toBe(CARD)
    expect(optIn.txn.fee).toBe(0n)
    expect(optIn.txn.lease).toBeUndefined()
    expect(addr(usdc.txn.sender)).toBe(MAIN)
    expect(usdc.txn.fee).toBe(plan.fee)
    expect(usdc.txn.lease).toEqual(fundLease(algosdk.decodeAddress(CARD).publicKey))
  })

  it('builds nothing from an empty plan', () => {
    const plan = planCardFunding({
      ...base,
      card: SET_UP,
      deposit: FULL_POOL,
      quotaDue: 0n,
      targetUsdc: 0n,
    })
    expect(() => buildFundGroup(plan, ctx)).toThrow('nothing to fund')
  })
})

// The note is per-user ciphertext on a public chain: one per group, on the leg
// main sends the card, and nowhere a card leg or the escrow app would carry it.
describe('buildFundGroup, the note', () => {
  const LEASE = fundLease(algosdk.decodeAddress(CARD).publicKey)

  function onlyNoted(plan: CardFundingPlan) {
    const txns = group(plan).map((t) => t.txn)
    const noted = txns.filter((t) => t.note.length > 0)
    expect(noted).toHaveLength(1)
    const [txn] = noted
    expect(txn.lease).toEqual(LEASE)
    expect(txns.filter((t) => t.lease !== undefined)).toEqual([txn])
    expect(addr(txn.sender)).toBe(MAIN)
    expect(addr(txn.payment?.receiver ?? txn.assetTransfer?.receiver)).toBe(CARD)
    expect(txn.note).toEqual(NOTE)
    return txn
  }

  it('rides the card payment of a new card’s setup', () => {
    expect(NEW_CARD_PLAN.legs.map((l) => l.kind)).toContain('send-usdc')
    expect(onlyNoted(NEW_CARD_PLAN).type).toBe('pay')
  })

  it('rides the USDC transfer of a top-up', () => {
    const plan = planCardFunding({
      ...base,
      card: SET_UP,
      deposit: FULL_POOL,
      targetUsdc: 500_000n,
    })
    expect(plan.legs.map((l) => l.kind)).toEqual(['send-usdc', 'card-proof'])
    const txn = onlyNoted(plan)
    expect(txn.type).toBe('axfer')
    expect(txn.assetTransfer?.assetIndex).toBe(USDC)
  })

  it('rides the zero payment the planner adds when only the card has legs', () => {
    const card = { ...SET_UP, balance: SET_UP.balance + 483_700n }
    const plan = planCardFunding({ ...base, card, quotaDue: 0n, targetUsdc: 250_000n })
    expect(plan.legs[0]).toEqual({ kind: 'pay-card', amount: 0n })
    expect(plan.legs.slice(1).every((l) => legSender(l) === 'card')).toBe(true)
    const txn = onlyNoted(plan)
    expect(txn.type).toBe('pay')
    expect(txn.payment?.amount).toBe(0n)
  })

  it('rides main’s leg, not a card leg before it', () => {
    const card = { balance: 481_000n, minBalance: 371_000n, usdc: null, escrowOptedIn: true }
    const plan = planCardFunding({
      ...base,
      card,
      deposit: FULL_POOL,
      quotaDue: 0n,
      targetUsdc: 250_000n,
    })
    expect(plan.legs.map((l) => l.kind)).toEqual(['usdc-opt-in', 'send-usdc'])
    expect(onlyNoted(plan).type).toBe('axfer')
  })

  it.each([
    ['empty', 0],
    ['over 1024 bytes', 1025],
  ])('refuses a note that is %s', (_name, length) => {
    expect(() => buildFundGroup(NEW_CARD_PLAN, { ...ctx, note: new Uint8Array(length) })).toThrow(
      /fund note is/,
    )
  })

  it('takes a note of exactly 1024 bytes', () => {
    const note = new Uint8Array(1024).fill(9)
    const [payCard] = buildFundGroup(NEW_CARD_PLAN, { ...ctx, note }).buildGroup()
    expect(payCard.txn.note).toEqual(note)
  })
})

describe('executeFundGroup', () => {
  const signed = algosdk.makeEmptyTransactionSigner()

  // atc.execute threw alike for a refused group and a lost wait, so the copy
  // could never say which. The send layer tells them apart.
  it('reports a group algod refuses as refused, after one send through the algod it is given', async () => {
    const sendRawTransaction = vi.fn(() => ({
      do: async () => {
        throw Object.assign(new Error('Network request error. Received status 400'), {
          status: 400,
          response: { status: 400, text: JSON.stringify({ message: 'overspend' }) },
        })
      },
    }))
    const algod = { sendRawTransaction } as unknown as algosdk.Algodv2
    const atc = buildFundGroup(NEW_CARD_PLAN, { ...ctx, mainSigner: signed, cardSigner: signed })
    const err = await executeFundGroup(atc, algod, 'mainnet').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(GroupRejectedError)
    expect((err as GroupRejectedError).algodMessage).toBe('overspend')
    expect(sendRawTransaction).toHaveBeenCalledTimes(1)
  })

  // The watch after a lost send reads blocks from a node it must first prove
  // serves the network the group was signed for: the one it is handed.
  it('watches a lost send on the network it is handed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    try {
      const TESTNET = Uint8Array.from(atob('SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI='), (c) =>
        c.charCodeAt(0),
      )
      const atc = buildFundGroup(NEW_CARD_PLAN, { ...ctx, mainSigner: signed, cardSigner: signed })
      const firstId = atc.buildGroup()[0].txn.txID()
      const getTransactionParams = vi.fn(() => ({
        do: async () => ({ genesisHash: TESTNET, minFee: 1000 }),
      }))
      const algod = {
        sendRawTransaction: () => ({
          do: async () => {
            throw Object.assign(new Error('Received status 503'), { status: 503 })
          },
        }),
        status: () => ({ do: () => Promise.reject(new Error('503')) }),
        getTransactionParams,
        getBlockTxids: (round: bigint) => ({
          doRaw: async () =>
            new TextEncoder().encode(
              JSON.stringify({ blockTxids: round === FIRST ? [firstId] : [] }),
            ),
        }),
      } as unknown as algosdk.Algodv2
      const sent = executeFundGroup(atc, algod, 'testnet').catch((e: unknown) => e)
      await vi.advanceTimersByTimeAsync(130_000)
      expect(await sent).toMatchObject({ confirmedRound: FIRST })
      expect(getTransactionParams).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends nothing when a signer fails', async () => {
    const sendRawTransaction = vi.fn()
    const algod = { sendRawTransaction } as unknown as algosdk.Algodv2
    const failing: algosdk.TransactionSigner = async () => {
      throw new Error('cancelled')
    }
    const atc = buildFundGroup(NEW_CARD_PLAN, { ...ctx, mainSigner: failing, cardSigner: signed })
    await expect(executeFundGroup(atc, algod, 'mainnet')).rejects.toBeInstanceOf(GroupNotSentError)
    expect(sendRawTransaction).not.toHaveBeenCalled()
  })
})
