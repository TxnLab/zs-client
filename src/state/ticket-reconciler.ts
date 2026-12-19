/**
 * Payer-side ticket reconciler — drives persisted ticket records until no
 * payer call is left to make (settled, refunded, or frozen, which waits for
 * the protocol admin's resolution) without operator cooperation.
 *
 * Runs a startup sweep + interval (~60s) while the vault is unlocked.
 * Each sweep:
 *   1. Read every non-terminal `PersistedTicket` row from IDB.
 *   2. For each row whose `payer` matches the active session, look up
 *      the on-chain box state and decide what to do about it.
 *   3. Fire-and-forget the resulting refund / re-settle call; never
 *      throw out of the sweep (a failure retries next sweep).
 *
 * What to do about each row is the SDK's `decideTicket`, the same decision the
 * Go SDK makes and pinned against it by proto/testdata/reconcile_vectors.json.
 * This file adapts a `PersistedTicket` to it and carries the decision out. The
 * deadlines are checked on chain time (the latest block's timestamp), the
 * settle-pending grace on the wall clock: the grace absorbs local
 * submit/confirm latency, a separate clock from the contract's.
 *
 * `settleLapsed` (an operator's claim past the deadline and the lapse
 * fallback) is not carried out yet: the client has no compose for it, so the
 * row waits for the node's own driver, as it did before.
 *
 * The reconciler never hard-deletes on submit — submit success ≠
 * on-chain finality. A record is deleted only when its box is gone and the
 * ticket has expired, or the box is frozen, which no payer call can change.
 */

import { type ReconcileAction, type SettleArgs, decideTicket } from '@txnlab/zerosignal'

import { getActiveSessionTxContext } from '../auth/session-tx-context.ts'
import {
  composeRefundInactive,
  composeSettle,
  waitForSettleConfirmation,
} from '../algorand/escrow.ts'
import { getOperatorPaymentAddr } from '../algorand/operators.ts'
import { requestBalanceRefresh } from './balance-refresh.ts'
import {
  getChainTimeSeconds as defaultGetChainTimeSeconds,
  readTicketBox as defaultReadTicketBox,
  type TicketRecord,
} from '../algorand/ticket-box.ts'
import {
  deleteTicket as defaultDeleteTicket,
  loadNonTerminalTickets as defaultLoadNonTerminalTickets,
  type PersistedTicket,
} from '../persistence/index.ts'
import { base64Decode } from '../lib/encoding.ts'

const DEFAULT_SWEEP_INTERVAL_MS = 60_000

export interface TicketReconcilerDeps {
  readTicketBox?: (ticketIdRaw: Uint8Array) => Promise<TicketRecord | null>
  getChainTimeSeconds?: () => Promise<number>
  loadNonTerminalTickets?: () => Promise<PersistedTicket[]>
  deleteTicket?: (ticketId: string) => Promise<void>
  composeRefundInactive?: typeof composeRefundInactive
  composeSettle?: typeof composeSettle
  getOperatorPaymentAddr?: (operatorId: bigint) => Promise<string>
  getSessionTxContext?: typeof getActiveSessionTxContext
  /** Gate the balance refresh on the disbursing tx confirming on chain.
   *  Defaults to the real `waitForSettleConfirmation`; overridden in tests. */
  waitForSettleConfirmation?: (txid: string) => Promise<void>
  /** Fired after a refund / re-settle has CONFIRMED — re-reads the sidebar
   *  vUSDC balance now that the disbursement has posted. Defaults to
   *  invalidating the `['balance']` query family (no-op before the React
   *  tree mounts the QueryClient). Mirrors persistence-listeners' balance
   *  signal so the reconciler-recovered path refreshes consistently with
   *  the live ack-settle path. */
  onBalanceMaybeChanged?: () => void
  intervalMs?: number
  /** Optional logger override (tests). */
  logger?: {
    warn?: (msg: string, cause?: unknown) => void
    debug?: (msg: string, cause?: unknown) => void
  }
}

