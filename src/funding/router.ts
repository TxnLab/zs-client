import { isStaticBuild } from '../lib/build-target'
import * as client from './router-client'
import * as server from './router-server'
import type {
  SerializedSwapQuote,
  SwapQuoteInputRaw,
  SwapTxnsInputRaw,
  WireSwapTransaction,
} from './router-wire'

/**
 * Picks the Haystack Router implementation for this build target.
 *
 * A backed build (Vercel) proxies through the `createServerFn` pair in
 * `./router-server`, which holds the server-only `HAY_ROUTER_API_KEY`. The
 * static IPFS build has no server to host those, so it calls the router
 * straight from the browser via `./router-client` with the free non-secret
 * tracking key. Both expose the same signatures and shapes, so consumers
 * (`./convert`) never branch.
 *
 * Both implementations are imported statically. The server module already
 * shipped in the static bundle before this split — `convert.ts` has always
 * imported it directly — and `createServerFn` compiles to a client-side fetch
 * stub with the handler body stripped, so no secret follows it there.
 */

export function fetchSwapQuote(args: { data: SwapQuoteInputRaw }): Promise<SerializedSwapQuote> {
  return isStaticBuild() ? client.fetchSwapQuote(args) : server.fetchSwapQuote(args)
}

export function fetchSwapTxns(args: {
  data: SwapTxnsInputRaw
}): Promise<{ txns: WireSwapTransaction[] }> {
  return isStaticBuild() ? client.fetchSwapTxns(args) : server.fetchSwapTxns(args)
}

export { deserializeSwapQuote } from './router-wire'
export type { SerializedSwapQuote, WireSwapTransaction } from './router-wire'
