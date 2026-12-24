// @vitest-environment node
// The dev script's pure parts (scripts/connect-revoke.ts): the command line,
// which generation it acts on, the check every group passes before anything
// signs it, and what it prints before asking. No network.
import { DEPOSIT_OPT_IN_MBR, withReadBudget } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'

import {
  Misuse,
  actionable,
  afterKill,
  assertOwnAccounts,
  escrowMethods,
  exitCodeFor,
  explicitGenerationRefusal,
  finalReadLines,
  generationLine,
  groupFeeBound,
  micro,
  parseArgs,
  planReport,
  selectGeneration,
  type GenerationRow,
} from '../../scripts/connect-revoke'
import { ConnectChainReadError, type CardSnapshot, type TombstoneSnapshot } from './chain'
import {
  RevokeInterruptedError,
  RevokeNotShownError,
  RevokeSendBudgetError,
  type RevokeOutcome,
} from './revoke'
import { ReadBehindError } from './revoke-floor'
import { buildKillGroup, buildSweepGroup } from './revoke-group'
import { planKill, planSweep, type RevokeSnapshot } from './revoke-plan'
import {
  GroupExpiredError,
  GroupNotSentError,
  GroupRejectedError,
  GroupUndecidedError,
} from './send-group'

const MAIN = algosdk.encodeAddress(new Uint8Array(32).fill(1))
const CARD = algosdk.encodeAddress(new Uint8Array(32).fill(55))
const TOMBSTONE_KEY = new Uint8Array(32).fill(101)
const TOMBSTONE = algosdk.encodeAddress(TOMBSTONE_KEY)
const OTHER = algosdk.encodeAddress(new Uint8Array(32).fill(2))
const ESCROW = 3628061142n
const USDC = 31566704n

describe('parseArgs', () => {
  it('takes an origin, canonical, with the defaults', () => {
    expect(parseArgs(['https://App.Example.com'])).toEqual({
      origin: 'https://app.example.com',
      generation: null,
      network: 'mainnet',
      algod: null,
      escrowAppId: null,
      usdcAssetId: null,
      dryRun: false,
      yes: false,
      addresses: null,
    })
  })

  it('takes every flag', () => {
    expect(
      parseArgs([
        'https://app.example.com',
        '--generation',
        '2',
        '--network',
        'testnet',
        '--algod',
        'https://node.example/',
        '--escrow-app',
        '765860477',
        '--usdc',
        '10458941',
        '--dry-run',
        '--yes',
      ]),
    ).toMatchObject({
      generation: 2,
      network: 'testnet',
      algod: 'https://node.example',
      escrowAppId: 765860477n,
      usdcAssetId: 10458941n,
      dryRun: true,
      yes: true,
    })
  })

  it('takes three addresses in place of a phrase, for a dry run only', () => {
    expect(
      parseArgs(['--dry-run', '--main', MAIN, '--card', CARD, '--tombstone', TOMBSTONE]),
    ).toMatchObject({
      origin: null,
      dryRun: true,
      addresses: { main: MAIN, card: CARD, tombstone: TOMBSTONE },
    })
  })

  it.each([
    [[], /origin/],
    [['https://app.example.com/path'], /not an origin/],
    [['http://app.example.com'], /not an origin/],
    [['https://a.example', 'https://b.example'], /one origin/],
    [['https://app.example.com', '--generation'], /needs a value/],
    [['https://app.example.com', '--generation', '-1'], /needs a value|whole number/],
    [['https://app.example.com', '--generation', '1.5'], /whole number/],
    [['https://app.example.com', '--generation', '01'], /whole number/],
    [['https://app.example.com', '--generation', '4294967296'], /whole number/],
    [['https://app.example.com', '--network', 'localnet'], /mainnet or testnet/],
    [['https://app.example.com', '--algod', 'not a url'], /URL/],
    [['https://app.example.com', '--algod', 'file:///etc/passwd'], /http/],
    [['https://app.example.com', '--escrow-app', '0'], /positive integer/],
    [['https://app.example.com', '--usdc', 'abc'], /positive integer/],
    [['https://app.example.com', '--force'], /unknown flag/],
    [['--dry-run', '--main', MAIN, '--card', CARD], /go together/],
    [['--main', MAIN, '--card', CARD, '--tombstone', TOMBSTONE], /--dry-run/],
    [['--dry-run', '--main', MAIN, '--card', CARD, '--tombstone', CARD], /three different/],
    [['--dry-run', '--main', 'nope', '--card', CARD, '--tombstone', TOMBSTONE], /address/],
    [
      ['--dry-run', '--generation', '1', '--main', MAIN, '--card', CARD, '--tombstone', TOMBSTONE],
      /needs the phrase/,
    ],
  ])('refuses %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message)
  })
})

