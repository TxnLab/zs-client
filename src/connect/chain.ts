/**
 * Chain reads for ZeroSignal Connect.
 */
import { readTombstones as readEscrowTombstones } from '@txnlab/zerosignal'
import algosdk from 'algosdk'

import { getAlgodClient, type Network } from '../algorand/algod'
import { genesisHashBase64Of } from '../algorand/network'

// A popup the user is waiting on: long enough for a slow node, short enough
// that a stalled one ends in an error they can retry, not a dead window.
const READ_TIMEOUT_MS = 15_000

export class ConnectChainReadError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'ConnectChainReadError'
  }
}

/**
 * The algod asked serves another network than the build's. Its own type, so
 * the "your node setting points at another network" paths never go by a
 * message's text: a read error can carry text a node sent back.
 */
export class ConnectWrongNetworkError extends ConnectChainReadError {
  constructor(network: Network) {
    super(`this algod does not serve ${network}`)
    this.name = 'ConnectWrongNetworkError'
  }
}

export function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ConnectChainReadError('algod did not answer in time')), ms)
  })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

/**
 * The account at `address`, or a throw unless the answer is plainly algod's
 * for that account. algosdk decodes ANY JSON object as an account and fills
 * what is missing with zeros, so a gateway's error body served with a 200
 * would otherwise read as an account that holds nothing and was never
 * rekeyed: a card would read as empty, so fundable, and a revoked one as live.
 */
async function readChecked(
  address: string,
  timeoutMs: number,
  algod: algosdk.Algodv2 = getAlgodClient(),
) {
  const info = await withTimeout(algod.accountInformation(address).do(), timeoutMs)
  if (info.address !== address || info.round <= 0n) {
    throw new ConnectChainReadError('algod did not answer for this account')
  }
  return info
}

/** A generation's tombstone, as a revoke plans from it. */
export interface TombstoneSnapshot {
  /** The tombstone key's address. */
  address: string
  /** The escrow holds its tombstone: the generation's key is revoked. */
  revoked: boolean
  /** The round the simulate ran on top of. */
  round: bigint
}

/** What a tombstone read needs to name the chain. */
export interface TombstoneReadContext {
  escrowAppId: bigint
  /** Checked suggested params (readCheckedParams): they fix the network the simulate is built for. */
  params: algosdk.SuggestedParams
}

export { TOMBSTONE_READ_MAX } from '@txnlab/zerosignal'

/**
 * Whether each address's tombstone is in the escrow, in order, what writing
 * one costs, and the round it was all read at: the SDK's read (one simulate,
 * one group), built for the caller's checked params.
 *
 * An unread tombstone is not an absent one: the SDK throws for anything short
 * of the app's own bool, and every throw leaves here as ConnectChainReadError,
 * the one type the callers' retry and "couldn't read the chain" paths know.
 *
 * The deadline is raced here as well as handed to the SDK. The SDK sets it as
 * an abort signal on the request, and the app's usual algod client
 * (algokit's, which resends) drops request options, so through that client
 * the signal never reaches fetch and a stalled node would hold the popup.
 */
export async function readTombstones(
  addresses: readonly string[],
  ctx: TombstoneReadContext,
  timeoutMs: number = READ_TIMEOUT_MS,
  algod: algosdk.Algodv2 = getAlgodClient(),
): Promise<{ revoked: boolean[]; mbr: bigint; round: bigint }> {
  let read: Awaited<ReturnType<typeof readEscrowTombstones>>
  try {
    read = await withTimeout(
      readEscrowTombstones(algod, ctx.escrowAppId, addresses, {
        suggestedParams: simulateParams(ctx.params),
        timeoutMs,
      }),
      timeoutMs,
    )
  } catch (err) {
    if (err instanceof ConnectChainReadError) throw err
    const reason = err instanceof Error ? err.message : String(err)
    throw new ConnectChainReadError(`could not read the escrow’s tombstones: ${reason}`, {
      cause: err,
    })
  }
  return { revoked: read.tombstoned, mbr: read.mbr, round: read.round }
}