export function decideTicketAction(
  local: PersistedTicket,
  box: TicketRecord | null,
  chainTimeSeconds: number,
  nowMs: number,
): ReconcileAction {
  // A malformed updatedAt reads as long ago, past the grace, so a legacy row
  // can never be wedged out of a resettle.
  const updatedAt = Date.parse(local.updatedAt)
  const settle = settleArgsOf(local)
  return decideTicket(
    {
      status: local.localStatus === 'settle-pending' ? 'settle_pending' : 'open',
      expiresAt: local.expiresAt * 1000,
      updatedAt: Number.isNaN(updatedAt) ? 0 : updatedAt,
      ...(settle ? { settle } : {}),
    },
    box,
    { nowMs, chainMs: chainTimeSeconds * 1000 },
  )
}

// The receipt values a settle-pending row pinned, or undefined when any it
// needs is missing or malformed: without them a re-fire can't send the values
// the contract matches against the operator's claim.
function settleArgsOf(local: PersistedTicket): SettleArgs | undefined {
  if (
    local.amountCharged === undefined ||
    local.receiptDigestB64 === undefined ||
    local.ttftMs === undefined ||
    local.decodeMs === undefined ||
    local.inputTokens === undefined ||
    local.outputTokens === undefined
  ) {
    return undefined
  }
  try {
    return {
      amountCharged: BigInt(local.amountCharged),
      receiptDigest: base64Decode(local.receiptDigestB64),
      ttftMs: BigInt(local.ttftMs),
      decodeMs: BigInt(local.decodeMs),
      inputTokens: BigInt(local.inputTokens),
      outputTokens: BigInt(local.outputTokens),
      // A record persisted before the usage-type ABI lacks these; None (0) is
      // right for the plain-token settles it predates. Against a box a current
      // node first-halfed with real types, the claim then doesn't match and
      // nothing is re-fired, which would have frozen it.
      outputUsageType: usageTypeOf(local.outputUsageType),
      auxOutputUsageType: usageTypeOf(local.auxOutputUsageType),
      auxOutputCount: local.auxOutputCount ? BigInt(local.auxOutputCount) : 0n,
    }
  } catch {
    return undefined
  }
}

// A usage type is one byte on the box; anything else throws, as a malformed
// count does.
function usageTypeOf(s: string | undefined): number {
  if (!s) return 0
  const n = BigInt(s)
  if (n < 0n || n > 255n) throw new RangeError(`usage type ${s}`)
  return Number(n)
}

/**
 * Start the reconciler. Returns a stop function — caller wires it to
 * the session-unlock lifecycle (`provider.tsx`). Idempotent on the
 * in-flight latch so a slow sweep doesn't overlap a tick.
 */
