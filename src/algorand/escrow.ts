/**
 * ZeroSignalEscrow reads and the payer's own escrow calls: deposits and
 * withdrawals, and the standalone settle and refund the ticket reconciler
 * sends for tickets opened before the SDK carried turns. A turn's open and
 * atomic settle are the SDK's.
 *
 * The typed escrow client comes from @txnlab/zerosignal/escrow-client, which
 * proto generates from its ARC-56; a contract change reaches this app through
 * that package.
 */

import { AlgoAmount } from '@algorandfoundation/algokit-utils/types/amount'
import { ZeroSignalEscrowClient } from '@txnlab/zerosignal/escrow-client'
import { settleInnerCount } from '@txnlab/zs-proto/escrow'
import algosdk, { getApplicationAddress } from 'algosdk'

import { getAlgodClient, getAlgorandClient } from './algod.ts'
import { resolveEscrowAppId } from './escrow-app-id.ts'

const TICKET_ID_RAW_LEN = 16

/**
 * No default signer: a send names its own, or resolves the payer's through
 * `getSigner(sender)`, registered at unlock. An explicit `appId` binds a
 * retired escrow app for the clawback path; construction makes no network
 * call, so a per-app instance is cheap.
 */
export function getEscrowClient(appId: bigint = resolveEscrowAppId()): ZeroSignalEscrowClient {
  return new ZeroSignalEscrowClient({
    algorand: getAlgorandClient(),
    appId,
  })
}

export interface EscrowGlobals {
  /** Treasury account that receives the protocol-fee inner-payment at
   *  finalizeSettlement. Must be in settle's accountReferences. */
  treasury: string
  /** USDC asset id the contract is opted into; locked by open()'s
   *  usdcPayment and disbursed at settle time. */
  usdcAssetId: bigint
  /** Protocol fee in basis points, charged ON TOP of the operator's take:
   *  the payer pays `amountCharged + amountCharged × protocolFeeBps / 10000`.
   *  Display surfaces use it for payer-net figures and the base/fee split. */
  protocolFeeBps: number
}

let cachedEscrowGlobals: EscrowGlobals | null = null

/**
 * Cached for the process. The contract is the only source, with no env-var
 * fallback: a missing `treasury` or `usdcAssetId` is a misconfigured contract
 * and throws rather than hide behind a default. A zero or missing
 * `protocolFeeBps` is a valid "no fee".
 */
export async function resolveEscrowGlobals(): Promise<EscrowGlobals> {
  if (cachedEscrowGlobals !== null) return cachedEscrowGlobals
  const appId = resolveEscrowAppId()
  const client = getEscrowClient()
  let all: Awaited<ReturnType<typeof client.state.global.getAll>>
  try {
    all = await client.state.global.getAll()
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`escrow: read globals failed (app=${appId}): ${msg}`)
  }
  const { treasury, usdcAssetId, protocolFeeBps } = all
  if (typeof treasury !== 'string' || treasury.length === 0) {
    throw new Error(`escrow: contract global state missing treasury (app=${appId})`)
  }
  if (typeof usdcAssetId !== 'bigint' || usdcAssetId === 0n) {
    throw new Error(`escrow: contract global state missing usdcAssetId (app=${appId})`)
  }
  cachedEscrowGlobals = {
    treasury,
    usdcAssetId,
    protocolFeeBps: typeof protocolFeeBps === 'bigint' ? Number(protocolFeeBps) : 0,
  }
  return cachedEscrowGlobals
}

/** Test-only: drop the cached escrow globals so the next call re-reads
 *  state from the typed client. */
export function __resetEscrowGlobalsCacheForTests(): void {
  cachedEscrowGlobals = null
}

/**
 * From the contract rather than an env var, so the asset the funding, swap and
 * sweep paths handle is the one the escrow locks and disburses.
 */
export async function resolveUsdcAssetId(): Promise<bigint> {
  return (await resolveEscrowGlobals()).usdcAssetId
}

let cachedTicketMbr: bigint | null = null
let cachedFreeQuotaMbr: bigint | null = null
// Addresses confirmed to hold a free-quota box. Only positives are cached —
// existence is monotonic on chain, absence is not.
const freeQuotaBoxSeen = new Set<string>()

