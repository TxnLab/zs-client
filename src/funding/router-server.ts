import { createServerFn } from '@tanstack/react-start'
import { RouterClient } from '@txnlab/haystack-router'

import {
  FREE_TIER_ROUTER_API_KEY,
  deserializeSwapQuote,
  parseSwapQuoteInput,
  parseSwapTxnsInput,
  serializeSwapQuote,
  toWireSwapTxns,
  type SerializedSwapQuote,
  type SwapQuoteInput,
  type SwapTxnsInput,
  type WireSwapTransaction,
} from './router-wire'

/**
 * Server-side wrapper around the Haystack Router SDK, used by the Vercel
 * build and the dev server. The router's API key is read from
 * `HAY_ROUTER_API_KEY` (note: no VITE_ prefix — this MUST NOT leak into the
 * client bundle), or is the free tracking key when that is unset. The browser
 * calls these two server fns instead of holding the key itself: one to fetch a
 * quote, one to fetch the unsigned swap transactions. Signing + submission
 * stay client-side via SwapComposer.
 *
 * The static IPFS build has no server to host these, and reaches the router
 * directly from the browser with the free non-secret tracking key instead —
 * see `./router-client`. `./router` selects between the two; the wire shapes
 * and validators both share live in `./router-wire`.
 */

let cachedRouter: RouterClient | undefined

function getServerRouterClient(): RouterClient {
  if (cachedRouter) return cachedRouter
  // A checkout run with nothing set is on mainnet, where the convert path has no
  // stub, so without a key of its own it swaps on the free one, as the static
  // build does.
  const apiKey = process.env.HAY_ROUTER_API_KEY || FREE_TIER_ROUTER_API_KEY
  cachedRouter = new RouterClient({ apiKey })
  return cachedRouter
}

/**
 * Fetches a Haystack Router quote for a swap. Returns a serialised
 * SwapQuote — bigints become decimal strings; call
 * {@link deserializeSwapQuote} on the client before handing it to
 * SwapComposer.
 */
export const fetchSwapQuote = createServerFn({ method: 'POST' })
  .validator((input: unknown): SwapQuoteInput => parseSwapQuoteInput(input))
  .handler(async ({ data }): Promise<SerializedSwapQuote> => {
    const router = getServerRouterClient()
    const quote = await router.newQuote({
      fromASAID: data.fromASAID,
      toASAID: data.toASAID,
      amount: data.amount,
      address: data.address,
    })
    return serializeSwapQuote(quote)
  })

/**
 * Fetches the unsigned swap transactions for a previously-fetched quote.
 * The returned `txns` array is shaped for direct hand-off to
 * `new SwapComposer({ quote, swapTxns, ... })` on the client.
 */
export const fetchSwapTxns = createServerFn({ method: 'POST' })
  .validator((input: unknown): SwapTxnsInput => parseSwapTxnsInput(input))
  .handler(async ({ data }): Promise<{ txns: WireSwapTransaction[] }> => {
    const router = getServerRouterClient()
    const quote = deserializeSwapQuote(data.quote)
    const res = await router.fetchSwapTransactions({
      quote,
      address: data.address,
      slippage: data.slippage,
    })
    return { txns: toWireSwapTxns(res.txns) }
  })
