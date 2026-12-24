/*
 * Copyright (c) 2026. TxnLab Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

// Switches a ZeroSignal Connect app off from the account's recovery phrase
// alone: writes the revocation tombstone (an empty box in the escrow app,
// named by tombstoneBoxKey in @txnlab/zs-proto), takes the app's key off its
// card, and brings the card's money back to the account. The way back for
// cards the app cannot reach: those of an account recovered by phrase (/recover and
// /migrate mint a new root key, so they derive other cards), and test cards.
//
// WHAT IT PROVES. It runs the app's own revoke (src/connect/revoke.ts, through
// src/connect/revoke-deps.ts) on the real chain: the same plans, the same
// groups, the same send and confirmation, the same reads held to the rounds
// the groups landed in. Only the signing differs. Main signs as the worker's
// `sign` does (xhd-wallet-api, address key 0); the card and the tombstone key
// sign with keys derived as the worker derives them, and the tombstone's
// `setTombstone` call is first passed through the worker's own rule
// (src/connect/tombstone-rule.ts) on the real bytes. A real run is the check an
// empty-signature simulate cannot make: that algod takes a card leg signed by
// main as its auth-addr (`sgnr`), and the escrow a call signed by the
// tombstone key.
//
// WHAT IT DOES NOT PROVE. Nothing about the app's UI, the worker's message
// handling, or the device's list of apps (it never reads or writes one). A
// `--dry-run` simulates with empty signatures, so it proves the groups' shape,
// fees and order, not who may sign them; and its sweep is planned from a card
// as it would read once the kill has landed, not from a read.
//
// SAFETY. Every group is checked before anything signs it (assertOwnAccounts):
// each sender is the account, the card or the tombstone key derived from the
// phrase; each receiver and close-to is the account or the card, but for one
// payment from the account to the escrow of exactly the tombstone's price as
// read, directly before the tombstone's own `setTombstone` call; every rekey
// is to the account; and the only app called is the escrow, with
// `setTombstone` in the kill and `closeDeposit` in the sweep. Nothing is sent
// until you answer `y` on the terminal (or pass --yes); with no terminal and
// no --yes, nothing is sent.
//
// RUN IT:
//
//   pnpm run connect:revoke <origin> [--generation n] [--network mainnet|testnet]
//       [--algod <url>] [--escrow-app <id>] [--usdc <id>] [--dry-run] [--yes]
//
//   pnpm run connect:revoke --dry-run --main <addr> --card <addr> --tombstone <addr>
//       [--network …] [--algod …] [--escrow-app …] [--usdc …]
//
// The phrase is read from stdin and never printed: typed at a muted prompt on
// a terminal, or piped in. It never touches argv. The second form takes
// addresses in its place, so nothing can be signed: a simulate only.
//
// Defaults: mainnet, the SDK's preset algod and escrow app for the network,
// and the USDC id from the escrow app's global state. The escrow app is where
// the record is kept, so it must be the one the app was built for
// (VITE_ZS_ESCROW_APP_ID); --escrow-app names another. The escrow's methods
// come from the pinned SDK's ARC-56: one that predates the tombstone methods
// stops the script before it reads anything.
//
// Without --generation it walks generations from 0, prints each up to the live
// one, and acts on the one that has something to do; when more than one does,
// it lists them and asks for --generation. With it, it walks up to that
// generation and refuses one the walk would not act on: one past the live
// generation, or one with nothing to switch off. Writing either's tombstone
// would lock the record's ALGO (the escrow's mbrForTombstone, 15,700 µALGO
// today) for good on a record nobody needs, and a tombstone written past the
// live generation makes every later walk skip that generation.
//
// EXIT: 0 = an outcome was reached (done, finishing, exposed, nothing to do),
// a dry run finished, or the answer was no; 1 = misuse or a crash; 2 = the
// chain could not be read, and nothing was sent; 3 = a group failed or its
// fate is unknown, and nothing earlier in the run had confirmed (read the
// message: an undecided group may still land); 4 = the revoke was refused,
// and nothing was sent (short of ALGO, an account that cannot take the
// card's USDC, …);
// 5 = the run stopped, on an error or a refusal, after at least one of its
// groups confirmed: the chain has changed, and the output lists what landed.

import { ed25519 } from '@noble/curves/ed25519.js'
import { KeyContext, XHDWalletAPI } from '@algorandfoundation/xhd-wallet-api'
import { escrowMethod, resolveNetwork } from '@txnlab/zerosignal'
import { xhdRootFromPhrase } from '@txnlab/zerosignal/accounts/xhd'
import { APP_SPEC } from '@txnlab/zerosignal/escrow-client'
import { tombstoneBoxKey } from '@txnlab/zs-proto/escrow'
import algosdk from 'algosdk'
import { closeSync, openSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { ReadStream, WriteStream } from 'node:tty'
import { pathToFileURL } from 'node:url'

import { classifyCard } from '../src/connect/card-state'
import { genesisHashOf } from '../src/algorand/network'
import {
  ConnectChainReadError,
  readAccount,
  readCheckedParams,
  readTombstones,
  type CardSnapshot,
  type TombstoneReadContext,
  type TombstoneSnapshot,
} from '../src/connect/chain'
import { MAX_GENERATION_WALK } from '../src/connect/generation'
import { canonicalConnectOrigin } from '../src/connect/origin'
import {
  RevokeInterruptedError,
  RevokeNotShownError,
  RevokeSendBudgetError,
  rowStateOf,
  runRevoke,
  type RevokeOutcome,
} from '../src/connect/revoke'
import { revokeDeps, type RevokeCore, type RevokeGroupKind } from '../src/connect/revoke-deps'
import { ReadBehindError, readAtOrAfter, type FloorStorage } from '../src/connect/revoke-floor'
import { buildKillGroup, buildSweepGroup } from '../src/connect/revoke-group'
import {
  RevokeRefusedError,
  planKill,
  planSweep,
  revokeAlgoShortfall,
  type KillPlan,
  type RevokeRowState,
  type RevokeSnapshot,
  type SweepPlan,
} from '../src/connect/revoke-plan'
import { MAX_CONNECT_GENERATION, deriveConnectSeed } from '../src/connect/seed'
import {
  deriveConnectTombstonePublicKey,
  deriveConnectTombstoneSeed,
} from '../src/connect/tombstone'
import { tombstoneSetAllowed } from '../src/connect/tombstone-rule'
import {
  GroupExpiredError,
  GroupNotSentError,
  GroupRejectedError,
  GroupUndecidedError,
} from '../src/connect/send-group'
import { normalisePhrase, readPhrase } from './connect-note-inspect'

type ScriptNetwork = 'mainnet' | 'testnet'

export interface RevokeArgs {
  /** Canonical; null only in address-only mode. */
  origin: string | null
  generation: number | null
  network: ScriptNetwork
  algod: string | null
  escrowAppId: bigint | null
  usdcAssetId: bigint | null
  dryRun: boolean
  yes: boolean
  /** Address-only mode: no phrase, a simulate only. */
  addresses: { main: string; card: string; tombstone: string } | null
}