const row = (generation: number, isActionable: boolean): GenerationRow => ({
  generation,
  card: CARD,
  tombstone: TOMBSTONE,
  state: isActionable ? 'live' : 'off-empty',
  actionable: isActionable,
})

describe('selectGeneration', () => {
  it('acts on the one generation with something to do', () => {
    expect(selectGeneration([row(0, false), row(1, true)])).toEqual({
      kind: 'one',
      row: row(1, true),
    })
  })

  it('finds nothing to do', () => {
    expect(selectGeneration([row(0, false), row(1, false)])).toEqual({ kind: 'none' })
  })

  it('asks which, when more than one has something to do', () => {
    expect(selectGeneration([row(0, true), row(1, true)])).toEqual({
      kind: 'many',
      rows: [row(0, true), row(1, true)],
    })
  })

  // --generation is held to the walk's own test: a generation it would not act
  // on is refused, never written for the record's locked ALGO.
  describe('explicitGenerationRefusal', () => {
    const hidden: GenerationRow = { ...row(1, false), state: 'hidden' }

    it('takes a generation the walk would act on', () => {
      expect(explicitGenerationRefusal(1, [row(0, false), row(1, true)], 15_700n)).toBeNull()
    })

    it('refuses one with nothing to switch off: an unused card under an unwritten tombstone', () => {
      expect(explicitGenerationRefusal(1, [row(0, false), hidden], 15_700n)).toBe(
        'generation 1 has nothing to switch off: writing its tombstone would only lock 0.015700 ALGO for good',
      )
    })

    // The walk stopped at generation 1's unwritten tombstone: 3 is in the future.
    it('refuses one past the first unwritten tombstone, naming the live one and the cost', () => {
      expect(explicitGenerationRefusal(3, [row(0, false), hidden], 15_700n)).toBe(
        'generation 3 is past the live one (1): writing its tombstone would lock 0.015700 ALGO for good on a record nobody needs, and make later walks skip it',
      )
    })
  })

  it('marks the generations it could act on', () => {
    expect(generationLine(row(3, true))).toMatch(/^\* generation 3 /)
    expect(generationLine(row(3, false))).toMatch(/^ {2}generation 3 /)
  })
})

const MAIN_ACCOUNT: CardSnapshot = {
  address: MAIN,
  balance: 1_008_901n,
  minBalance: 471_000n,
  authAddress: null,
  usdc: 788_274n,
  escrowOptedIn: true,
  round: 10n,
  escrowLocal: { algoBalance: 0n, openTickets: 0n },
}
const LIVE: CardSnapshot = {
  address: CARD,
  balance: 481_000n,
  minBalance: 200_000n + DEPOSIT_OPT_IN_MBR,
  authAddress: null,
  usdc: 499_818n,
  escrowOptedIn: true,
  round: 10n,
  escrowLocal: { algoBalance: 253_100n, openTickets: 0n },
}
const UNWRITTEN: TombstoneSnapshot = { address: TOMBSTONE, revoked: false, round: 10n }
const WRITTEN: TombstoneSnapshot = { ...UNWRITTEN, revoked: true }
const snapshot = (over: Partial<RevokeSnapshot> = {}): RevokeSnapshot => ({
  network: 'mainnet',
  main: MAIN_ACCOUNT,
  card: LIVE,
  cardClass: 'live',
  tombstone: UNWRITTEN,
  tombstoneMbr: 15_700n,
  minFee: 1_000n,
  ...over,
})

describe('actionable', () => {
  const s = snapshot()
  it('is true for a live card', () => {
    expect(actionable('live', planKill(s, { cardLeg: true }), planSweep(s))).toBe(true)
  })

  // Writing an unused card's tombstone locks ALGO for good to switch off nothing.
  it('is false for an unused card under an unwritten tombstone, though a kill could be planned', () => {
    expect(actionable('hidden', planKill(s, { cardLeg: true }), null)).toBe(false)
  })

  // The kill landed on an earlier run; what is left is the sweep alone.
  it('is true for a kill already landed, with a sweep left to send', () => {
    const killed = snapshot({
      card: { ...LIVE, authAddress: MAIN },
      cardClass: 'killed',
      tombstone: WRITTEN,
    })
    const kill = planKill(killed, { cardLeg: true })
    const sweep = planSweep(killed)
    expect(kill.legs).toEqual([])
    expect(sweep.legs.length).toBeGreaterThan(0)
    expect(actionable('finishing-ready', kill, sweep)).toBe(true)
  })

  it('is false when nothing can be sent', () => {
    const none = planKill({ ...s, tombstone: WRITTEN, cardClass: 'killed' }, { cardLeg: true })
    expect(actionable('finishing-waiting', none, null)).toBe(false)
  })
})

