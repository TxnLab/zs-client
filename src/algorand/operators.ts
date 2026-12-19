/**
 * The routable node type the chat path addresses, and the operator payout
 * lookup the reconciler needs. The node list itself is the SDK registry's
 * (operators/discovery.ts); this module reads one operator box, through the
 * generated ZeroSignalEscrowClient, when a settle needs its owner.
 *
 * A page reload drops the module-level cache.
 */

import { ZsServerError } from '../stream/error-catalog.ts'

import { getAlgorandClient } from './algod.ts'
import { boundedMapSet } from '../operators/bounded-map.ts'
import { __resetEscrowAppIdCacheForTests, resolveEscrowAppId } from './escrow-app-id.ts'
import {
  ZeroSignalEscrowClient,
  type OperatorRecord as ContractOperatorRecord,
} from '@txnlab/zerosignal/escrow-client'

/**
 * A routable node — one running endpoint, the unit the chat client reserves
 * against and reaches, built from the registry's operator (catalog-rows.ts).
 * Merges the node box (signing key, base URL) with its operator's identity
 * (owner = payout + relay-diversity address, NFD). The seal recipient is NOT
 * carried here: mandatory forward secrecy seals only to the node's signed, live
 * ephemeral age key, which the registry verifies, so there is no on-chain age
 * recipient field.
 */
export interface RoutableNode {
  /** Operator id (uint64) — the contract's monotonic counter and `o:` box key. */
  id: bigint
  /** Node id (uint64) within `id` — the per-operator node counter and the
   *  `n:` compound box key's tail. */
  nodeId: bigint
  /** 58-char Algorand owner address. The contract pays this address out at
   *  settle time, and relay diversity keys on owner inequality. */
  ownerAddr: string
  /** 58-char Algorand NODE signing address — the expected Txn.sender on the
   *  node-pre-signed open() / settle() AppCalls (consensus-verified design). */
  signingAddr: string
  /** Raw 32-byte Ed25519 public key the NODE signs tickets/receipts with
   *  (== decoded signingAddr). */
  signingPubKey: Uint8Array
  /** Optional NFD app id for the operator's published name; 0n if unset. */
  nfdAppId: bigint
  /** NODE's HTTP base URL — the byte[248] slot sliced to baseUrlLen and
   *  trailing-NUL trimmed. */
  baseUrl: string
  /** This NODE's on-chain co-signed TTFT EWMA in ms (`NodeRecord.latencyEwmaMs`,
   *  EWMA(N=10) of time-to-first-token over settled tickets — a hardware-speed
   *  signal, GPU vs CPU). `0n` = no settled data yet. Optional so the many test
   *  fixtures that hand-build a node need not set it; `catalog-rows.ts` always does.
   *  Routing reads it for responsiveness banding (dispatch-candidates.ts). */
  ttftEwmaMs?: bigint
  /** This NODE's on-chain co-signed decode-throughput EWMA in tokens/sec
   *  (`NodeRecord.tokensPerSecEwma`, EWMA(N=10) of `outputTokens·1000/decodeMs`).
   *  `0n` = no settled data yet. Optional, like `ttftEwmaMs`. Routing folds it
   *  into the responsiveness score as a decode-time term. NOTE it's a per-node
   *  AGGREGATE across served models, and decode rate is model-size-dominated, so
   *  it's a noisier hardware proxy than TTFT (weighted lightly accordingly). */
  tokensPerSecEwma?: bigint
  /** The NODE's on-chain `staging` flag (`NodeRecord.staging`, uint8 → number):
   *  nonzero = staging, 0/absent = production. A staging node is held out of
   *  normal target selection unless the Model Routing "allow staging" toggle is
   *  on (see operators/routing-prefs.ts + dispatch-candidates/catalog filtering).
   *  Optional so the many test fixtures that hand-build a node need not set it;
   *  `catalog-rows.ts` always does. Absent is treated as production (0); the contract
   *  only writes 0/1 today, but the filters normalize any nonzero to staging to
   *  match the Go side's `!= 0` (see filterStaging). */
  staging?: number
}

/** Operator-level identity, cached separately from node boxes. */
interface OperatorIdentity {
  id: bigint
  ownerAddr: string
  status: number
  nfdAppId: bigint
}

function getEscrowClient(): ZeroSignalEscrowClient {
  return new ZeroSignalEscrowClient({
    algorand: getAlgorandClient(),
    appId: resolveEscrowAppId(),
  })
}

const operatorCache = new Map<string, OperatorIdentity>()

// Bound the identity cache so it doesn't grow without limit as the fleet churns
// (departed operators accumulating) on a long-lived tab. A cache miss is
// harmless — the accessor re-reads the box from chain — so this is a memory
// guardrail, not a correctness cache. High enough that a normal-size fleet never
// evicts.
const OPERATOR_CACHE_MAX = 2048

function operatorCacheKey(appId: bigint, operatorId: bigint): string {
  return `${appId}:${operatorId}`
}

// Loose match for algod's "box not found" condition. `getApplicationBoxByName`
// (the path the box `value()` accessors take under the hood) surfaces a missing
// box as a thrown Error whose message embeds the upstream 404 and/or the literal
// phrase "box not found"; either is enough to distinguish a legitimately-missing
// box from a transport failure we shouldn't treat as fail-closed cache material.
function isBoxNotFound(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const msg = err.message.toLowerCase()
  return msg.includes('404') || msg.includes('box not found')
}

function adaptOperatorIdentity(id: bigint, rec: ContractOperatorRecord): OperatorIdentity {
  return {
    id,
    ownerAddr: rec.owner,
    status: Number(rec.status),
    nfdAppId: rec.nfdAppId,
  }
}

async function loadOperatorIdentityOrNull(operatorId: bigint): Promise<OperatorIdentity | null> {
  const appId = resolveEscrowAppId()
  const key = operatorCacheKey(appId, operatorId)
  const hit = operatorCache.get(key)
  if (hit) return hit

  let rec: ContractOperatorRecord | undefined
  try {
    rec = await getEscrowClient().state.box.operators.value(operatorId)
  } catch (err) {
    if (isBoxNotFound(err)) return null
    throw err
  }
  if (!rec) return null
  const identity = adaptOperatorIdentity(operatorId, rec)
  boundedMapSet(operatorCache, key, identity, OPERATOR_CACHE_MAX)
  return identity
}

async function loadOperatorIdentity(operatorId: bigint): Promise<OperatorIdentity> {
  const identity = await loadOperatorIdentityOrNull(operatorId)
  if (identity === null) {
    throw new ZsServerError({
      code: 'operator_box_missing',
      message: `operator ${operatorId} not found on chain`,
      status: 502,
    })
  }
  return identity
}

/**
 * Returns the operator's 58-char Algorand owner address — the receiver of the
 * inner payment escrow.settle fires on the finalizing call. Operator-keyed
 * (payout is per-owner, not per-node).
 */
export async function getOperatorPaymentAddr(operatorId: bigint): Promise<string> {
  const op = await loadOperatorIdentity(operatorId)
  return op.ownerAddr
}

/** Test-only: drop the caches so the next call re-reads the boxes. */
export function __resetOperatorCacheForTests(): void {
  operatorCache.clear()
  __resetEscrowAppIdCacheForTests()
}
