/**
 * On-chain ticket-box reader for the payer-side ticket reconciler.
 *
 * Closely parallels `src/algorand/operators.ts::loadOperatorRecordOrNull`:
 * one `state.box.tickets.value()` call through the generated typed client,
 * with absent-box (404) classified as `null` rather than a thrown error.
 * The contract deletes the ticket box on settle-finalize, on
 * refundInactive, and when the protocol admin resolves a frozen ticket, so
 * once the ticket has expired (and no open can still land) an absent box
 * means the ticket is finished and the reconciler drops the local record.
 *
 * Status / pendingBy constants mirror `proto/go/escrow/tickets.go:20-31`
 * and the AVM contract source. They are wire-stable; bumping them is a
 * coordinated upgrade across contract + Go + client (the ts-proto package
 * does not currently export them, so we mirror inline with the citation
 * comment per the plan).
 *
 */

import { getAlgodClient, resolveAlgodConfig } from './algod.ts'
import { getEscrowClient } from './escrow.ts'
import type { TicketRecord } from '@txnlab/zerosignal/escrow-client'

export type { TicketRecord }

// Source: the STATUS_* constants in contracts/algorand/contracts/ZeroSignalEscrow.algo.ts
// and the escrow.Status* constants in proto/go/escrow/tickets.go.
// SETTLED / REFUNDED never appear on-chain — those terminal states
// present as an absent ticket box (the contract deletes the box on
// finalize / refund). Frozen tickets remain in the box with status=4 until
// the protocol admin resolves them; no payer call can change one, so the
// reconciler drops the local record.
// status / pendingBy are narrow arc4 ints on-chain (arc4.Uint8), which the
// generated client decodes as `number` — so these enum constants are `number`,
// not bigint.
export const STATUS_OPEN = 1
export const STATUS_SETTLED = 2
export const STATUS_REFUNDED = 3
export const STATUS_FROZEN = 4
export const STATUS_PENDING_SETTLE = 5

export const PENDING_NONE = 0
export const PENDING_BY_OPERATOR = 1
export const PENDING_BY_PAYER = 2

// Loose match for algod's "box not found" condition. Same classifier as
// `operators.ts::isBoxNotFound` — `getApplicationBoxByName` surfaces a
// missing box as a thrown Error whose message embeds the upstream 404
// and/or the literal phrase "box not found".
function isBoxNotFound(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const msg = err.message.toLowerCase()
  return msg.includes('404') || msg.includes('box not found')
}

/**
 * Read the on-chain ticket box for `ticketIdRaw` (16 raw bytes, the ticket
 * id the contract keys it by). Returns the ARC-56-decoded TicketRecord, or
 * `null` when the box is absent (terminal — the contract has already
 * settled or refunded). Propagates non-404 transport / decode errors.
 */
export async function readTicketBox(ticketIdRaw: Uint8Array): Promise<TicketRecord | null> {
  let rec: TicketRecord | undefined
  try {
    rec = await getEscrowClient().state.box.tickets.value(ticketIdRaw)
  } catch (err) {
    if (isBoxNotFound(err)) return null
    throw err
  }
  return rec ?? null
}

/**
 * Read the current chain time (Unix seconds) from the latest confirmed
 * round's header. The contract's refund-deadline math is against block
 * time, not wall-clock time, so the reconciler reads block time directly
 * to avoid skew with the validators that enforce the deadline.
 *
 * Implementation note: algosdk v3's `algod.block(round)` is hardcoded
 * to `format=msgpack`, which several public algod providers either
 * reject for browser fetches (CORS / unsupported `Accept` for binary)
 * or return a body the in-browser msgpack decode can't unwrap into a
 * fully-populated `BlockResponse`. We bypass that path and hit the
 * algod REST endpoint directly with `format=json` so the timestamp
 * decode is a single field read off plain JSON.
 *
 * One algod round-trip per sweep — the caller caches the result.
 */
export async function getChainTimeSeconds(): Promise<number> {
  const algod = getAlgodClient()
  const status = await algod.status().do()
  const lastRound = status.lastRound
  const { endpoint, token } = resolveAlgodConfig()
  const url = `${endpoint}/v2/blocks/${lastRound}?format=json`
  const res = await fetch(url, {
    headers: {
      Accept: 'application/json',
      ...(token ? { 'X-Algo-API-Token': token } : {}),
    },
  })
  if (!res.ok) {
    throw new Error(`algod: GET ${url} → ${res.status} ${res.statusText}`)
  }
  // algod's JSON form returns `{ block: { ts: number, ... }, cert: ... }`.
  // `ts` is Unix seconds (matches AVM's `Global.LatestTimestamp`).
  const body = (await res.json()) as { block?: { ts?: number } }
  const ts = body?.block?.ts
  if (ts === undefined || ts === null) {
    throw new Error('algod: block response missing header timestamp')
  }
  return ts
}