export const USAGE = [
  'usage: pnpm run connect:revoke <origin> [--generation n] [--network mainnet|testnet]',
  '           [--algod <url>] [--escrow-app <id>] [--usdc <id>] [--dry-run] [--yes]',
  '       pnpm run connect:revoke --dry-run --main <addr> --card <addr> --tombstone <addr> [...]',
  '       the 24-word recovery phrase is read from stdin, never printed',
].join('\n')

function positiveId(raw: string | undefined, flag: string): bigint {
  if (raw === undefined || !/^[1-9][0-9]{0,19}$/.test(raw)) {
    throw new Error(`${flag} takes a positive integer id`)
  }
  return BigInt(raw)
}

/** The command line, or a throw whose message says what is wrong. */
export function parseArgs(argv: readonly string[]): RevokeArgs {
  const args: RevokeArgs = {
    origin: null,
    generation: null,
    network: 'mainnet',
    algod: null,
    escrowAppId: null,
    usdcAssetId: null,
    dryRun: false,
    yes: false,
    addresses: null,
  }
  const addresses: Partial<Record<'main' | 'card' | 'tombstone', string>> = {}
  let originRaw: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = () => {
      const v = argv[++i]
      if (v === undefined || v.startsWith('--')) throw new Error(`${arg} needs a value`)
      return v
    }
    switch (arg) {
      case '--generation': {
        const raw = value()
        if (!/^(0|[1-9][0-9]{0,9})$/.test(raw) || Number(raw) > MAX_CONNECT_GENERATION) {
          throw new Error('--generation takes a whole number')
        }
        args.generation = Number(raw)
        break
      }
      case '--network': {
        const raw = value()
        if (raw !== 'mainnet' && raw !== 'testnet') {
          throw new Error('--network is mainnet or testnet')
        }
        args.network = raw
        break
      }
      case '--algod': {
        const raw = value()
        let url: URL
        try {
          url = new URL(raw)
        } catch {
          throw new Error('--algod takes a URL')
        }
        if (url.protocol !== 'https:' && url.protocol !== 'http:') {
          throw new Error('--algod takes an http(s) URL')
        }
        args.algod = raw.replace(/\/+$/, '')
        break
      }
      case '--escrow-app':
        args.escrowAppId = positiveId(value(), arg)
        break
      case '--usdc':
        args.usdcAssetId = positiveId(value(), arg)
        break
      case '--dry-run':
        args.dryRun = true
        break
      case '--yes':
        args.yes = true
        break
      case '--main':
      case '--card':
      case '--tombstone': {
        const raw = value()
        if (!algosdk.isValidAddress(raw)) throw new Error(`${arg} takes an Algorand address`)
        addresses[arg.slice(2) as 'main' | 'card' | 'tombstone'] = raw
        break
      }
      default:
        if (arg.startsWith('--')) throw new Error(`unknown flag ${arg}`)
        if (originRaw !== undefined)
          throw new Error(`one origin only (got ${originRaw} and ${arg})`)
        originRaw = arg
    }
  }

  const named = Object.keys(addresses).length
  if (named > 0) {
    if (named !== 3) throw new Error('--main, --card and --tombstone go together')
    if (!args.dryRun) throw new Error('addresses alone can only simulate: add --dry-run')
    if (args.generation !== null) throw new Error('--generation needs the phrase, not addresses')
    const { main, card, tombstone } = addresses as Record<'main' | 'card' | 'tombstone', string>
    if (new Set([main, card, tombstone]).size !== 3) {
      throw new Error('--main, --card and --tombstone must be three different accounts')
    }
    args.addresses = { main, card, tombstone }
  }
  if (originRaw !== undefined) {
    const canonical = canonicalConnectOrigin(originRaw)
    if (canonical === null) {
      throw new Error(`${originRaw} is not an origin (scheme and host, no path)`)
    }
    args.origin = canonical
  } else if (args.addresses === null) {
    throw new Error('name the app’s origin')
  }
  return args
}

/** One generation of the walk, as read. */
export interface GenerationRow {
  generation: number
  card: string
  tombstone: string
  state: RevokeRowState
  /** The revoke would send something for it now. */
  actionable: boolean
}

/**
 * Whether a revoke has anything to send for a snapshot. An unused card under
 * an unwritten tombstone has nothing to switch off; writing its tombstone
 * would only lock the record's ALGO for good and move the app to a new
 * generation.
 */
export function actionable(
  state: RevokeRowState,
  kill: KillPlan,
  sweep: SweepPlan | null,
): boolean {
  if (state === 'hidden') return false
  return kill.legs.length > 0 || (sweep !== null && sweep.legs.length > 0)
}

export type Selection =
  { kind: 'one'; row: GenerationRow } | { kind: 'none' } | { kind: 'many'; rows: GenerationRow[] }

export function selectGeneration(rows: readonly GenerationRow[]): Selection {
  const todo = rows.filter((r) => r.actionable)
  if (todo.length === 0) return { kind: 'none' }
  if (todo.length === 1) return { kind: 'one', row: todo[0] }
  return { kind: 'many', rows: todo }
}