describe('afterKill', () => {
  it('writes the tombstone and hands a live card to main', () => {
    const after = afterKill(snapshot())
    expect(after.tombstone).toEqual({ ...UNWRITTEN, revoked: true })
    expect(after.card.authAddress).toBe(MAIN)
    expect(after.cardClass).toBe('killed')
  })

  it('leaves a card under a foreign key alone', () => {
    const card = { ...LIVE, authAddress: OTHER }
    const after = afterKill(snapshot({ card, cardClass: 'foreign' }))
    expect(after.card.authAddress).toBe(OTHER)
    expect(after.cardClass).toBe('foreign')
  })
})

describe('assertOwnAccounts', () => {
  const noSigner: algosdk.TransactionSigner = async () => []
  const params: algosdk.SuggestedParams = {
    fee: 0,
    flatFee: false,
    firstValid: 1_000n,
    lastValid: 2_000n,
    genesisID: 'mainnet-v1.0',
    genesisHash: new Uint8Array(32).fill(3),
    minFee: 1_000,
  }
  const CLOSE_DEPOSIT = algosdk.ABIMethod.fromSignature('closeDeposit()void')
  const SET_TOMBSTONE = algosdk.ABIMethod.fromSignature('setTombstone(pay)void')
  const ESCROW_ADDRESS = algosdk.getApplicationAddress(ESCROW).toString()
  const TOMBSTONE_BOX = Uint8Array.from([0x72, ...TOMBSTONE_KEY])
  const own = {
    main: MAIN,
    card: CARD,
    tombstone: TOMBSTONE,
    escrowAppId: ESCROW,
    closeDepositSelector: CLOSE_DEPOSIT.getSelector(),
    setTombstoneSelector: SET_TOMBSTONE.getSelector(),
    tombstoneMbr: 15_700n,
    maxFee: groupFeeBound(1, 1_000n),
  }
  const sp = { ...params, flatFee: true, fee: 0n }
  const pay = (
    over: Partial<Parameters<typeof algosdk.makePaymentTxnWithSuggestedParamsFromObject>[0]>,
  ) =>
    algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: CARD,
      receiver: MAIN,
      amount: 0n,
      suggestedParams: sp,
      ...over,
    })
  const axfer = (
    over: Partial<Parameters<typeof algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject>[0]>,
  ) =>
    algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
      sender: CARD,
      receiver: MAIN,
      assetIndex: USDC,
      amount: 0n,
      suggestedParams: sp,
      ...over,
    })
  const killOf = (s: RevokeSnapshot, cardLeg = true) =>
    buildKillGroup(planKill(s, { cardLeg }), {
      main: MAIN,
      tombstone: TOMBSTONE,
      card: CARD,
      escrowAppId: ESCROW,
      params,
      mainSigner: noSigner,
      tombstoneSigner: noSigner,
      cardSigner: noSigner,
    })
      .buildGroup()
      .map((t) => t.txn)
  const sweepOf = (s: RevokeSnapshot) =>
    buildSweepGroup(planSweep(s), {
      main: MAIN,
      card: CARD,
      usdcAssetId: USDC,
      escrowAppId: ESCROW,
      params,
      mainSigner: noSigner,
    })
      .buildGroup()
      .map((t) => t.txn)
  const bound = (txns: readonly algosdk.Transaction[]) => ({
    ...own,
    maxFee: groupFeeBound(txns.length, 1_000n),
  })

  it('passes the real kill and sweep groups', () => {
    const s = snapshot()
    const kill = killOf(s)
    expect(kill).toHaveLength(3)
    expect(() => assertOwnAccounts('kill', kill, bound(kill))).not.toThrow()
    const sweep = sweepOf(afterKill(s))
    expect(() => assertOwnAccounts('sweep', sweep, bound(sweep))).not.toThrow()
  })

  it('passes the tombstone-only kill, and the card’s rescue with its fee leg', () => {
    const only = killOf(snapshot(), false)
    expect(only).toHaveLength(2)
    expect(() => assertOwnAccounts('kill', only, bound(only))).not.toThrow()
    const rescue = killOf(snapshot({ tombstone: WRITTEN }))
    expect(rescue.map((t) => t.sender.toString())).toEqual([MAIN, CARD])
    expect(() => assertOwnAccounts('kill', rescue, bound(rescue))).not.toThrow()
  })

  // The sweep's closeDeposit carries an inner payment: one fee more than legs.
  it('bounds a group’s fees at a minimum fee per leg and one more, which the real sweep meets', () => {
    expect(groupFeeBound(4, 1_000n)).toBe(5_000n)
    const txns = sweepOf(afterKill(snapshot()))
    const total = txns.reduce((sum, t) => sum + t.fee, 0n)
    expect(total).toBe(groupFeeBound(txns.length, 1_000n))
    expect(() =>
      assertOwnAccounts('sweep', txns, { ...own, maxFee: groupFeeBound(txns.length, 1_000n) - 1n }),
    ).toThrow(/refusing to sign/)
  })

  const call = (
    over: Partial<Parameters<typeof algosdk.makeApplicationCallTxnFromObject>[0]> = {},
  ) =>
    algosdk.makeApplicationCallTxnFromObject({
      sender: CARD,
      appIndex: ESCROW,
      onComplete: algosdk.OnApplicationComplete.CloseOutOC,
      appArgs: [CLOSE_DEPOSIT.getSelector()],
      suggestedParams: sp,
      ...over,
    })

  it('passes the escrow’s closeDeposit as a CloseOut, in a sweep', () => {
    expect(() => assertOwnAccounts('sweep', [call()], own)).not.toThrow()
  })

  it('refuses fees over the bound, one leg’s or all of them', () => {
    const fee = (amount: bigint) => pay({ suggestedParams: { ...sp, fee: amount } })
    expect(() => assertOwnAccounts('sweep', [fee(own.maxFee)], own)).not.toThrow()
    expect(() => assertOwnAccounts('sweep', [fee(own.maxFee + 1n)], own)).toThrow(/a fee of/)
    expect(() => assertOwnAccounts('sweep', [fee(own.maxFee), fee(1n)], own)).toThrow(/in all/)
  })

  it.each([
    ['a payment to a stranger', () => pay({ receiver: OTHER })],
    ['a close to the card', () => pay({ closeRemainderTo: CARD })],
    ['a close to a stranger', () => pay({ closeRemainderTo: OTHER })],
    ['a rekey to the card', () => pay({ rekeyTo: CARD })],
    ['a rekey to a stranger', () => pay({ rekeyTo: OTHER })],
    ['a sender not this phrase’s', () => pay({ sender: OTHER, receiver: OTHER })],
    ['USDC to a stranger', () => axfer({ receiver: OTHER })],
    ['a USDC close to a stranger', () => axfer({ closeRemainderTo: OTHER })],
    ['a clawback', () => axfer({ assetSender: OTHER })],
    // No group here claws back, so no address may be its source, ours
    // included.
    ['a clawback from the card', () => axfer({ assetSender: CARD })],
    ['a clawback from main', () => axfer({ sender: MAIN, assetSender: MAIN })],
    // The tombstone key never exists on chain: nothing pays it.
    ['a payment from the card to the tombstone', () => pay({ receiver: TOMBSTONE })],
    ['a payment from main to the tombstone', () => pay({ sender: MAIN, receiver: TOMBSTONE })],
    ['USDC from the card to the tombstone', () => axfer({ receiver: TOMBSTONE })],
    // Clearing state forfeits the pool to the escrow.
    [
      'a ClearState on the escrow',
      () => call({ onComplete: algosdk.OnApplicationComplete.ClearStateOC, appArgs: [] }),
    ],
    ['an opt-in to the escrow', () => call({ onComplete: algosdk.OnApplicationComplete.OptInOC })],
    [
      'another escrow method',
      () =>
        call({ appArgs: [algosdk.ABIMethod.fromSignature('withdraw(uint64)void').getSelector()] }),
    ],
    [
      'closeDeposit with an extra argument',
      () => call({ appArgs: [CLOSE_DEPOSIT.getSelector(), new Uint8Array([1])] }),
    ],
    ['an escrow call with no selector', () => call({ appArgs: [] })],
    [
      'a call to another app',
      () =>
        algosdk.makeApplicationCallTxnFromObject({
          sender: CARD,
          appIndex: 1n,
          onComplete: algosdk.OnApplicationComplete.CloseOutOC,
          suggestedParams: sp,
        }),
    ],
    [
      'a key registration',
      () =>
        algosdk.makeKeyRegistrationTxnWithSuggestedParamsFromObject({
          sender: MAIN,
          suggestedParams: sp,
        }),
    ],
  ])('refuses %s', (_name, txn) => {
    expect(() => assertOwnAccounts('sweep', [txn()], own)).toThrow(/refusing to sign/)
  })

  // Each is refused by one check alone: the rest of the transaction is one
  // the check would pass, so the refusal names what it is for.
  const ZERO = algosdk.ALGORAND_ZERO_ADDRESS_STRING
  const selector = CLOSE_DEPOSIT.getSelector()
  it.each<[string, () => algosdk.Transaction, RegExp]>([
    // algosdk leaves an unset close-to or rekey as the zero address, but a
    // zero receiver burns what is sent, and nothing is sent from it.
    ['a payment to the zero address', () => pay({ receiver: ZERO }), /receiver/],
    ['a payment from the zero address', () => pay({ sender: ZERO }), /sender/],
    ['a payment to main from a stranger', () => pay({ sender: OTHER }), /sender/],
    ['a USDC close to the card', () => axfer({ closeRemainderTo: CARD }), /close-to/],
    ['a USDC close to the tombstone', () => axfer({ closeRemainderTo: TOMBSTONE }), /close-to/],
    ['closeDeposit on another app', () => call({ appIndex: 1n }), /a call to app 1/],
    [
      'closeDeposit’s selector and one byte more',
      () => call({ appArgs: [Uint8Array.from([...selector, 0])] }),
      /other than closeDeposit/,
    ],
    [
      'the first three bytes of closeDeposit’s selector',
      () => call({ appArgs: [selector.slice(0, 3)] }),
      /other than closeDeposit/,
    ],
    ['a payment to the escrow in a sweep', () => pay({ receiver: ESCROW_ADDRESS }), /in a sweep/],
    [
      'the tombstone key calling closeDeposit',
      () => call({ sender: TOMBSTONE }),
      /tombstone key calling something else/,
    ],
    [
      'a payment from the tombstone key',
      () => pay({ sender: TOMBSTONE }),
      /from the tombstone key/,
    ],
  ])('refuses %s, saying why', (_name, txn, why) => {
    expect(() => assertOwnAccounts('sweep', [txn()], own)).toThrow(why)
  })

  // The kill's one exception to "only main and the card receive": the record's
  // payment to the escrow, exactly as setTombstone takes it, and the call itself.
  describe('the record', () => {
    const recordPay = (
      over: Partial<Parameters<typeof algosdk.makePaymentTxnWithSuggestedParamsFromObject>[0]> = {},
    ) => pay({ sender: MAIN, receiver: ESCROW_ADDRESS, amount: 15_700n, ...over })
    const setCall = (
      over: Partial<Parameters<typeof algosdk.makeApplicationCallTxnFromObject>[0]> = {},
    ) =>
      algosdk.makeApplicationCallTxnFromObject({
        sender: TOMBSTONE,
        appIndex: ESCROW,
        onComplete: algosdk.OnApplicationComplete.NoOpOC,
        appArgs: [SET_TOMBSTONE.getSelector()],
        boxes: withReadBudget([TOMBSTONE_BOX]),
        suggestedParams: sp,
        ...over,
      })
    const rekeyCard = () => pay({ receiver: CARD, rekeyTo: MAIN })
    const kill = (txns: algosdk.Transaction[]) => () =>
      assertOwnAccounts('kill', txns, { ...own, maxFee: 10_000n })

    it('passes the payment directly before the call, as the builder makes them', () => {
      expect(kill([recordPay(), setCall()])).not.toThrow()
      expect(kill([recordPay(), setCall(), rekeyCard()])).not.toThrow()
      expect(
        kill([recordPay(), setCall({ boxes: [{ appIndex: ESCROW, name: TOMBSTONE_BOX }] })]),
      ).not.toThrow()
    })

    it.each<[string, () => algosdk.Transaction[], RegExp]>([
      [
        'a payment one µALGO short of the MBR read',
        () => [recordPay({ amount: 15_699n }), setCall()],
        /15699 µALGO to the escrow, not the tombstone’s 15700/,
      ],
      [
        'a payment one µALGO over it',
        () => [recordPay({ amount: 15_701n }), setCall()],
        /not the tombstone’s/,
      ],
      [
        'the payment from the card',
        () => [recordPay({ sender: CARD }), setCall()],
        /not from main/,
      ],
      [
        'the payment with a close-to',
        () => [recordPay({ closeRemainderTo: MAIN }), setCall()],
        /with a close-to/,
      ],
      ['the payment with a rekey', () => [recordPay({ rekeyTo: MAIN }), setCall()], /with a rekey/],
      [
        'a second payment to the escrow',
        () => [recordPay(), recordPay(), setCall()],
        /more than one record/,
      ],
      [
        'two records',
        () => [recordPay(), setCall(), recordPay(), setCall()],
        /more than one record/,
      ],
      [
        'the payment with no call after it',
        () => [recordPay(), rekeyCard()],
        /no setTombstone after/,
      ],
      ['the call with no payment', () => [setCall()], /without its payment directly before/],
      [
        'the call with the card’s rekey between it and its payment',
        () => [recordPay(), rekeyCard(), setCall()],
        /without its payment directly before/,
      ],
      [
        'the call sent by main',
        () => [recordPay(), setCall({ sender: MAIN })],
        /not sent by the tombstone key/,
      ],
      [
        'the call sent by the card',
        () => [recordPay(), setCall({ sender: CARD })],
        /not sent by the tombstone key/,
      ],
      [
        'the call to another app',
        () => [recordPay(), setCall({ appIndex: 1n })],
        /a call to app 1/,
      ],
      [
        'the call as an opt-in',
        () => [recordPay(), setCall({ onComplete: algosdk.OnApplicationComplete.OptInOC })],
        /on-completion/,
      ],
      [
        'the call with an argument more',
        () => [
          recordPay(),
          setCall({ appArgs: [SET_TOMBSTONE.getSelector(), new Uint8Array([1])] }),
        ],
        /argument besides its selector/,
      ],
      [
        'the call with a rekey',
        () => [recordPay(), setCall({ rekeyTo: MAIN })],
        /setTombstone with a rekey/,
      ],
      [
        'the call paying a fee',
        () => [recordPay(), setCall({ suggestedParams: { ...sp, fee: 1_000n } })],
        /paying a fee of 1000/,
      ],
      ['the call with no box', () => [recordPay(), setCall({ boxes: [] })], /its one box/],
      [
        'the call with another key’s box',
        () => [
          recordPay(),
          setCall({
            boxes: [{ appIndex: 0, name: Uint8Array.from([0x72, ...new Uint8Array(32).fill(9)]) }],
          }),
        ],
        /its one box/,
      ],
      [
        'the call with its box on another app',
        () => [recordPay(), setCall({ boxes: [{ appIndex: 1n, name: TOMBSTONE_BOX }] })],
        /its one box/,
      ],
      [
        'the call with two boxes',
        () => [
          recordPay(),
          setCall({
            boxes: [
              { appIndex: 0, name: TOMBSTONE_BOX },
              { appIndex: 0, name: TOMBSTONE_BOX },
            ],
          }),
        ],
        /its one box/,
      ],
      [
        'the call with another box after the empty references',
        () => [
          recordPay(),
          setCall({
            boxes: [
              ...withReadBudget([TOMBSTONE_BOX]),
              { appIndex: 0, name: Uint8Array.from([0x72, ...new Uint8Array(32).fill(9)]) },
            ],
          }),
        ],
        /its one box/,
      ],
      [
        'the call with an empty reference on another app',
        () => [
          recordPay(),
          setCall({
            boxes: [
              { appIndex: 0, name: TOMBSTONE_BOX },
              { appIndex: 1n, name: new Uint8Array() },
            ],
          }),
        ],
        /its one box/,
      ],
      [
        'the call with only empty references',
        () => [recordPay(), setCall({ boxes: withReadBudget() })],
        /its one box/,
      ],
      [
        'the call with an account reference',
        () => [recordPay(), setCall({ accounts: [OTHER] })],
        /more than its box/,
      ],
      [
        'the call with an app reference',
        () => [recordPay(), setCall({ foreignApps: [1n] })],
        /more than its box/,
      ],
      ['closeDeposit in a kill', () => [call()], /other than setTombstone in a kill/],
    ])('refuses %s', (_name, txns, why) => {
      expect(kill(txns())).toThrow(why)
    })

    it('refuses the record in a sweep', () => {
      expect(() => assertOwnAccounts('sweep', [setCall()], { ...own, maxFee: 10_000n })).toThrow(
        /setTombstone in a sweep/,
      )
      expect(() =>
        assertOwnAccounts('sweep', [recordPay(), setCall()], { ...own, maxFee: 10_000n }),
      ).toThrow(/a payment to the escrow in a sweep/)
    })
  })
})