/**
 * How far back a tombstone read's first valid round is set, and the longest a
 * transaction may stay valid (the protocol's MaxTxnLife).
 */
export const SIMULATE_BACKDATE_ROUNDS = 100n
const MAX_TXN_LIFE_ROUNDS = 1000n

/**
 * `params` with its validity window moved back. They name the latest round of
 * the node that gave them, and the simulate can reach another node behind the
 * load balancer: one even a round behind refuses a transaction whose first
 * round it has not reached, and a refusal cannot say how far behind it was.
 * Backdated, that node answers at its own round, and the caller's floor
 * (./revoke-floor) decides whether that round will do.
 */
function simulateParams(params: algosdk.SuggestedParams): algosdk.SuggestedParams {
  const given = BigInt(params.firstValid)
  const firstValid = given > SIMULATE_BACKDATE_ROUNDS ? given - SIMULATE_BACKDATE_ROUNDS : 1n
  return { ...params, firstValid, lastValid: firstValid + MAX_TXN_LIFE_ROUNDS }
}

/** What funding a card needs to know about an account, from one read. */
export interface AccountSnapshot {
  address: string
  /** µALGO held. */
  balance: bigint
  /** µALGO the account must keep, for what it holds and has opted into now. */
  minBalance: bigint
  /** The account its key was rekeyed to, if any. */
  authAddress: string | null
  /** Base units of USDC held; null when not opted in. */
  usdc: bigint | null
  escrowOptedIn: boolean
  /** The round algod read the account at. */
  round: bigint
}

/** The escrow app's local state for one account: its pool and its live tickets. */
export interface EscrowLocal {
  /** µALGO in the account's prepaid pool (the contract's local `a`). */
  algoBalance: bigint
  /** Tickets open, pending or frozen against the pool (the contract's local `o`). */
  openTickets: bigint
}

/**
 * An account with its escrow local state, read in the same answer as its
 * balance, so a revoke plans the pool, the ticket count and the minimum
 * balance from one round.
 */
export type CardSnapshot = AccountSnapshot & {
  /** Null when the account is not opted into the escrow app. */
  escrowLocal: EscrowLocal | null
}

export async function readAccount(
  address: string,
  ids: { usdcAssetId: bigint; escrowAppId: bigint },
  timeoutMs: number = READ_TIMEOUT_MS,
  algod: algosdk.Algodv2 = getAlgodClient(),
): Promise<CardSnapshot> {
  const info = await readChecked(address, timeoutMs, algod)
  const holding = info.assets?.find((a) => BigInt(a.assetId) === ids.usdcAssetId)
  const local = (info.appsLocalState ?? []).find((ls) => BigInt(ls.id) === ids.escrowAppId)
  return {
    address,
    balance: BigInt(info.amount),
    minBalance: BigInt(info.minBalance),
    authAddress: info.authAddr ? info.authAddr.toString() : null,
    usdc: holding ? BigInt(holding.amount) : null,
    escrowOptedIn: local !== undefined,
    round: info.round,
    escrowLocal: local === undefined ? null : escrowLocalOf(local.keyValue ?? []),
  }
}

/**
 * The pool and the ticket count, or a throw. Never a zero for a key that is
 * missing: a ticket count read as 0 would close the card's USDC holding with
 * a request still open, and the escrow sends a refund to a payer not opted
 * into USDC to its treasury for good.
 */
function escrowLocalOf(keyValue: readonly algosdk.modelsv2.TealKeyValue[]): EscrowLocal {
  const algoBalance = localUint(keyValue, 0x61) // 'a'
  const openTickets = localUint(keyValue, 0x6f) // 'o'
  if (algoBalance === null || openTickets === null) {
    throw new ConnectChainReadError('algod did not answer for the escrow app’s local state')
  }
  return { algoBalance, openTickets }
}