/**
 * Why an explicit `--generation` must not be acted on, or null. `walked` is
 * the walk from generation 0 up to it, stopped at the first unwritten
 * tombstone as the plain walk stops: a generation it never reached is past
 * the live one. `tombstoneMbr` is what writing a tombstone locks, as the walk
 * read it from the escrow.
 */
export function explicitGenerationRefusal(
  generation: number,
  walked: readonly GenerationRow[],
  tombstoneMbr: bigint,
): string | null {
  const row = walked.find((r) => r.generation === generation)
  if (row === undefined) {
    const live = walked.at(-1)?.generation
    return `generation ${generation} is past the live one${live === undefined ? '' : ` (${live})`}: writing its tombstone would lock ${algo(tombstoneMbr)} for good on a record nobody needs, and make later walks skip it`
  }
  if (!row.actionable) {
    return `generation ${generation} has nothing to switch off: writing its tombstone would only lock ${algo(tombstoneMbr)} for good`
  }
  return null
}

export function generationLine(row: GenerationRow): string {
  const mark = row.actionable ? '*' : ' '
  return `${mark} generation ${String(row.generation).padEnd(3)} card ${row.card}  state ${row.state}`
}

/** The most a revoke group pays in fees: a minimum fee per leg, and one more
 * for closeDeposit's inner payment. */
export function groupFeeBound(transactions: number, minFee: bigint): bigint {
  return BigInt(transactions + 1) * minFee
}

/**
 * The two escrow methods whose calls the group check (assertOwnAccounts)
 * tells apart by selector. The SDK's builders make the calls themselves.
 */
export interface ScriptEscrowMethods {
  closeDeposit: algosdk.ABIMethod
  setTombstone: algosdk.ABIMethod
}

/**
 * Those methods from `lookup` (the pinned SDK's own table), or a throw that
 * names the one missing or changed. Looked up before anything is read, so a
 * pin that lacks one stops the run before it starts, not part-way through.
 * Each must have the whole signature the run was written for: the group this
 * script checks before signing assumes those arguments.
 */
export function escrowMethods(
  lookup: (name: string) => algosdk.ABIMethod = escrowMethod,
): ScriptEscrowMethods {
  const find = (signature: string) => {
    const name = signature.slice(0, signature.indexOf('('))
    let method: algosdk.ABIMethod
    try {
      method = lookup(name)
    } catch {
      throw new Misuse(
        `this @txnlab/zerosignal's escrow has no ${name}: it predates the tombstone methods, so bump the pin to a release that has them`,
      )
    }
    if (method.getSignature() !== signature) {
      throw new Misuse(
        `this @txnlab/zerosignal's escrow has ${method.getSignature()}, and this script was written for ${signature}`,
      )
    }
    return method
  }
  // The reads' own methods are the SDK's to call; checked here all the same,
  // so a pin that lacks or changed one stops the run before its first read.
  find('hasTombstone(address)bool')
  find('mbrForTombstone()uint64')
  return {
    closeDeposit: find('closeDeposit()void'),
    setTombstone: find('setTombstone(pay)void'),
  }
}

const sameBytes = (a: Uint8Array | undefined, b: Uint8Array) =>
  a !== undefined && a.length === b.length && a.every((x, i) => x === b[i])

/**
 * Throws unless the group is one this phrase may sign:
 *
 * - every sender is main, the card or the tombstone key, and the tombstone key
 *   sends only its `setTombstone` call;
 * - every receiver and close-to is main or the card (the card pays only main
 *   or itself, and closes only to main), every rekey is to main, and nothing
 *   is clawed back;
 * - the one exception is the record's payment: in a kill, exactly one payment
 *   from main to the escrow's application address, of exactly `tombstoneMbr`,
 *   with no close-to or rekey, directly before exactly one `setTombstone` call
 *   (the escrow, NoOp, that selector as its only arg, sent by the tombstone
 *   key, the box `r` + that key as the only thing it names, no rekey, a fee of
 *   0). No other payment may reach the application address;
 * - the only other app call is the escrow's closeDeposit as a CloseOut (a
 *   ClearState would forfeit the pool), and only in a sweep;
 * - no fee, nor all of them, passes `maxFee`.
 *
 * The builders already fix these; this is the check that they did, on the very
 * group about to be signed.
 */