/**
 * The sender the readonly simulates run as. None reads the sender, but algod
 * debits the min fee from it even under allowEmptySignatures, so it must exist
 * and hold ALGO. The app account does (it custodies the pools); an unfunded
 * payer does not, and simulating as it fails with `overspend`.
 */
function simulateSender(appId: bigint = resolveEscrowAppId()): string {
  return getApplicationAddress(appId).toString()
}

/**
 * The box MBR the prepaid pool reserves per open ticket, the unit deposit
 * sizing counts in. Cached for the process. Mirrors Go's
 * `escrow/client.go` RefreshConfig.
 */
export async function resolveTicketMbr(): Promise<bigint> {
  if (cachedTicketMbr !== null) return cachedTicketMbr
  const appId = resolveEscrowAppId()
  const client = getEscrowClient()
  const sender = simulateSender()
  let ret: bigint
  try {
    ret = await client.mbrForTicket({ args: [], sender })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`escrow: simulate mbrForTicket failed (app=${appId} sender=${sender}): ${msg}`)
  }
  if (typeof ret !== 'bigint') {
    throw new Error(`escrow: mbrForTicket returned ${typeof ret}, want bigint`)
  }
  if (ret === 0n) {
    throw new Error('escrow: mbrForTicket returned 0 (contract misconfigured?)')
  }
  cachedTicketMbr = ret
  return cachedTicketMbr
}

/** Test-only: drop the cached ticket MBR so the next call re-simulates. */
export function __resetTicketMbrCacheForTests(): void {
  cachedTicketMbr = null
  cachedFreeQuotaMbr = null
  freeQuotaBoxSeen.clear()
}

/**
 * Whether {@link resolveFreeQuotaMbr} has already been spent from this
 * account's pool, so deposit sizing stops reserving ALGO for a charge that
 * never recurs.
 *
 * Only `true` is cached: the contract never deletes a box, but absence flips
 * at the first free ticket. An account that only uses paid models therefore
 * re-reads on every funding pass, which is bounded, and its parked ALGO stays
 * withdrawable.
 *
 * Fails OPEN (`false`) on a read error, so sizing keeps the term and over-funds
 * by a withdrawable fraction of a cent rather than under-funding a pool whose
 * first free message would then revert. A genuine 404 and a broken algod give
 * the same answer, but only the latter is worth surfacing — a persistently
 * unreachable algod otherwise re-submits the same needless top-up every pass
 * with nothing in the console to explain it.
 */
export async function hasFreeQuotaBox(address: string): Promise<boolean> {
  if (freeQuotaBoxSeen.has(address)) return true
  const name = new Uint8Array([
    ...new TextEncoder().encode('q:'),
    ...algosdk.decodeAddress(address).publicKey,
  ])
  try {
    await getAlgodClient().getApplicationBoxByName(resolveEscrowAppId(), name).do()
    freeQuotaBoxSeen.add(address)
    return true
  } catch (err) {
    if (!isBoxNotFound(err)) {
      console.warn('[escrow] free-quota box read failed; sizing as if absent', err)
    }
    return false
  }
}

// Loose match for algod's "box not found" condition — same shape and rationale
// as `operators.ts::isBoxNotFound` / `ticket-box.ts::isBoxNotFound`: a missing
// box surfaces as a thrown Error embedding the upstream 404 and/or the literal
// phrase, and that has to be distinguishable from a transport failure.
function isBoxNotFound(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const msg = err.message.toLowerCase()
  return msg.includes('404') || msg.includes('box not found')
}

/**
 * The free-quota box MBR this account's pool STILL has to cover: the full term
 * while it has no quota box, 0 once open() has created one (charged exactly
 * once, never refunded).
 */
export async function resolveFreeQuotaMbrDue(address: string): Promise<bigint> {
  const mbr = await resolveFreeQuotaMbr()
  if (mbr === 0n) return 0n
  return (await hasFreeQuotaBox(address)) ? 0n : mbr
}

/**
 * The ONE-TIME µALGO the pool must cover, beyond ticket slots, before the
 * account's FIRST free (max_price 0) ticket: open() creates its quota box then
 * and the box is never deleted, so this never comes back. 0n against an app
 * that predates the quota. Size against {@link resolveFreeQuotaMbrDue}.
 */