describe('escrowMethods', () => {
  // The SDK's lookup, over a table of the test's own: it throws for a name
  // the table lacks, as the SDK's does.
  const table =
    (signatures: Record<string, string>) =>
    (name: string): algosdk.ABIMethod => {
      const signature = signatures[name]
      if (signature === undefined) throw new Error(`escrow: unknown method "${name}"`)
      return algosdk.ABIMethod.fromSignature(signature)
    }
  const full = {
    closeDeposit: 'closeDeposit()void',
    setTombstone: 'setTombstone(pay)void',
    hasTombstone: 'hasTombstone(address)bool',
    mbrForTombstone: 'mbrForTombstone()uint64',
  }

  it('takes the two methods the group check tells apart from the pinned SDK', () => {
    const m = escrowMethods()
    expect(m.closeDeposit.getSignature()).toBe('closeDeposit()void')
    expect(m.setTombstone.getSignature()).toBe('setTombstone(pay)void')
  })

  // The group the script checks before signing assumes these arguments: a
  // method that kept its name and changed them must stop the run too.
  it.each([
    ['setTombstone', 'setTombstone(pay,uint64)void'],
    ['hasTombstone', 'hasTombstone(address,uint64)bool'],
    ['mbrForTombstone', 'mbrForTombstone()uint32'],
    ['closeDeposit', 'closeDeposit(uint64)void'],
  ] as const)('stops when %s has another signature', (name, signature) => {
    const err = (() => {
      try {
        escrowMethods(table({ ...full, [name]: signature }))
      } catch (e) {
        return e
      }
    })()
    expect(err).toBeInstanceOf(Misuse)
    expect((err as Error).message).toContain(signature)
    expect((err as Error).message).toMatch(/was written for/)
  })

  // An SDK that predates the tombstone: a clear stop before anything is
  // read, not a failure mid-run.
  it.each(['setTombstone', 'hasTombstone', 'mbrForTombstone', 'closeDeposit'] as const)(
    'stops, naming the cause, when the SDK has no %s',
    (name) => {
      const { [name]: _gone, ...rest } = full
      const err = (() => {
        try {
          escrowMethods(table(rest))
        } catch (e) {
          return e
        }
      })()
      expect(err).toBeInstanceOf(Misuse)
      expect((err as Error).message).toMatch(new RegExp(`has no ${name}.*bump the pin`))
    },
  )
})

