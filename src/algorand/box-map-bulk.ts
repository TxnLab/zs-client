/**
 * Bulk box-map reader — the efficient counterpart to the generated client's
 * `state.box.<map>.getMap()`.
 *
 * algokit-utils' `getMap()` does one `getApplicationBoxes` listing (names only)
 * and then ONE `getApplicationBoxByName` GET per box, fanned out via
 * `Promise.all` — `1 + N` round-trips to enumerate `N` boxes. algosdk 3.6's
 * `getApplicationBoxes` request builder gained `.prefix()` + `.include("values")`,
 * which return box names AND values filtered by prefix in a single paginated
 * call. This helper uses that path: one sweep per map (a few requests at most,
 * draining `nextToken`) instead of `1 + N`.
 *
 * The returned `Map` is byte-for-byte equivalent to what `getMap()` returns:
 * decoding goes through the identical ARC-56 path (`getABIDecodedValue` against
 * `APP_SPEC.structs`), and the box-name prefix / key-type / value-type are read
 * from the same `APP_SPEC.state.maps.box` metadata `getMap()` uses. So callers
 * swap which function they call, not how they consume the result.
 *
 * Bulk-only: there is no fallback to the per-box path. If an algod node ignored
 * `include=values`, `BoxDescriptor.value` comes back `undefined`; we throw a
 * clear error in that case rather than letting the decoder fail obscurely (or,
 * worse, silently producing empty/garbled records).
 */

import { getABIDecodedValue } from '@algorandfoundation/algokit-utils/types/app-arc56'
import algosdk from 'algosdk'

import { getAlgodClient } from './algod.ts'
import { resolveEscrowAppId } from './escrow-app-id.ts'
import {
  APP_SPEC,
  type NodeKey,
  type NodeRecord,
  type OperatorRecord,
  type TicketRecord,
} from '@txnlab/zerosignal/escrow-client'

/** The escrow contract's box-map names (ARC-56 `state.maps.box`). */
export type BoxMapName = 'tickets' | 'operators' | 'nodes'

/** Union of the per-map `Map` shapes — the implementation-signature return. */
type BoxMapResult =
  | Map<bigint, OperatorRecord>
  | Map<NodeKey, NodeRecord>
  | Map<Uint8Array, TicketRecord>

/**
 * Enumerate every box in `mapName` in a single paginated bulk read, returning a
 * `Map` keyed/valued exactly like the generated `state.box.<map>.getMap()`. The
 * return type is fixed per map name (no caller-supplied generics to get wrong):
 *   - `operators` → `Map<bigint, OperatorRecord>` (key decodes from `uint64`)
 *   - `nodes`     → `Map<NodeKey, NodeRecord>` (key decodes from the `NodeKey`
 *                   struct to `{ operatorId, nodeId }`)
 *   - `tickets`   → `Map<Uint8Array, TicketRecord>`
 */
export function getBoxMapBulk(mapName: 'operators'): Promise<Map<bigint, OperatorRecord>>
export function getBoxMapBulk(mapName: 'nodes'): Promise<Map<NodeKey, NodeRecord>>
export function getBoxMapBulk(mapName: 'tickets'): Promise<Map<Uint8Array, TicketRecord>>
export async function getBoxMapBulk(mapName: BoxMapName): Promise<BoxMapResult> {
  const meta = APP_SPEC.state.maps.box[mapName]
  // The map's box-name prefix (e.g. operators `o:`, nodes `n:`), stored b64 in
  // the spec — the same prefix algokit-utils slices off before key-decoding.
  const prefix = algosdk.base64ToBytes(meta.prefix ?? '')
  const algod = getAlgodClient()
  const appId = resolveEscrowAppId()

  const out = new Map<unknown, unknown>()
  let next: string | undefined
  do {
    const page = await algod
      .getApplicationBoxes(appId)
      .prefix(prefix)
      .include('values')
      .next(next)
      .do()
    for (const box of page.boxes) {
      if (box.value === undefined) {
        // Bulk-only contract: a name with no value means the node ignored
        // `include=values`. Fail loud instead of decoding `undefined`.
        throw new Error(
          `getBoxMapBulk("${mapName}"): algod returned a box name with no value — ` +
            `the node may not support the ?include=values bulk box read`,
        )
      }
      // algosdk has already base64-decoded `name`/`value` to Uint8Array.
      const key = getABIDecodedValue(box.name.slice(prefix.length), meta.keyType, APP_SPEC.structs)
      const value = getABIDecodedValue(box.value, meta.valueType, APP_SPEC.structs)
      out.set(key, value)
    }
    next = page.nextToken
  } while (next)
  return out as BoxMapResult
}