export async function resolveFreeQuotaMbr(): Promise<bigint> {
  if (cachedFreeQuotaMbr !== null) return cachedFreeQuotaMbr
  const client = getEscrowClient()
  const sender = simulateSender()
  // Stale bindings checked BEFORE the catch below, which can't tell their
  // TypeError from "the deployed app predates the quota". Both would yield 0,
  // but stale bindings silently drop the term and every account's FIRST free
  // message fails on the pool guard. The client's methods say nothing about
  // what's deployed, so this can't misfire against a genuinely old app.
  if (typeof (client as { mbrForFreeQuota?: unknown }).mbrForFreeQuota !== 'function') {
    throw new Error(
      'escrow: generated client has no mbrForFreeQuota — the @txnlab/zerosignal escrow bindings are stale.',
    )
  }
  try {
    const ret = await client.mbrForFreeQuota({ args: [], sender })
    cachedFreeQuotaMbr = typeof ret === 'bigint' ? ret : 0n
  } catch (err) {
    // An app without the method rejects the selector: no quota box to fund,
    // so 0 is right. Logged because a transient algod failure lands here too,
    // and that 0 under-funds.
    console.warn('[escrow] mbrForFreeQuota unavailable; sizing the free-quota term as 0', err)
    cachedFreeQuotaMbr = 0n
  }
  return cachedFreeQuotaMbr
}

/** The account's current free-message allowance, decoded from the contract. */
export interface FreeTicketAllowance {
  /** Free messages left in the CURRENT window (window-aware; the contract folds
   *  rollover in, so a lapsed window reports a full allowance). */
  remaining: bigint
  /** The per-window cap (contract-owned; confirmed 20 on the live MainNet app). */
  limit: bigint
  /** Absolute wall-clock (ms) when the window resets. For an account with no box
   *  yet the contract returns a PROJECTED `now + window`, never null — so callers
   *  use `remaining === limit` (not resetAt) as the "no active window" signal. */
  resetAtMs: number
}

/**
 * The tuple is `(remaining, resetAt, limit)`, order confirmed against the live
 * mainnet quota box; `resetAt` is absolute unix SECONDS.
 *
 * `null` (the UI hides the line rather than show a wrong count) when the app
 * predates the method, algod fails, or the return is malformed. Stale bindings
 * THROW instead, checked before the try as in resolveFreeQuotaMbr. Not cached
 * here: the value changes every free turn, so React Query owns refresh.
 */
export async function resolveFreeTicketAllowance(
  payer: string,
): Promise<FreeTicketAllowance | null> {
  const client = getEscrowClient()
  const sender = simulateSender()
  if (typeof (client as { freeTicketAllowance?: unknown }).freeTicketAllowance !== 'function') {
    throw new Error(
      'escrow: generated client has no freeTicketAllowance — the @txnlab/zerosignal escrow bindings are stale.',
    )
  }
  let ret: readonly [bigint, bigint, bigint]
  try {
    ret = await client.freeTicketAllowance({
      args: [payer],
      sender,
      // The readonly reads the payer's `q:` box; pass the account explicitly so
      // the auto-simulate always resolves it (mirrors resolvePayerDeposit).
      accountReferences: [payer],
    })
  } catch (err) {
    // A deployed app without the method rejects the unknown selector; a transient
    // algod failure lands here too. Both degrade to "hide the line" — logged so
    // the transient case stays diagnosable.
    console.warn('[escrow] freeTicketAllowance unavailable; hiding the free allowance', err)
    return null
  }
  if (
    !Array.isArray(ret) ||
    ret.length < 3 ||
    typeof ret[0] !== 'bigint' ||
    typeof ret[1] !== 'bigint' ||
    typeof ret[2] !== 'bigint'
  ) {
    console.warn('[escrow] freeTicketAllowance returned an unexpected shape; hiding the line', ret)
    return null
  }
  return { remaining: ret[0], resetAtMs: Number(ret[1]) * 1000, limit: ret[2] }
}

/**
 * {@link resolveTicketMbr} for a retired app, for the clawback's partial
 * withdraw. Uncached: a retired app almost never has a live ticket.
 */