export function assertOwnAccounts(
  kind: RevokeGroupKind,
  txns: readonly algosdk.Transaction[],
  own: {
    main: string
    card: string
    tombstone: string
    escrowAppId: bigint
    /** The escrow's closeDeposit selector. */
    closeDepositSelector: Uint8Array
    /** The escrow's setTombstone selector. */
    setTombstoneSelector: Uint8Array
    /** µALGO the record's payment must be: the escrow's mbrForTombstone, as read. */
    tombstoneMbr: bigint
    /** µALGO: no fee may pass it, nor may the fees together. */
    maxFee: bigint
  },
): void {
  const escrowAddress = algosdk.getApplicationAddress(own.escrowAppId).toString()
  const check = (what: string, address: algosdk.Address | undefined, allowed: Set<string>) => {
    if (address === undefined) return
    const a = address.toString()
    // algosdk leaves an unset address as the zero address.
    if (a === algosdk.ALGORAND_ZERO_ADDRESS_STRING && what !== 'sender' && what !== 'receiver') {
      return
    }
    if (!allowed.has(a)) throw new Error(`refusing to sign: ${what} ${a} is not this account’s`)
  }
  const unset = (address: algosdk.Address | undefined) =>
    address === undefined || address.toString() === algosdk.ALGORAND_ZERO_ADDRESS_STRING
  const senders = new Set([own.main, own.card, own.tombstone])
  const mainOnly = new Set([own.main])
  const mainOrCard = new Set([own.main, own.card])
  const tombstoneBox = tombstoneBoxKey(own.tombstone)

  // Whether `txn` is the record's payment; throws for a payment to the escrow
  // that is not exactly it.
  const isRecordPayment = (txn: algosdk.Transaction): boolean => {
    if (txn.type !== algosdk.TransactionType.pay) return false
    if (txn.payment?.receiver.toString() !== escrowAddress) return false
    if (kind !== 'kill') throw new Error('refusing to sign: a payment to the escrow in a sweep')
    if (txn.sender.toString() !== own.main) {
      throw new Error('refusing to sign: a payment to the escrow not from main')
    }
    if (txn.payment.amount !== own.tombstoneMbr) {
      throw new Error(
        `refusing to sign: ${txn.payment.amount} µALGO to the escrow, not the tombstone’s ${own.tombstoneMbr}`,
      )
    }
    if (!unset(txn.payment.closeRemainderTo)) {
      throw new Error('refusing to sign: a payment to the escrow with a close-to')
    }
    if (!unset(txn.rekeyTo))
      throw new Error('refusing to sign: a payment to the escrow with a rekey')
    return true
  }

  // Throws unless `txn` is the tombstone's own setTombstone call.
  const assertSetTombstone = (txn: algosdk.Transaction) => {
    const call = txn.applicationCall!
    if (kind !== 'kill') throw new Error('refusing to sign: setTombstone in a sweep')
    if (txn.sender.toString() !== own.tombstone) {
      throw new Error('refusing to sign: setTombstone not sent by the tombstone key')
    }
    if (call.onComplete !== algosdk.OnApplicationComplete.NoOpOC) {
      throw new Error(`refusing to sign: setTombstone with on-completion ${call.onComplete}`)
    }
    if (call.appArgs.length !== 1) {
      throw new Error('refusing to sign: setTombstone with an argument besides its selector')
    }
    if (!unset(txn.rekeyTo)) throw new Error('refusing to sign: setTombstone with a rekey')
    if (txn.fee !== 0n) throw new Error(`refusing to sign: setTombstone paying a fee of ${txn.fee}`)
    // The references after the box are the SDK's read budget: they may be there
    // only while they name nothing.
    const [box, ...budget] = call.boxes
    if (
      box === undefined ||
      (box.appIndex !== 0n && box.appIndex !== own.escrowAppId) ||
      !sameBytes(box.name, tombstoneBox) ||
      budget.some((ref) => ref.appIndex !== 0n || ref.name.length > 0)
    ) {
      throw new Error('refusing to sign: setTombstone without its one box, r and the key')
    }
    if (
      call.accounts.length > 0 ||
      call.foreignApps.length > 0 ||
      call.foreignAssets.length > 0 ||
      call.access.length > 0 ||
      call.approvalProgram.length > 0 ||
      call.clearProgram.length > 0
    ) {
      throw new Error('refusing to sign: setTombstone carrying more than its box')
    }
  }

  let fees = 0n
  let recordPayments = 0
  let setTombstones = 0
  txns.forEach((txn, index) => {
    check('sender', txn.sender, senders)
    check('rekey', txn.rekeyTo, mainOnly)
    if (txn.fee > own.maxFee) throw new Error(`refusing to sign: a fee of ${txn.fee} µALGO`)
    fees += txn.fee
    const sender = txn.sender.toString()
    if (sender === own.tombstone && txn.type !== algosdk.TransactionType.appl) {
      throw new Error(`refusing to sign: a ${txn.type} transaction from the tombstone key`)
    }
    switch (txn.type) {
      case algosdk.TransactionType.pay:
        if (isRecordPayment(txn)) {
          recordPayments++
          break
        }
        check('receiver', txn.payment?.receiver, mainOrCard)
        check('close-to', txn.payment?.closeRemainderTo, mainOnly)
        break
      case algosdk.TransactionType.axfer:
        check('receiver', txn.assetTransfer?.receiver, mainOrCard)
        check('close-to', txn.assetTransfer?.closeRemainderTo, mainOnly)
        check('clawback from', txn.assetTransfer?.assetSender, new Set())
        break
      case algosdk.TransactionType.appl: {
        const call = txn.applicationCall
        if (call?.appIndex !== own.escrowAppId) {
          throw new Error(`refusing to sign: a call to app ${call?.appIndex}`)
        }
        const selector = call.appArgs[0]
        if (sameBytes(selector, own.setTombstoneSelector)) {
          assertSetTombstone(txn)
          // The payment is the call's ABI transaction argument: the one
          // directly before it.
          const before = txns[index - 1]
          if (before === undefined || !isRecordPayment(before)) {
            throw new Error('refusing to sign: setTombstone without its payment directly before it')
          }
          setTombstones++
          break
        }
        if (sender === own.tombstone) {
          throw new Error('refusing to sign: the tombstone key calling something else')
        }
        if (kind !== 'sweep') {
          throw new Error('refusing to sign: an escrow call other than setTombstone in a kill')
        }
        if (call.onComplete !== algosdk.OnApplicationComplete.CloseOutOC) {
          throw new Error(`refusing to sign: an escrow call with on-completion ${call.onComplete}`)
        }
        if (call.appArgs.length !== 1 || !sameBytes(selector, own.closeDepositSelector)) {
          throw new Error('refusing to sign: an escrow call other than closeDeposit')
        }
        break
      }
      default:
        throw new Error(`refusing to sign: a ${txn.type} transaction`)
    }
  })
  if (recordPayments > 1 || setTombstones > 1) {
    throw new Error('refusing to sign: more than one record in a group')
  }
  if (recordPayments !== setTombstones) {
    throw new Error('refusing to sign: a payment to the escrow with no setTombstone after it')
  }
  if (fees > own.maxFee) throw new Error(`refusing to sign: fees of ${fees} µALGO in all`)
}

/** µ-units (6 decimals) as a decimal. */
export function micro(amount: bigint): string {
  const sign = amount < 0n ? '-' : ''
  const abs = amount < 0n ? -amount : amount
  return `${sign}${abs / 1_000_000n}.${(abs % 1_000_000n).toString().padStart(6, '0')}`
}