describe('planReport', () => {
  it('lists the kill and the sweep leg by leg, with what comes back and what it costs', () => {
    const r = planReport(snapshot())
    expect(r.refusal).toBeNull()
    expect(r.lines).toEqual([
      'kill:',
      "  main → escrow   0.015700 ALGO, locked there as the record (pays the group's fee, 0.003000 ALGO)",
      '  tombstone → escrow setTombstone: the record',
      '  card → card     0 ALGO, rekeyed to main: the app’s key stops working',
      'sweep, once the kill has landed:',
      "  main → main     0 ALGO (pays the group's fee, 0.005000 ALGO)",
      '  card → escrow   closeDeposit: the pool, 0.253100 ALGO, back to the card',
      '  card → main     0.499818 USDC, the USDC holding closed to main',
      '  card → main     every ALGO left, the account closed to main',
      'comes back: 0.499818 USDC and 0.734100 ALGO',
      'costs: 0.015700 ALGO locked in the escrow as the record, which never comes back, and 0.008000 ALGO in fees',
    ])
  })

  it('says so when a ticket holds the rest', () => {
    const card = { ...LIVE, usdc: 0n, escrowLocal: { algoBalance: 253_100n, openTickets: 1n } }
    const r = planReport(snapshot({ card }))
    expect(r.lines).toContain('sweep: nothing now; a ticket is open against the card’s pool')
  })

  it('reports an account short of ALGO, by how much', () => {
    const main = { ...MAIN_ACCOUNT, balance: 471_000n + 15_700n + 9_000n - 1n }
    expect(planReport(snapshot({ main })).refusal).toBe(
      'your account is short 0.000001 ALGO for the revoke',
    )
  })

  it('reports an account short of the fee for a sweep alone', () => {
    const card = { ...LIVE, authAddress: MAIN }
    const main = { ...MAIN_ACCOUNT, balance: 471_000n + 5_000n - 1n }
    expect(
      planReport(snapshot({ card, cardClass: 'killed', tombstone: WRITTEN, main })).refusal,
    ).toBe("your account is short 0.000001 ALGO for the sweep's fee")
  })

  it('says when there is nothing to send', () => {
    const empty = { ...LIVE, balance: 0n, usdc: null, escrowLocal: null, minBalance: 0n }
    const r = planReport(snapshot({ card: empty, cardClass: 'empty', tombstone: WRITTEN }))
    expect(r.lines.at(-1)).toBe('nothing to send')
  })
})