export function startTicketReconciler(deps: TicketReconcilerDeps = {}): () => void {
  const readBox = deps.readTicketBox ?? defaultReadTicketBox
  const getChainTime = deps.getChainTimeSeconds ?? defaultGetChainTimeSeconds
  const loadTickets = deps.loadNonTerminalTickets ?? defaultLoadNonTerminalTickets
  const deleteOne = deps.deleteTicket ?? defaultDeleteTicket
  const refund = deps.composeRefundInactive ?? composeRefundInactive
  const settle = deps.composeSettle ?? composeSettle
  const resolveOpAddr = deps.getOperatorPaymentAddr ?? getOperatorPaymentAddr
  const getSession = deps.getSessionTxContext ?? getActiveSessionTxContext
  const awaitConfirmation = deps.waitForSettleConfirmation ?? waitForSettleConfirmation
  const onBalanceMaybeChanged = deps.onBalanceMaybeChanged ?? requestBalanceRefresh
  const intervalMs = deps.intervalMs ?? DEFAULT_SWEEP_INTERVAL_MS
  const logWarn = deps.logger?.warn ?? ((msg, cause) => console.warn(msg, cause))
  const logDebug = deps.logger?.debug ?? ((msg, cause) => console.debug(msg, cause))

  let stopped = false
  let inFlight = false

  const sweep = async (): Promise<void> => {
    if (stopped) return
    if (inFlight) return
    inFlight = true
    try {
      const session = getSession()
      if (!session) return // locked — defer to the next tick

      let rows: PersistedTicket[]
      try {
        rows = await loadTickets()
      } catch (err) {
        logWarn('[zs/reconciler] load failed', err)
        return
      }
      if (rows.length === 0) return

      let chainTime: number
      try {
        chainTime = await getChainTime()
      } catch (err) {
        logWarn('[zs/reconciler] chain time failed', err)
        return
      }

      // The chain time is read once per sweep but each row is decided on a
      // current clock, advanced by the wall time spent since: a row waits on
      // the box reads and submits of the rows before it, and a settle decided
      // on a stale clock can land after the deadline and revert.
      const chainReadAtMs = Date.now()

      for (const row of rows) {
        if (stopped) break
        // The session can lock mid-sweep; re-check before each tx. The payer
        // signer is resolved by the escrow leaf calls from the runtime
        // mapping registered at session-unlock — no per-sweep rebuild here.
        if (!getSession()) break
        if (row.payer !== session.payerAddress) continue
        await reconcileOne(row, {
          readBox,
          chainTime,
          chainReadAtMs,
          deleteOne,
          refund,
          settle,
          resolveOpAddr,
          awaitConfirmation,
          onBalanceMaybeChanged,
          payerAddress: session.payerAddress,
          logWarn,
          logDebug,
        })
      }
    } finally {
      inFlight = false
    }
  }

  // Startup sweep + interval. Use `void` to discard the promise — the
  // sweep handles its own errors.
  void sweep()
  const timer = setInterval(() => void sweep(), intervalMs)

  return () => {
    stopped = true
    clearInterval(timer)
  }
}

interface ReconcileOneDeps {
  readBox: (ticketIdRaw: Uint8Array) => Promise<TicketRecord | null>
  /** The chain's latest timestamp (s), as read at chainReadAtMs (wall clock). */
  chainTime: number
  chainReadAtMs: number
  deleteOne: (ticketId: string) => Promise<void>
  refund: typeof composeRefundInactive
  settle: typeof composeSettle
  resolveOpAddr: (operatorId: bigint) => Promise<string>
  awaitConfirmation: (txid: string) => Promise<void>
  onBalanceMaybeChanged: () => void
  payerAddress: string
  logWarn: (msg: string, cause?: unknown) => void
  logDebug: (msg: string, cause?: unknown) => void
}

// After a refund / re-settle has been broadcast, wait for it to confirm on
// chain and then refresh the balance — the disbursement (full refund or the
// unused-reserve portion) only posts once the group commits, so refreshing on
// submit would read the pre-disbursement figure. Best-effort and never throws:
// the caller fires it detached (`void`) so the confirmation wait doesn't block
// the sweep, and it owns its own error logging.
async function confirmAndRefreshBalance(
  deps: Pick<ReconcileOneDeps, 'awaitConfirmation' | 'onBalanceMaybeChanged' | 'logWarn'>,
  ticketId: string,
  txid: string,
): Promise<void> {
  try {
    await deps.awaitConfirmation(txid)
  } catch (err) {
    deps.logWarn('[zs/reconciler] confirmation wait failed; skipping balance refresh', {
      ticketId,
      txid,
      cause: err,
    })
    return
  }
  try {
    deps.onBalanceMaybeChanged()
  } catch (err) {
    deps.logWarn('[zs/reconciler] balance refresh threw', { ticketId, cause: err })
  }
}