const algo = (amount: bigint) => `${micro(amount)} ALGO`
const usdc = (amount: bigint) => `${micro(amount)} USDC`

/** The kill's legs, one line each, sender first. */
export function killLines(plan: KillPlan): string[] {
  return plan.legs.map((leg, i) => {
    const fee = i === 0 ? ` (pays the group's fee, ${algo(plan.fee)})` : ''
    switch (leg.kind) {
      case 'pay-tombstone':
        return `main → escrow   ${algo(leg.amount)}, locked there as the record${fee}`
      case 'set-tombstone':
        return 'tombstone → escrow setTombstone: the record'
      case 'main-fee':
        return `main → main     0 ALGO${fee}`
      case 'rekey-card':
        return 'card → card     0 ALGO, rekeyed to main: the app’s key stops working'
    }
  })
}

/** The sweep's legs, one line each. */
export function sweepLines(plan: SweepPlan, s: Pick<RevokeSnapshot, 'card'>): string[] {
  return plan.legs.map((leg, i) => {
    const fee = i === 0 ? ` (pays the group's fee, ${algo(plan.fee)})` : ''
    switch (leg.kind) {
      case 'main-fee':
        return `main → main     0 ALGO${fee}`
      case 'close-deposit':
        return `card → escrow   closeDeposit: the pool, ${algo(s.card.escrowLocal?.algoBalance ?? 0n)}, back to the card`
      case 'close-usdc':
        return `card → main     ${usdc(s.card.usdc ?? 0n)}, the USDC holding closed to main`
      case 'send-usdc':
        return `card → main     ${usdc(leg.amount)}`
      case 'close-algo':
        return 'card → main     every ALGO left, the account closed to main'
      case 'send-algo':
        return `card → main     ${algo(leg.amount)}`
    }
  })
}

/**
 * The snapshot as it would read once the kill has landed: the tombstone
 * written, and a live card held by main. For a dry run's sweep and the plan
 * printed before a real one; the real sweep is planned from a read.
 */
export function afterKill(s: RevokeSnapshot): RevokeSnapshot {
  const main = s.main.address
  const tombstone = { ...s.tombstone, revoked: true }
  const card = s.cardClass === 'live' ? { ...s.card, authAddress: main } : s.card
  return { ...s, tombstone, card, cardClass: classifyCard(card, main) }
}

export interface PlanReport {
  lines: string[]
  /** Why the revoke would refuse, or null. */
  refusal: string | null
  kill: KillPlan
  sweep: SweepPlan | null
}

/** What a revoke of `s` would do, for the screen, before anything is signed. */
export function planReport(s: RevokeSnapshot): PlanReport {
  const lines: string[] = []
  const kill = planKill(s, { cardLeg: true })
  const after = kill.legs.length > 0 ? afterKill(s) : s
  let sweep: SweepPlan | null = null
  let refusal: string | null = null
  try {
    sweep = planSweep(after)
  } catch (err) {
    if (!(err instanceof RevokeRefusedError)) throw err
    refusal = err.message
  }
  if (kill.legs.length > 0) {
    lines.push('kill:', ...killLines(kill).map((l) => `  ${l}`))
    const short = revokeAlgoShortfall(s.main, kill, s.minFee)
    if (short > 0n) refusal ??= `your account is short ${algo(short)} for the revoke`
  } else if (sweep !== null && sweep.legs.length > 0) {
    // As runRevoke judges a run that only sweeps.
    const needed = s.main.minBalance + sweep.fee
    if (s.main.balance < needed) {
      refusal ??= `your account is short ${algo(needed - s.main.balance)} for the sweep's fee`
    }
  }
  if (sweep !== null && sweep.legs.length > 0) {
    lines.push(
      kill.legs.length > 0 ? 'sweep, once the kill has landed:' : 'sweep:',
      ...sweepLines(sweep, after).map((l) => `  ${l}`),
    )
  } else if (sweep?.waitingOnTickets) {
    lines.push('sweep: nothing now; a ticket is open against the card’s pool')
  }
  const back = sweep === null ? { usdc: 0n, algo: 0n } : { usdc: sweep.usdc, algo: sweep.algo }
  lines.push(`comes back: ${usdc(back.usdc)} and ${algo(back.algo)}`)
  const record = kill.legs[0]?.kind === 'pay-tombstone' ? kill.legs[0].amount : 0n
  const fees = kill.fee + (sweep?.fee ?? 0n)
  lines.push(
    `costs: ${algo(record)} locked in the escrow as the record, which never comes back, and ${algo(fees)} in fees`,
  )
  if (kill.legs.length === 0 && (sweep === null || sweep.legs.length === 0)) {
    lines.push('nothing to send')
  }
  return { lines, refusal, kill, sweep }
}

/** One group simulated with empty signatures: algod's failure message, or null. */
async function simulate(
  algod: algosdk.Algodv2,
  txns: algosdk.Transaction[],
): Promise<string | null> {
  const response = await algod
    .simulateTransactions(
      new algosdk.modelsv2.SimulateRequest({
        txnGroups: [
          new algosdk.modelsv2.SimulateRequestTransactionGroup({
            txns: txns.map((txn) => new algosdk.SignedTransaction({ txn })),
          }),
        ],
        allowEmptySignatures: true,
      }),
    )
    .do()
  return response.txnGroups[0].failureMessage ?? null
}

/** The USDC id the escrow app is configured with, from its global state. */
async function readUsdcAssetId(algod: algosdk.Algodv2, escrowAppId: bigint): Promise<bigint> {
  const app = await algod.getApplicationByID(escrowAppId).do()
  const key = APP_SPEC.state.keys.global.usdcAssetId.key
  const entry = app.params?.globalState?.find(
    (kv) => Buffer.from(kv.key).toString('base64') === key,
  )
  const id = entry?.value.uint
  if (typeof id !== 'bigint' || id === 0n) {
    throw new ConnectChainReadError(`escrow app ${escrowAppId} names no USDC asset`)
  }
  return id
}