describe('micro', () => {
  it.each([
    [0n, '0.000000'],
    [1n, '0.000001'],
    [100_000n, '0.100000'],
    [1_008_901n, '1.008901'],
    [-5n, '-0.000005'],
  ])('writes %s as %s', (amount, text) => {
    expect(micro(amount)).toBe(text)
  })
})

describe('exitCodeFor', () => {
  const done: RevokeOutcome = { kind: 'done', state: 'off-empty', returned: { usdc: 0n, algo: 0n } }
  const refused: RevokeOutcome = { kind: 'refused', reason: 'main-usdc-not-opted-in' }

  it('is 0 for an outcome, and 4 for a refusal before anything confirmed', () => {
    expect(exitCodeFor({ outcome: done }, 2)).toBe(0)
    expect(exitCodeFor({ outcome: refused }, 0)).toBe(4)
  })

  // A refusal can follow a kill that landed (the sweep refused): exit 4 would
  // say nothing was sent.
  it('is 5 for a refusal after a group confirmed', () => {
    expect(exitCodeFor({ outcome: refused }, 1)).toBe(5)
  })

  it.each<[string, number, unknown]>([
    ['misuse', 1, new Misuse('x')],
    ['an unreadable chain', 2, new ConnectChainReadError('x')],
    ['a node behind', 2, new ReadBehindError(5n)],
    ['a group never signed', 3, new GroupNotSentError(new Error('x'))],
    ['a group refused', 3, new GroupRejectedError(400, 'x', [])],
    ['a group expired', 3, new GroupExpiredError([], 5n)],
    ['a group undecided', 3, new GroupUndecidedError([], 5n)],
    ['a group not shown', 3, new RevokeNotShownError()],
    ['a run past its send budget', 3, new RevokeSendBudgetError()],
  ])('is %s → %i before anything confirmed', (_n, code, error) => {
    expect(exitCodeFor({ error }, 0)).toBe(code)
  })

  it('is 5 for any error once a group confirmed, a read error included', () => {
    const read = new ConnectChainReadError('algod did not answer in time')
    expect(
      exitCodeFor({ error: new RevokeInterruptedError(read, { usdc: 0n, algo: 0n }, 1) }, 1),
    ).toBe(5)
    expect(exitCodeFor({ error: read }, 1)).toBe(5)
  })

  // The run's own word that a group confirmed stands even when the script's
  // count missed it: exit 3 would say the chain is as it was.
  it('is 5 for an interrupted run whatever the script counted', () => {
    const read = new ConnectChainReadError('algod did not answer in time')
    expect(
      exitCodeFor({ error: new RevokeInterruptedError(read, { usdc: 0n, algo: 0n }, 1) }, 0),
    ).toBe(5)
  })

  it('is null for a crash, which the script reports as one', () => {
    expect(exitCodeFor({ error: new Error('boom') }, 0)).toBeNull()
  })
})