export async function resolveTicketMbrForApp(appId: bigint): Promise<bigint> {
  const client = getEscrowClient(appId)
  const sender = simulateSender(appId)
  let ret: bigint
  try {
    ret = await client.mbrForTicket({ args: [], sender })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`escrow: simulate mbrForTicket failed (app=${appId} sender=${sender}): ${msg}`)
  }
  if (typeof ret !== 'bigint') {
    throw new Error(`escrow: mbrForTicket returned ${typeof ret}, want bigint (app=${appId})`)
  }
  if (ret === 0n) {
    throw new Error(`escrow: mbrForTicket returned 0 (app=${appId} misconfigured?)`)
  }
  return ret
}

// ---------------------------------------------------------------------
// Prepaid ticket-MBR pool (per-payer). open() draws box-MBR headroom from
// a deposit the payer makes once via depositMbr (opting into the app);
// settle/refund release the slot. Mirrors zerosignal/go/escrow's
// ComposeDepositMbr / ComposeWithdrawMbr / ComposeCloseDeposit /
// ReadPayerDeposit.

/** A payer's prepaid-pool state from the readonly payerDeposit(payer).
 *  reserved = openTickets × mbrForTicket(); available = algoBalance − reserved. */
export interface PayerDeposit {
  algoBalance: bigint
  openTickets: bigint
}

/**
 * Tells "no pool yet" from "opted in and drained", which resolvePayerDeposit
 * cannot (both are a zero tuple), so depositMbr gets the right OnComplete.
 */
export async function isEscrowOptedIn(address: string): Promise<boolean> {
  const appId = resolveEscrowAppId()
  const algod = getAlgodClient()
  const info = await algod.accountInformation(address).do()
  return (info.appsLocalState ?? []).some((ls) => BigInt(ls.id) === appId)
}

/**
 * {0n, 0n} for a payer with no deposit. Against a non-escrow app (the
 * clawback probes retired ids) this *throws*, which callers read as "not an
 * escrow, skip", distinct from a clean zero.
 */
