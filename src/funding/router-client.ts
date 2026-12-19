import { RouterClient } from '@txnlab/haystack-router'

import {
  deserializeSwapQuote,
  parseSwapQuoteInput,
  parseSwapTxnsInput,
  serializeSwapQuote,
  toWireSwapTxns,
  type SerializedSwapQuote,
  type SwapQuoteInputRaw,
  type SwapTxnsInputRaw,
  type WireSwapTransaction,
} from './router-wire'

/**
 * Browser-side sibling to {@link ./router-server}, used by the static IPFS
 * build. Same two functions, same call signatures, same return shapes — the
 * `convert.ts` call sites cannot tell which one they reached.
 *
 * There is no server to proxy through in that build, so the router is called
 * directly from the page. This works because the Haystack Router is genuinely
 * browser-callable: the API key travels as a query param (GET /fetchQuote) or
 * a body field (POST /fetchExecuteSwapTxns) rather than a header, the router
 * serves `access-control-allow-origin: *`, and the SDK's only Node global
 * (`Buffer`, inside `SwapComposer`) is already polyfilled for the client build
 * by `vite.config.ts`. Signing and submission were always client-side, so this
 * moves only the two fetches. Verified end-to-end from the live
 * https://ipfs.zerosignal.ai origin.
 *
 * The client is constructed with `{ apiKey }` alone, exactly as the server
 * wrapper does, so every other knob (apiBaseUrl, algod endpoint, feeBps,
 * autoOptIn) takes the same SDK default on both paths and the outgoing request
 * shapes are identical.
 */

/**
 * The free-tier tracking key published in `@txnlab/haystack-router`'s own
 * JSDoc as the example key. Baking it into the bundle is deliberate and is NOT
 * a loosening of the `VITE_FUNDER_MNEMONIC` rule that `vite.config.ts`
 * enforces: that guard's reasoning is *immutable bundle + unrotatable +
 * custodies real value*, and this key fails only the first two clauses. It
 * authorizes no privileged operation, moves no funds, and is already public.
 *
 * `VITE_ZS_ROUTER_API_KEY` overrides it, so a ZeroSignal-specific key can be
 * swapped in later — for rate-limit attribution — without a code change.
 */
const FREE_TIER_ROUTER_API_KEY = '1b72df7e-1131-4449-8ce1-29b79dd3f51e'

function resolveApiKey(): string {
  const override = import.meta.env.VITE_ZS_ROUTER_API_KEY
  return typeof override === 'string' && override.length > 0 ? override : FREE_TIER_ROUTER_API_KEY
}

let cachedRouter: RouterClient | undefined

function getBrowserRouterClient(): RouterClient {
  if (cachedRouter) return cachedRouter
  cachedRouter = new RouterClient({ apiKey: resolveApiKey() })
  return cachedRouter
}

/** @see ./router-server#fetchSwapQuote */
export async function fetchSwapQuote(args: {
  data: SwapQuoteInputRaw
}): Promise<SerializedSwapQuote> {
  const data = parseSwapQuoteInput(args.data)
  const router = getBrowserRouterClient()
  const quote = await router.newQuote({
    fromASAID: data.fromASAID,
    toASAID: data.toASAID,
    amount: data.amount,
    address: data.address,
  })
  return serializeSwapQuote(quote)
}

/** @see ./router-server#fetchSwapTxns */
export async function fetchSwapTxns(args: {
  data: SwapTxnsInputRaw
}): Promise<{ txns: WireSwapTransaction[] }> {
  const data = parseSwapTxnsInput(args.data)
  const router = getBrowserRouterClient()
  const quote = deserializeSwapQuote(data.quote)
  const res = await router.fetchSwapTransactions({
    quote,
    address: data.address,
    slippage: data.slippage,
  })
  return { txns: toWireSwapTxns(res.txns) }
}

/**
 * Statuses that mean the router has refused this bundle's key rather than
 * hiccuped: unauthorized, forbidden, rate-limited. A published IPFS CID cannot
 * be patched, so these must degrade into a durable product state instead of a
 * silent retry loop — see `markSwapUnavailable` in `./autoswap-bus`.
 */
const ROUTER_REJECTION_STATUSES = new Set([401, 403, 429])

/**
 * Returns the HTTP status when `err` is a router key rejection, else null.
 *
 * Duck-typed on `{ name: 'HTTPError', status }` rather than `instanceof
 * HTTPError` so it survives an error crossing a chunk or being re-thrown.
 *
 * Only the client path can produce this: on the Vercel path the SDK throws
 * inside the server fn and the status is flattened away crossing the boundary,
 * so a rejection there degrades to the transient-retry path. That is the right
 * outcome — a Vercel deploy can be patched; a CID cannot.
 */
export function isRouterRejection(err: unknown): number | null {
  if (typeof err !== 'object' || err === null) return null
  const e = err as { name?: unknown; status?: unknown }
  if (e.name !== 'HTTPError') return null
  const status = e.status
  if (typeof status !== 'number' || !ROUTER_REJECTION_STATUSES.has(status)) return null
  return status
}