describe('finalReadLines', () => {
  const card = (round: bigint): CardSnapshot => ({ ...LIVE, authAddress: MAIN, round })
  const tombstone = (round: bigint): TombstoneSnapshot => ({ ...WRITTEN, round })
  const noPause = async () => {}

  it('reads again until both accounts are at or past the last confirmed round', async () => {
    const rounds = [40n, 50n]
    let n = 0
    const lines = await finalReadLines(
      async () => {
        const round = rounds[Math.min(n++, rounds.length - 1)]
        return { card: card(round), tombstone: tombstone(round) }
      },
      50n,
      noPause,
    )
    expect(n).toBe(2)
    expect(lines[0]).toMatch(/^card now: .* round 50$/)
    expect(lines[1]).toBe('tombstone now: set, round 50')
  })

  it('reads again until the tombstone, too, is at or past it', async () => {
    let n = 0
    const lines = await finalReadLines(
      async () => ({ card: card(50n), tombstone: tombstone(n++ === 0 ? 40n : 50n) }),
      50n,
      noPause,
    )
    expect(n).toBe(2)
    expect(lines[1]).toBe('tombstone now: set, round 50')
  })

  it('reads again until the card, too, is at or past it', async () => {
    let n = 0
    const lines = await finalReadLines(
      async () => ({ card: card(n++ === 0 ? 40n : 50n), tombstone: tombstone(50n) }),
      50n,
      noPause,
    )
    expect(n).toBe(2)
    expect(lines[0]).toMatch(/^card now: .* round 50$/)
  })

  // A run that succeeded stays a success: the read after it only reports.
  it('never throws, and says the read failed', async () => {
    const lines = await finalReadLines(
      async () => {
        throw new ConnectChainReadError('algod did not answer in time')
      },
      50n,
      noPause,
    )
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^the read after the run failed/)
  })
})
