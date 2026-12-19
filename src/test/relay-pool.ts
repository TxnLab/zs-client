// Seats a relay pool the way the app does: the pool itself, and the catalog
// rows it was projected from, which is where relay reputation reads whether a
// target was independently reachable.

import type { Operator as SelectionOperator } from '@txnlab/zs-proto/selection'

import {
  __resetActiveOperatorBindingForTests,
  setRelayOperators,
} from '../operators/active-binding.ts'
import type { CatalogRow } from '../operators/catalog.ts'
import { setCatalogSnapshot } from '../operators/catalog-snapshot.ts'

/** Clears the active binding, the relay pool and the catalog it came from. */
export function resetRelayPool(): void {
  __resetActiveOperatorBindingForTests()
  setCatalogSnapshot([])
}

export function seatRelayPool(ops: SelectionOperator[]): void {
  setRelayOperators(ops)
  setCatalogSnapshot(
    ops.map(
      (o): CatalogRow => ({
        operator: {
          id: BigInt(o.id),
          nodeId: BigInt(o.node_id),
          ownerAddr: o.owner_addr,
          signingAddr: '',
          signingPubKey: new Uint8Array(32),
          nfdAppId: 0n,
          baseUrl: o.base_url,
        },
        models: o.models,
        modelInfos: new Map(),
        builtinTools: [],
        reachability: o.reachable ? 'ok' : 'failing',
      }),
    ),
  )
}