/** What a run that threw says about it, on stderr. */
function reportError(err: unknown, confirmed: number): void {
  if (err instanceof Misuse) {
    console.error(err.message)
    return
  }
  const cause = err instanceof RevokeInterruptedError ? err.cause : err
  if (confirmed > 0) {
    console.error(
      `stopped after ${confirmed} group(s) confirmed, listed above: the chain has changed; run again to see where it stands`,
    )
  }
  if (err instanceof RevokeInterruptedError) {
    const back = err.returned
    if (back.usdc > 0n || back.algo > 0n) {
      console.error(`  came back before it stopped: ${usdc(back.usdc)} and ${algo(back.algo)}`)
    }
  }
  if (cause instanceof ConnectChainReadError || cause instanceof ReadBehindError) {
    console.error(`could not read the chain: ${cause.message}`)
  } else if (cause instanceof Error) {
    console.error(`${cause.name}: ${cause.message}`)
    if (cause.cause !== undefined) console.error('  cause:', cause.cause)
  } else {
    console.error(String(cause))
  }
  if (cause instanceof GroupUndecidedError) {
    console.error(`  it may still land; read nothing from before round ${cause.lastValid}`)
  }
}

/**
 * The command line or the phrase was wrong, or the pinned SDK lacks a method
 * the run needs: exit 1, nothing read or sent.
 */
export class Misuse extends Error {}

/** The run's outcome, or what it threw, as the exit code the header lists; null for a crash. */
export function exitCodeFor(
  end: { outcome: RevokeOutcome } | { error: unknown },
  confirmed: number,
): number | null {
  if ('outcome' in end) {
    if (end.outcome.kind !== 'refused') return 0
    return confirmed > 0 ? 5 : 4
  }
  const err = end.error
  if (err instanceof Misuse) return 1
  if (err instanceof RevokeInterruptedError || confirmed > 0) return 5
  if (
    err instanceof GroupNotSentError ||
    err instanceof GroupRejectedError ||
    err instanceof GroupExpiredError ||
    err instanceof GroupUndecidedError ||
    err instanceof RevokeNotShownError ||
    err instanceof RevokeSendBudgetError
  ) {
    return 3
  }
  if (err instanceof ConnectChainReadError || err instanceof ReadBehindError) return 2
  return null
}

/**
 * The card and tombstone as they read once the run is over, at or past the
 * last round a group of it confirmed in. Never throws: a run that succeeded is
 * not made a failure by a read after it.
 */
export async function finalReadLines(
  read: () => Promise<{ card: CardSnapshot; tombstone: TombstoneSnapshot }>,
  minRound: bigint,
  pause: (ms: number) => Promise<void>,
): Promise<string[]> {
  try {
    const { card, tombstone } = await readAtOrAfter(
      read,
      (r) => [r.card.round, r.tombstone.round],
      minRound,
      pause,
    )
    return [
      `card now:      auth ${card.authAddress ?? 'itself'}, ${algo(card.balance)}, ${card.usdc === null ? 'no USDC holding' : usdc(card.usdc)}, round ${card.round}`,
      `tombstone now: ${tombstone.revoked ? 'set' : 'not set'}, round ${tombstone.round}`,
    ]
  } catch (err) {
    return [
      `the read after the run failed, so this does not show the result; the outcome above stands: ${err instanceof Error ? err.message : String(err)}`,
    ]
  }
}

function memoryStorage(): FloorStorage {
  const data = new Map<string, string>()
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) }
}

/** A line read from the terminal itself, never stdin (a pipe may hold the phrase). */
async function askOnTerminal(question: string): Promise<string | null> {
  let inFd: number
  let outFd: number
  try {
    inFd = openSync('/dev/tty', 'r')
    outFd = openSync('/dev/tty', 'w')
  } catch {
    return null
  }
  const input = new ReadStream(inFd)
  const output = new WriteStream(outFd)
  const rl = createInterface({ input, output })
  try {
    return await rl.question(question)
  } finally {
    rl.close()
    input.destroy()
    output.destroy()
    for (const fd of [inFd, outFd]) {
      try {
        closeSync(fd)
      } catch {
        // Already closed with its stream.
      }
    }
  }
}

interface Keys {
  main: { address: string; publicKey: Uint8Array }
  /** Per generation: the card's and tombstone's public keys. */
  derive(generation: number): { card: Uint8Array; tombstone: Uint8Array }
  signers(generation: number): RevokeCore['signers']
  wipe(): void
}

function phraseKeys(
  rootKey: Uint8Array,
  publicKey: Uint8Array,
  origin: string,
  rule: { escrowAppId: bigint; genesisHash: Uint8Array | null },
): Keys {
  const wallet = new XHDWalletAPI()
  const seeds: Uint8Array[] = []
  return {
    main: { address: algosdk.encodeAddress(publicKey), publicKey },
    derive(generation) {
      const seed = deriveConnectSeed(rootKey, origin, generation)
      try {
        return {
          card: ed25519.getPublicKey(seed),
          tombstone: deriveConnectTombstonePublicKey(rootKey, origin, generation),
        }
      } finally {
        seed.fill(0)
      }
    },
    signers(generation) {
      const cardSeed = deriveConnectSeed(rootKey, origin, generation)
      const tombstoneSeed = deriveConnectTombstoneSeed(rootKey, origin, generation)
      seeds.push(cardSeed, tombstoneSeed)
      const tombstonePublicKey = ed25519.getPublicKey(tombstoneSeed)
      return {
        // As the worker's `sign` does.
        main: { sign: (m) => wallet.signAlgoTransaction(rootKey, KeyContext.Address, 0, 0, m) },
        card: { sign: async (m) => ed25519.sign(m, cardSeed) },
        tombstone: {
          sign: async (m) => {
            // The worker's rule, on the very bytes, with the escrow and the
            // genesis the worker would hold: a call it would refuse is a call
            // the app could never send.
            if (!tombstoneSetAllowed(m, tombstonePublicKey, rule.escrowAppId, rule.genesisHash)) {
              throw new Error('the tombstone rule refuses this transaction')
            }
            return ed25519.sign(m, tombstoneSeed)
          },
        },
      }
    },
    wipe() {
      for (const seed of seeds) seed.fill(0)
    },
  }
}