export async function resolvePayerDeposit(
  payer: string,
  appId: bigint = resolveEscrowAppId(),
): Promise<PayerDeposit> {
  const client = getEscrowClient(appId)
  let ret: readonly [bigint, bigint]
  try {
    ret = await client.payerDeposit({
      args: [payer],
      sender: simulateSender(appId),
      // The readonly auto-simulate allows unnamed resources, but pass the
      // payer explicitly so its local-state read always resolves.
      accountReferences: [payer],
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`escrow: simulate payerDeposit failed (app=${appId} payer=${payer}): ${msg}`)
  }
  return { algoBalance: ret[0], openTickets: ret[1] }
}

/**
 * Funds (or tops up) the payer's prepaid pool. The 2-tx group is
 * [payment(payer→app, amount, fee=0), depositMbr AppCall(payer,
 * fee=2×minFee)]; the AppCall over-fees to pool the group. The first
 * deposit MUST pass optIn=true (OnComplete=OptIn allocates the payer's
 * local state); later top-ups pass optIn=false. `amount` is the µALGO
 * credited to algoBalance — the local-schema MBR is locked in the payer's
 * own account by the opt-in itself, not sent here. Returns the AppCall txid.
 */
export async function composeDepositMbr(
  payerAddress: string,
  amountMicroAlgos: bigint,
  optIn: boolean,
  signer?: algosdk.TransactionSigner,
): Promise<string> {
  if (amountMicroAlgos <= 0n) {
    throw new Error('escrow: depositMbr amount must be > 0')
  }
  const algorand = getAlgorandClient()
  const appId = resolveEscrowAppId()
  const appAddress = getApplicationAddress(appId)
  const sp = await algorand.getSuggestedParams()
  const minFee = BigInt(sp.minFee)

  const payment = await algorand.createTransaction.payment({
    sender: payerAddress,
    receiver: appAddress.toString(),
    amount: AlgoAmount.MicroAlgo(amountMicroAlgos),
    staticFee: AlgoAmount.MicroAlgo(0n),
  })

  const escrowClient = getEscrowClient()
  const result = await escrowClient.send.depositMbr({
    // The explicit `signer` below applies to the AppCall ONLY; algokit signs a
    // bare txn-arg via getSigner(sender), which isn't registered yet during
    // bootstrap. So the payment carries the signer itself.
    args: { payment: signer ? { txn: payment, signer } : payment },
    sender: payerAddress,
    ...(signer ? { signer } : {}),
    onComplete: optIn
      ? algosdk.OnApplicationComplete.OptInOC
      : algosdk.OnApplicationComplete.NoOpOC,
    // 2 outer (payment + AppCall) pooled on the AppCall; no inner txns.
    staticFee: AlgoAmount.MicroAlgo(minFee * 2n),
  })
  // The AppCall is the last member of the group (the payment precedes it).
  const txid = result.txIds[result.txIds.length - 1]
  if (!txid) throw new Error('escrow: depositMbr submit returned no txid')
  return txid
}

/**
 * Reclaims `amount` µALGO of unreserved headroom from the payer's pool.
 * The contract caps it at available (= algoBalance − openTickets ×
 * mbrForTicket()) and inner-pays it back to the payer (1 outer + 1 inner).
 *
 * `appId` defaults to the configured escrow; the clawback path passes a
 * retired app id to drain the reclaimable slice of a stranded pool that still
 * has live tickets (so it can't be closed outright).
 */
export async function composeWithdrawMbr(
  payerAddress: string,
  amountMicroAlgos: bigint,
  signer?: algosdk.TransactionSigner,
  appId: bigint = resolveEscrowAppId(),
): Promise<string> {
  if (amountMicroAlgos <= 0n) {
    throw new Error('escrow: withdrawMbr amount must be > 0')
  }
  const algorand = getAlgorandClient()
  const sp = await algorand.getSuggestedParams()
  const minFee = BigInt(sp.minFee)
  const escrowClient = getEscrowClient(appId)
  const result = await escrowClient.send.withdrawMbr({
    args: { amount: amountMicroAlgos },
    sender: payerAddress,
    ...(signer ? { signer } : {}),
    // 1 outer + 1 inner refund (receiver = sender, already available).
    staticFee: AlgoAmount.MicroAlgo(minFee * 2n),
  })
  const txid = result.txIds[0]
  if (!txid) throw new Error('escrow: withdrawMbr submit returned no txid')
  return txid
}

/**
 * Closes the payer's pool and opts them out (CloseOut), refunding the
 * remaining balance + the local-schema MBR. Reverts on chain while any
 * ticket (incl. frozen) is still live (openTickets != 0).
 *
 * `appId` defaults to the configured escrow; the clawback path passes a
 * retired app id to reclaim a stranded pool + free that app's local-schema
 * MBR (the CloseOut opts the account out of the old app entirely).
 */
export async function composeCloseDeposit(
  payerAddress: string,
  signer?: algosdk.TransactionSigner,
  appId: bigint = resolveEscrowAppId(),
): Promise<string> {
  const algorand = getAlgorandClient()
  const sp = await algorand.getSuggestedParams()
  const minFee = BigInt(sp.minFee)
  const escrowClient = getEscrowClient(appId)
  const result = await escrowClient.send.closeOut.closeDeposit({
    args: [],
    sender: payerAddress,
    ...(signer ? { signer } : {}),
    // 1 outer + 1 inner refund.
    staticFee: AlgoAmount.MicroAlgo(minFee * 2n),
  })
  const txid = result.txIds[0]
  if (!txid) throw new Error('escrow: closeDeposit submit returned no txid')
  return txid
}

// ---------------------------------------------------------------------
// composeSettle: the payer's standalone (non-atomic) settle, for the legacy
// ticket reconciler; a turn's atomic settle is the SDK's. No
// receipt-signature arg: the contract authenticates a settle by who sent it.
// This one passes asOperator=false, so the contract checks that the sender is
// the ticket's payer. Mirrors Go's `escrow/client.go` ComposeSettleStandalone.

const RECEIPT_DIGEST_LEN = 32

export interface SettleArgs {
  ticketIdRaw: Uint8Array
  amountCharged: bigint
  /**
   * The ticket's escrowed USDC ceiling. Not an ABI arg — the contract reads it
   * off the ticket box — but it sizes this call's fee to the disbursement
   * inners that will actually fire (see settleInnerCount).
   */
  maxPrice: bigint
  receiptDigest: Uint8Array
  /**
   * Operator-reported time-to-first-token in ms — from the signed
   * UsageReceipt (proto.UsageReceipt.ttft_ms). The settle ABI commits to
   * it so the contract's operator-latency aggregates (latencyTotalMs /
   * latencyEwmaMs in the OperatorRecord) stay tamper-evident. On a
   * non-stream / no-first-token receipt this is the total service time.
   */
  ttftMs: bigint
  /**
   * Operator-reported decode time in ms (proto.UsageReceipt.decode_ms);
   * 0 on non-stream / no-first-token receipts. With outputTokens it feeds
   * the contract's throughput EWMA. Co-signed under the same
   * match-or-freeze primitive as ttftMs.
   */
  decodeMs: bigint
  /**
   * Operator-claimed actual input/output token counts (from the receipt's
   * actual_input_count / actual_output_count). Co-signed verbatim as the
   * settle() `inputCount` / `outputCount` ABI args under the same
   * match-or-freeze primitive; the contract adds them straight into the
   * per-operator and protocol-wide aggregates. The receipt digest
   * already commits to both values. `outputCount` is in units of
   * `outputUsageType` (tokens for chat, images for a dedicated image route).
   */
  inputTokens: bigint
  outputTokens: bigint
  /**
   * UsageType discriminators co-signed verbatim on settle() (from the
   * receipt's output_usage_type / aux_output_usage_type / aux_output_count).
   * `outputUsageType` (1=Tokens, 2=Images, …) selects the contract's
   * outputUnits slot for `outputTokens` and gates the latency/throughput
   * EWMAs (folded only when ==Tokens). When `auxOutputUsageType` != None
   * (Images produced by the zs_image_* tools alongside chat tokens),
   * `auxOutputCount` additionally credits outputUnits[auxOutputUsageType].
   * Committed by the receipt digest and matched across both halves of the
   * co-signed settle — a mismatch on the second-half ack freezes the ticket.
   */
  outputUsageType: bigint
  auxOutputUsageType: bigint
  auxOutputCount: bigint
  payerAddress: string
  /**
   * From the operator box (`getOperatorPaymentAddr`). Load-bearing: populate's
   * simulate doesn't reliably surface it, and without it in
   * `accountReferences` the operator payout fails with
   * `unavailable Account … itxn_field Receiver`.
   */
  operatorPaymentAddr: string
}

export interface ComposedSettle {
  txid: string
  feeMicroalgos: number
}

/**
 * The caller doesn't block on confirmation; it waits detached
 * (`waitForSettleConfirmation`) only to refresh the balance.
 */
export async function composeSettle(args: SettleArgs): Promise<ComposedSettle> {
  if (args.ticketIdRaw.length !== TICKET_ID_RAW_LEN) {
    throw new Error(
      `escrow: settle ticket id must be ${TICKET_ID_RAW_LEN} bytes (got ${args.ticketIdRaw.length})`,
    )
  }
  if (args.receiptDigest.length !== RECEIPT_DIGEST_LEN) {
    throw new Error(
      `escrow: settle receipt digest must be ${RECEIPT_DIGEST_LEN} bytes (got ${args.receiptDigest.length})`,
    )
  }

  const algorand = getAlgorandClient()
  const sp = await algorand.getSuggestedParams()
  const minFee = BigInt(sp.minFee)
  // 1 outer + 1 finalize op-up + the disbursement inners this settle will
  // actually fire (payer refund, operator payout, treasury fee), none of them
  // on a free model.
  //
  // Unlike the Go composers this omits the revenue-ring gap term: sizing it
  // needs the node + operator boxes' bucketsLastDay, and this fallback path has
  // no cheap way to read them. A payer-driven standalone settle that is the
  // node's first of a UTC day, or its first after several idle ones, can
  // therefore revert for want of fee; the operator's own watchdog then settles
  // it correctly.
  const fee = minFee * (2n + settleInnerCount(args.amountCharged, args.maxPrice))
  const { treasury: treasuryAddr, usdcAssetId } = await resolveEscrowGlobals()

  const escrowClient = getEscrowClient()
  const result = await escrowClient.send.settle({
    args: {
      ticketId: args.ticketIdRaw,
      amountCharged: args.amountCharged,
      receiptDigest: args.receiptDigest,
      ttftMs: args.ttftMs,
      decodeMs: args.decodeMs,
      inputCount: args.inputTokens,
      outputCount: args.outputTokens,
      outputUsageType: args.outputUsageType,
      auxOutputUsageType: args.auxOutputUsageType,
      auxOutputCount: args.auxOutputCount,
      asOperator: false,
    },
    sender: args.payerAddress,
    // signer omitted: the composer resolves it via getSigner(sender) from
    // the payer signer registered once at session-unlock (session-provider).
    onComplete: algosdk.OnApplicationComplete.NoOpOC,
    staticFee: AlgoAmount.MicroAlgo(fee),
    // Explicit references close gaps populate's simulate misses: the three
    // inner-pay receivers and the USDC id.
    accountReferences: [args.payerAddress, args.operatorPaymentAddr, treasuryAddr],
    assetReferences: [usdcAssetId],
    populateAppCallResources: true,
  })

  const txid = result.txIds[0]
  if (!txid) {
    throw new Error('escrow: settle submit returned no txid')
  }
  const feeMicroalgos = Number(result.transaction.fee ?? fee)
  return { txid, feeMicroalgos }
}

// Bounded round budget for the ack-settle confirmation wait. settle()
// refunds the unused portion of the open() reserve, and that refund only
// posts to the payer's deposit balance once the group commits — so a
// balance re-read is gated on confirmation, not submit. ~10 rounds is a
// few block times of headroom; on timeout the caller just skips the
// proactive refresh and the 30s balance poll is the backstop.
const SETTLE_CONFIRM_WAIT_ROUNDS = 10

/**
 * Rejects on timeout or an eval error, which the caller reads as "skip the
 * proactive refresh", not as a failed settlement.
 */
export async function waitForSettleConfirmation(txid: string): Promise<void> {
  await algosdk.waitForConfirmation(getAlgodClient(), txid, SETTLE_CONFIRM_WAIT_ROUNDS)
}

// ---------------------------------------------------------------------
// composeRefundInactive: payer-driven refund for an abandoned ticket.
//
// Called by the ticket-reconciler when an OPEN ticket has aged past
// `expiresAt + settlementGraceSeconds` with no settle from the operator,
// or when a PENDING_SETTLE/pendingBy=PAYER ticket has aged past the
// deadline (operator never sent the matching ack). The contract's
// `refundInactive` deletes the ticket box, frees the payer's pool slot and
// refunds the escrowed USDC in one outer call. Mirrors Go's
// `escrow/client.go` ComposeRefundInactive (numInners=1).

export interface RefundInactiveArgs {
  ticketIdRaw: Uint8Array
  payerAddress: string
}

export interface ComposedRefundInactive {
  txid: string
  feeMicroalgos: number
}

export async function composeRefundInactive(
  args: RefundInactiveArgs,
): Promise<ComposedRefundInactive> {
  if (args.ticketIdRaw.length !== TICKET_ID_RAW_LEN) {
    throw new Error(
      `escrow: refundInactive ticket id must be ${TICKET_ID_RAW_LEN} bytes (got ${args.ticketIdRaw.length})`,
    )
  }

  const algorand = getAlgorandClient()
  const sp = await algorand.getSuggestedParams()
  const minFee = BigInt(sp.minFee)
  // 1 outer + 1 USDC refund inner.
  const fee = minFee * 2n
  const { usdcAssetId } = await resolveEscrowGlobals()

  const escrowClient = getEscrowClient()
  const result = await escrowClient.send.refundInactive({
    args: {
      ticketId: args.ticketIdRaw,
    },
    sender: args.payerAddress,
    // signer omitted: resolved via getSigner(sender) — see composeSettle.
    onComplete: algosdk.OnApplicationComplete.NoOpOC,
    staticFee: AlgoAmount.MicroAlgo(fee),
    accountReferences: [args.payerAddress],
    assetReferences: [usdcAssetId],
    populateAppCallResources: true,
  })

  const txid = result.txIds[0]
  if (!txid) {
    throw new Error('escrow: refundInactive submit returned no txid')
  }
  const feeMicroalgos = Number(result.transaction.fee ?? fee)
  return { txid, feeMicroalgos }
}
