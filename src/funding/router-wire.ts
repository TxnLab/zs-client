import type { SwapQuote, SwapTransaction } from '@txnlab/haystack-router'

/**
 * Shared wire shapes and input validation for the Haystack Router fetchers.
 *
 * Two implementations sit on top of this module — {@link ./router-server}
 * (the `createServerFn` pair the Vercel build uses, holding the server-only
 * `HAY_ROUTER_API_KEY`) and {@link ./router-client} (the browser-side pair the
 * static IPFS build uses, holding the free non-secret tracking key). They are
 * siblings rather than one depending on the other, and both run the validators
 * and serialisers here, so the two paths validate identically and return
 * byte-identical shapes. `./router` selects between them.
 *
 * The serialised shape exists because of the server-fn boundary: bigint fields
 * (`SwapQuote.quote`, `SwapQuote.amount`) become decimal strings, and the
 * client coerces them back via {@link deserializeSwapQuote}. It intentionally
 * drops `SwapQuote.timing` and narrows `SwapTransaction.logicSigBlob` /
 * `SwapTransaction.signature.value` to JSON-shaped values — those are `unknown`
 * in the SDK types and the TanStack Start serialization checker rejects raw
 * `unknown`. The actual JSON payload is preserved verbatim; only the type
 * narrows. The client path round-trips through the same shape even though it
 * crosses no boundary: matching exactly is what lets the `convert.ts` call
 * sites stay agnostic about which implementation they reached.
 */

/**
 * The free-tier tracking key published in `@txnlab/haystack-router`'s own
 * JSDoc as the example key, and the default on both paths. Baking it into the
 * bundle is deliberate and is NOT a loosening of the `VITE_FUNDER_MNEMONIC`
 * rule that `vite.config.ts` enforces: that guard's reasoning is *immutable
 * bundle + unrotatable + custodies real value*, and this key fails only the
 * first two clauses. It authorizes no privileged operation, moves no funds, and
 * is already public.
 */
export const FREE_TIER_ROUTER_API_KEY = '1b72df7e-1131-4449-8ce1-29b79dd3f51e'

type JsonLike = string | number | boolean | null | JsonLike[] | { [k: string]: JsonLike }

export type SerializedSwapQuote = Omit<SwapQuote, 'quote' | 'amount' | 'timing'> & {
  /** SwapQuote.quote (bigint) serialised as decimal string. */
  quote: string
  /** SwapQuote.amount (bigint) serialised as decimal string. */
  amount: string
}

export interface WireSwapTransaction {
  data: string
  group: string
  logicSigBlob: JsonLike | false
  signature: { type: 'logic_signature' | 'secret_key'; value: JsonLike } | false
}

/**
 * What callers actually hand the fetchers. Amounts arrive as decimal strings
 * (they are bigints on the caller's side and cannot cross the server-fn
 * boundary as such); the validators below coerce them.
 */
export interface SwapQuoteInputRaw {
  fromASAID: string | number
  toASAID: string | number
  amount: string | number
  address?: string
}

/** @see SwapQuoteInputRaw */
export interface SwapTxnsInputRaw {
  quote: SerializedSwapQuote
  address: string
  slippage: number
}

/** Input accepted by both `fetchSwapQuote` implementations, post-validation. */
export interface SwapQuoteInput {
  fromASAID: bigint
  toASAID: bigint
  amount: bigint
  address?: string
}

/** Input accepted by both `fetchSwapTxns` implementations, post-validation. */
export interface SwapTxnsInput {
  quote: SerializedSwapQuote
  address: string
  slippage: number
}

export function deserializeSwapQuote(q: SerializedSwapQuote): SwapQuote {
  return { ...q, quote: BigInt(q.quote), amount: BigInt(q.amount) }
}

export function serializeSwapQuote(q: SwapQuote): SerializedSwapQuote {
  const { timing: _drop, ...rest } = q
  return { ...rest, quote: q.quote.toString(), amount: q.amount.toString() }
}

export function toWireSwapTxns(txns: SwapTransaction[]): WireSwapTransaction[] {
  return txns.map((t) => ({
    data: t.data,
    group: t.group,
    logicSigBlob: t.logicSigBlob as WireSwapTransaction['logicSigBlob'],
    signature: t.signature as WireSwapTransaction['signature'],
  }))
}

function parseAsaId(v: unknown, field: string): bigint {
  if (typeof v === 'string' && /^\d+$/.test(v)) return BigInt(v)
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return BigInt(v)
  throw new Error(`${field} must be a non-negative integer (string or number)`)
}

function parseBigUint(v: unknown, field: string): bigint {
  if (typeof v === 'string' && /^\d+$/.test(v)) {
    const b = BigInt(v)
    if (b <= 0n) throw new Error(`${field} must be > 0`)
    return b
  }
  if (typeof v === 'number' && Number.isInteger(v) && v > 0) return BigInt(v)
  throw new Error(`${field} must be a positive integer (string or number)`)
}

/** Validates+coerces `fetchSwapQuote` input. Shared by both implementations. */
export function parseSwapQuoteInput(input: unknown): SwapQuoteInput {
  if (typeof input !== 'object' || input === null) {
    throw new Error('input is required')
  }
  const o = input as Record<string, unknown>
  const fromASAID = parseAsaId(o.fromASAID, 'fromASAID')
  const toASAID = parseAsaId(o.toASAID, 'toASAID')
  const amount = parseBigUint(o.amount, 'amount')
  const address = typeof o.address === 'string' && o.address.length === 58 ? o.address : undefined
  return { fromASAID, toASAID, amount, address }
}

/** Validates+coerces `fetchSwapTxns` input. Shared by both implementations. */
export function parseSwapTxnsInput(input: unknown): SwapTxnsInput {
  if (typeof input !== 'object' || input === null) {
    throw new Error('input is required')
  }
  const o = input as Record<string, unknown>
  const quoteRaw = o.quote
  if (typeof quoteRaw !== 'object' || quoteRaw === null) {
    throw new Error('quote is required')
  }
  const address = String(o.address ?? '').trim()
  if (address.length !== 58) {
    throw new Error('address must be a 58-char Algorand address')
  }
  const slippage = Number(o.slippage)
  if (!Number.isFinite(slippage) || slippage < 0 || slippage > 100) {
    throw new Error('slippage must be a number in [0, 100]')
  }
  const q = quoteRaw as Record<string, unknown>
  if (typeof q.quote !== 'string' || typeof q.amount !== 'string') {
    throw new Error('quote.quote and quote.amount must be strings')
  }
  return { quote: q as unknown as SerializedSwapQuote, address, slippage }
}