async function run(): Promise<number> {
  let args: RevokeArgs
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    console.error(USAGE)
    return 1
  }

  const preset = resolveNetwork({ network: args.network })
  const endpoint = args.algod ?? preset.algodEndpoint
  const escrowAppId = args.escrowAppId ?? preset.escrowAppId
  const algod = new algosdk.Algodv2('', endpoint, '')
  console.log(`network:   ${args.network} (${endpoint}), escrow app ${escrowAppId}`)
  // The record is a box in this one app, and the app reads only the escrow
  // its build names. Written anywhere else, the tombstone switches nothing
  // off there, while the sweep still closes the card and hands its address
  // back to the app's key.
  console.log(
    `record:    kept in escrow app ${escrowAppId}; it must be the app's VITE_ZS_ESCROW_APP_ID, or the app will not see the switch-off`,
  )

  let rootKey: Uint8Array | undefined
  let keys: Keys | null = null
  // Groups of this run that confirmed, and the last round one did: once one
  // has, no exit code may say nothing was sent.
  let confirmed = 0
  let lastConfirmed = 0n
  try {
    // Before anything is read: without these the run can do nothing.
    const methods = escrowMethods()
    const closeDepositSelector = methods.closeDeposit.getSelector()
    const setTombstoneSelector = methods.setTombstone.getSelector()
    const usdcAssetId = args.usdcAssetId ?? (await readUsdcAssetId(algod, escrowAppId))
    console.log(`usdc:      ${usdcAssetId}`)
    const ids = { usdcAssetId, escrowAppId }
    const storage = memoryStorage()
    // What the session worker holds for its rule: this build's escrow and the
    // network's genesis, never the transaction's own.
    const rule = { escrowAppId, genesisHash: genesisHashOf(args.network) }

    if (args.addresses === null) {
      const words = normalisePhrase(await readPhrase())
      if (words.length !== 24)
        throw new Misuse(`the recovery phrase must be 24 words (got ${words.length})`)
      let publicKey: Uint8Array
      try {
        ;({ rootKey, publicKey } = await xhdRootFromPhrase(words.join(' ')))
      } catch {
        throw new Misuse('that is not a valid recovery phrase')
      }
      keys = phraseKeys(rootKey, publicKey, args.origin!, rule)
    }

    const mainAddress = keys?.main.address ?? args.addresses!.main
    // Set from the read the plan is printed from, before anything can sign.
    let minFee: bigint | null = null
    let tombstoneMbr: bigint | null = null
    const coreFor = (generation: number | null, signers?: RevokeCore['signers']): RevokeCore => {
      const derived =
        keys !== null && generation !== null
          ? keys.derive(generation)
          : {
              card: algosdk.decodeAddress(args.addresses!.card).publicKey,
              tombstone: algosdk.decodeAddress(args.addresses!.tombstone).publicKey,
            }
      const card = algosdk.encodeAddress(derived.card)
      const tombstone = algosdk.encodeAddress(derived.tombstone)
      const refuse = async () => {
        throw new Error('nothing can be signed in this run')
      }
      return {
        network: args.network,
        mainAddress,
        cardAddress: card,
        // Already a client that sends each request once (./send-group).
        algod: () => algod,
        sendAlgod: () => algod,
        ids: async () => ids,
        // The keys come from the phrase, not a session another tab can change.
        checkAccount: async () => {},
        keys: async () => derived,
        signers: signers ?? {
          main: { sign: refuse },
          card: { sign: refuse },
          tombstone: { sign: refuse },
        },
        storage,
        inspect: (kind, txns) => {
          if (minFee === null || tombstoneMbr === null) {
            throw new Error('refusing to sign: the plan shown was not read')
          }
          assertOwnAccounts(kind, txns, {
            main: mainAddress,
            card,
            tombstone,
            escrowAppId,
            closeDepositSelector,
            setTombstoneSelector,
            tombstoneMbr,
            maxFee: groupFeeBound(txns.length, minFee),
          })
          console.log(
            `  ${kind} group checked: ${txns.length} transactions, every account this phrase’s`,
          )
        },
        onConfirmed: (kind, result) => {
          confirmed++
          if (result.confirmedRound > lastConfirmed) lastConfirmed = result.confirmedRound
          console.log(`  ${kind} confirmed in round ${result.confirmedRound}`)
          for (const id of result.txIds) console.log(`    ${id}`)
        },
      }
    }

    // Which generation. An explicit one is walked up to as well, and held to
    // what the walk would act on.
    let generation: number | null = args.generation
    if (keys !== null) {
      const rows: GenerationRow[] = []
      // What a tombstone locks, as the walk read it; the walk reads at least
      // generation 0, so it is always set before it is used.
      let walkMbr = 0n
      for (let g = 0; g < MAX_GENERATION_WALK && (generation === null || g <= generation); g++) {
        const s = await revokeDeps(coreFor(g)).readSnapshot(0n)
        const report = planReport(s)
        const state = rowStateOf(s)
        const row: GenerationRow = {
          generation: g,
          card: s.card.address,
          tombstone: s.tombstone.address,
          state,
          actionable: actionable(state, report.kill, report.sweep),
        }
        rows.push(row)
        walkMbr = s.tombstoneMbr
        console.log(generationLine(row))
        if (!s.tombstone.revoked) break
      }
      if (generation !== null) {
        const refusal = explicitGenerationRefusal(generation, rows, walkMbr)
        if (refusal !== null) throw new Misuse(`not acting on it: ${refusal}`)
      } else {
        const pick = selectGeneration(rows)
        if (pick.kind === 'none') {
          console.log('nothing to switch off for this origin')
          return 0
        }
        if (pick.kind === 'many') {
          console.error(
            `more than one generation has something to do (${pick.rows.map((r) => r.generation).join(', ')}): pass --generation`,
          )
          return 1
        }
        generation = pick.row.generation
      }
    }

    const core = coreFor(
      generation,
      keys !== null && generation !== null ? keys.signers(generation) : undefined,
    )
    const deps = revokeDeps(core)
    const s = await deps.readSnapshot(0n)
    minFee = s.minFee
    tombstoneMbr = s.tombstoneMbr
    const state = rowStateOf(s)
    console.log(
      `main:      ${s.main.address}  ${algo(s.main.balance)} (min ${algo(s.main.minBalance)}), ${s.main.usdc === null ? 'no USDC holding' : usdc(s.main.usdc)}`,
    )
    console.log(
      `card:      ${s.card.address}  ${s.cardClass}, auth ${s.card.authAddress ?? 'itself'}, ${algo(s.card.balance)}, ${s.card.usdc === null ? 'no USDC holding' : usdc(s.card.usdc)}, pool ${s.card.escrowLocal === null ? 'none' : `${algo(s.card.escrowLocal.algoBalance)}, ${s.card.escrowLocal.openTickets} tickets open`}`,
    )
    console.log(
      `tombstone: ${s.tombstone.address}  ${s.tombstone.revoked ? 'set' : 'not set'}, the record locks ${algo(s.tombstoneMbr)}`,
    )
    console.log(
      `generation ${generation ?? '(from the addresses)'}, state ${state}, read at round ${s.main.round}`,
    )
    const report = planReport(s)
    for (const line of report.lines) console.log(line)
    if (report.refusal !== null) {
      console.log(`refused: ${report.refusal}`)
      return 4
    }
    if (report.kill.legs.length === 0 && (report.sweep?.legs.length ?? 0) === 0) {
      return 0
    }

    if (args.dryRun) {
      const empty = algosdk.makeEmptyTransactionSigner()
      // Checked, as a real send's are: the rule below holds the call to this
      // network's genesis.
      const params = await readCheckedParams(args.network, 20_000, algod)
      const own = (txns: readonly algosdk.Transaction[]) => ({
        main: mainAddress,
        card: s.card.address,
        tombstone: s.tombstone.address,
        escrowAppId,
        closeDepositSelector,
        setTombstoneSelector,
        tombstoneMbr: s.tombstoneMbr,
        maxFee: groupFeeBound(txns.length, s.minFee),
      })
      if (report.kill.legs.length > 0) {
        const txns = buildKillGroup(report.kill, {
          main: mainAddress,
          tombstone: s.tombstone.address,
          card: s.card.address,
          escrowAppId,
          params,
          mainSigner: empty,
          tombstoneSigner: empty,
          cardSigner: empty,
        })
          .buildGroup()
          .map((t) => t.txn)
        assertOwnAccounts('kill', txns, own(txns))
        const call = txns.find((t) => t.sender.toString() === s.tombstone.address)
        if (call !== undefined) {
          const allowed = tombstoneSetAllowed(
            call.bytesToSign(),
            algosdk.decodeAddress(s.tombstone.address).publicKey,
            rule.escrowAppId,
            rule.genesisHash,
          )
          console.log(`tombstone rule on the setTombstone call: ${allowed ? 'allowed' : 'REFUSED'}`)
          if (!allowed) return 3
        }
        const failure = await simulate(algod, txns)
        console.log(`simulate kill (${txns.length} transactions): ${failure ?? 'accepted'}`)
      }
      if (report.sweep !== null && report.sweep.legs.length > 0) {
        const txns = buildSweepGroup(report.sweep, {
          main: mainAddress,
          card: s.card.address,
          usdcAssetId,
          escrowAppId,
          params,
          mainSigner: empty,
        })
          .buildGroup()
          .map((t) => t.txn)
        assertOwnAccounts('sweep', txns, own(txns))
        const failure = await simulate(algod, txns)
        console.log(
          `simulate sweep (${txns.length} transactions, as if the kill had landed): ${failure ?? 'accepted'}`,
        )
      }
      console.log('dry run: nothing was signed or sent')
      return 0
    }

    if (!args.yes) {
      const answer = await askOnTerminal('Send these? [y/N] ')
      if (answer === null) {
        console.log('not sending: no terminal to confirm on, and no --yes')
        return 0
      }
      if (!/^y(es)?$/i.test(answer.trim())) {
        console.log('not sending')
        return 0
      }
    }

    const outcome: RevokeOutcome = await runRevoke({
      ...deps,
      onStage: (stage) => console.log(`[${stage}]`),
    })
    console.log(
      `outcome: ${JSON.stringify(outcome, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`,
    )
    if (outcome.kind === 'refused' && confirmed > 0) {
      console.log(
        `refused after ${confirmed} group(s) confirmed, listed above: the chain has changed`,
      )
    }

    // The run's effect, read at or past the last round a group of it landed in.
    const readTombstone = async (address: string): Promise<TombstoneSnapshot> => {
      const ctx: TombstoneReadContext = {
        escrowAppId,
        params: await readCheckedParams(args.network, 20_000, algod),
      }
      const read = await readTombstones([address], ctx, 20_000, algod)
      const [revoked] = read.revoked
      // A missing answer is an unread tombstone, never an unset one.
      if (read.revoked.length !== 1 || typeof revoked !== 'boolean') {
        throw new ConnectChainReadError('algod did not answer for the tombstone')
      }
      return { address, revoked, round: read.round }
    }
    const finalLines = await finalReadLines(
      async () => ({
        card: await readAccount(s.card.address, ids, 20_000, algod),
        tombstone: await readTombstone(s.tombstone.address),
      }),
      lastConfirmed > s.main.round ? lastConfirmed : s.main.round,
      (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    )
    for (const line of finalLines) console.log(line)
    return exitCodeFor({ outcome }, confirmed) ?? 1
  } catch (err) {
    const code = exitCodeFor({ error: err }, confirmed)
    if (code === null) throw err
    reportError(err, confirmed)
    return code
  } finally {
    keys?.wipe()
    rootKey?.fill(0)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error('connect-revoke crashed:', err instanceof Error ? err.message : err)
      process.exit(1)
    },
  )
}