function localUint(
  keyValue: readonly algosdk.modelsv2.TealKeyValue[],
  keyByte: number,
): bigint | null {
  const entry = keyValue.find((kv) => {
    const key = keyBytes(kv.key as unknown)
    return key !== null && key.length === 1 && key[0] === keyByte
  })
  // TEAL value type 2 is a uint; 1 is bytes.
  if (!entry || Number(entry.value?.type) !== 2) return null
  const value = entry.value.uint as unknown
  if (typeof value === 'bigint') return value
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value)
  return null
}

// algosdk 3.6 decodes the key to bytes; its model's constructor also takes
// algod's base64 text, so a hand-built answer may carry either. Bytes from
// another realm (a worker, a test's jsdom) fail `instanceof Uint8Array`.
function keyBytes(key: unknown): Uint8Array | null {
  if (ArrayBuffer.isView(key)) return new Uint8Array(key.buffer, key.byteOffset, key.byteLength)
  if (typeof key !== 'string') return null
  try {
    return Uint8Array.from(atob(key), (c) => c.charCodeAt(0))
  } catch {
    return null
  }
}

/**
 * algod's suggested transaction params, from an algod that must serve
 * `network`: throws if it serves another. The endpoint is a user setting, and
 * a node on another network holds none of this account's tombstones: every
 * generation would read as live, a revoked key among them. localnet has no
 * fixed genesis, so there the algod is taken at its word.
 */
export async function readCheckedParams(
  network: Network,
  timeoutMs: number = READ_TIMEOUT_MS,
  algod: algosdk.Algodv2 = getAlgodClient(),
): Promise<algosdk.SuggestedParams> {
  const params = await withTimeout(algod.getTransactionParams().do(), timeoutMs)
  const expected = genesisHashBase64Of(network)
  if (expected !== null) {
    const hash = params.genesisHash
    const actual = hash ? btoa(String.fromCharCode(...hash)) : ''
    if (actual !== expected) {
      throw new ConnectWrongNetworkError(network)
    }
  }
  return params
}

/**
 * The most µALGO a minimum fee is taken at: ten times the protocol's 1,000.
 * Every Connect group pays its legs times the minimum fee, and the node that
 * reports it is a user setting: an absurd figure would let one kill or fund
 * group spend the account's ALGO in fees. Congestion raises the fee per byte,
 * not the minimum, so nothing honest comes near this.
 */
export const MAX_MIN_FEE_MICROALGOS = 10_000n

/** The minimum fee in `params`, or a throw when it is missing or absurd. */
export function checkedMinFee(params: Pick<algosdk.SuggestedParams, 'minFee'>): bigint {
  const minFee = BigInt(params.minFee ?? 0)
  if (minFee <= 0n) throw new ConnectChainReadError('algod reported no minimum fee')
  if (minFee > MAX_MIN_FEE_MICROALGOS) {
    throw new ConnectChainReadError(`algod reported a minimum fee of ${minFee} µALGO`)
  }
  return minFee
}

/**
 * The ids of the transactions in the block at `round`, or a throw. A round
 * algod does not have yet is an HTTP error, which passes through.
 *
 * Read raw and checked here, by readChecked's rule: algosdk decodes any JSON
 * object as this answer and fills a missing list with an empty one, so a
 * gateway's `{}` or error body served with a 200 would read as a block that
 * holds nothing. A swap that landed in it would read as never having landed.
 */
export async function readBlockTxIds(
  round: bigint,
  timeoutMs: number = READ_TIMEOUT_MS,
  algod: algosdk.Algodv2 = getAlgodClient(),
): Promise<string[]> {
  const raw = await withTimeout(algod.getBlockTxids(round).doRaw(), timeoutMs)
  let body: unknown
  try {
    body = JSON.parse(new TextDecoder().decode(raw))
  } catch {
    throw new ConnectChainReadError('algod did not answer for this block')
  }
  const ids =
    typeof body === 'object' && body !== null
      ? (body as { blockTxids?: unknown }).blockTxids
      : undefined
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
    throw new ConnectChainReadError('algod did not answer for this block')
  }
  return ids
}