async function reconcileOne(row: PersistedTicket, deps: ReconcileOneDeps): Promise<void> {
  let ticketIdRaw: Uint8Array
  try {
    ticketIdRaw = base64Decode(row.ticketId)
  } catch (err) {
    deps.logWarn('[zs/reconciler] decode ticket id failed', err)
    return
  }

  let box: TicketRecord | null
  try {
    box = await deps.readBox(ticketIdRaw)
  } catch (err) {
    deps.logWarn('[zs/reconciler] readTicketBox failed', err)
    return
  }

  const nowMs = Date.now()
  const chainTime = deps.chainTime + (nowMs - deps.chainReadAtMs) / 1000
  const action = decideTicketAction(row, box, chainTime, nowMs)
  deps.logDebug('[zs/reconciler] decision', { ticketId: row.ticketId, action })

  switch (action) {
    case 'wait':
      return
    case 'settleLapsed':
      // No compose for settleLapsed yet: the node's own driver normally makes
      // it, and until then the row waits as it did before.
      return
    case 'acceptZeroClaim':
      // A node's $0 claim, which the SDK's reconciler finalizes early to free
      // the pool slot. Not carried out here: these pre-SDK rows hold no slot
      // worth freeing, and the node's lapse ends the ticket at the same $0.
      return
    case 'freeze':
      // An operator claim above this row's receipt. Not carried out here: a
      // freeze locks the escrow until the protocol admin resolves it, and on a
      // contract without resolveFrozen it locks it for good, a gate only the
      // SDK's reconciler checks. The row waits, as it did before the SDK
      // proposed freezing, so the operator can still lapse its claim, which
      // pays the claimed amount. Nothing writes these pre-SDK rows any more,
      // so their settle windows have long closed and this is not expected to
      // run.
      deps.logWarn('[zs/reconciler] operator claim exceeds the receipt; not freezing', {
        ticketId: row.ticketId,
      })
      return
    case 'forget':
      try {
        await deps.deleteOne(row.ticketId)
      } catch (err) {
        deps.logWarn('[zs/reconciler] deleteTicket failed', err)
      }
      return
    case 'refundInactive':
      try {
        const result = await deps.refund({
          ticketIdRaw,
          payerAddress: deps.payerAddress,
        })
        deps.logDebug('[zs/reconciler] refundInactive submitted', {
          ticketId: row.ticketId,
          txid: result.txid,
        })
        // The refund disburses the escrowed USDC back to the payer; refresh
        // the balance once it confirms. Detached so the ~30s confirmation
        // wait doesn't block the sequential sweep (the reconciler's stated
        // fire-and-forget posture); the helper owns its own errors.
        void confirmAndRefreshBalance(deps, row.ticketId, result.txid)
      } catch (err) {
        deps.logWarn('[zs/reconciler] refundInactive failed', err)
      }
      return
    case 'settle': {
      // The decision re-fires only a row whose receipt values were pinned at
      // receipt time, so these are the values it matched against the box.
      const args = settleArgsOf(row)
      if (!args) {
        deps.logWarn('[zs/reconciler] settle decided without pinned args', row.ticketId)
        return
      }
      try {
        const operatorPaymentAddr = await deps.resolveOpAddr(BigInt(row.operatorId))
        const result = await deps.settle({
          ticketIdRaw,
          maxPrice: BigInt(row.maxPrice),
          ...args,
          outputUsageType: BigInt(args.outputUsageType),
          auxOutputUsageType: BigInt(args.auxOutputUsageType),
          payerAddress: deps.payerAddress,
          operatorPaymentAddr,
        })
        deps.logDebug('[zs/reconciler] composeSettle re-fired', {
          ticketId: row.ticketId,
          txid: result.txid,
        })
        // settle() refunds the unused reserve to the payer; refresh the
        // balance once it confirms. Detached so the ~30s confirmation wait
        // doesn't block the sequential sweep; the helper owns its own errors.
        void confirmAndRefreshBalance(deps, row.ticketId, result.txid)
      } catch (err) {
        deps.logWarn('[zs/reconciler] composeSettle re-fire failed', err)
      }
      return
    }
    default: {
      // An action the SDK adds is a type error here rather than a silent no-op.
      const unhandled: never = action
      deps.logWarn('[zs/reconciler] unhandled action', unhandled)
    }
  }
}
