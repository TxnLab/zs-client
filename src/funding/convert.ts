import { SwapComposer, type SwapTransaction } from '@txnlab/haystack-router'
import {
  base64ToBytes,
  bytesToBase64,
  decodeSignedTransaction,
  decodeUnsignedTransaction,
  encodeUnsignedTransaction,
} from 'algosdk'

import { getAlgodClient, resolveAlgodConfig } from '../algorand/algod'
import { resolveUsdcAssetId } from '../algorand/escrow'
import { makeAccountTransactionSigner } from '../algorand/signer'
import type { Signer } from '../auth/sign-submit'
import { submitUsdcOptIn } from './balances'
import {
  deserializeSwapQuote,
  fetchSwapQuote,
  fetchSwapTxns,
  type SerializedSwapQuote,
  type WireSwapTransaction,
} from './router'

export interface ConvertQuote {
  algoMicroalgos: bigint
  estimatedUsdcBaseUnits: bigint
  pricePerAlgo: number
}

export interface ConvertResult {
  algoMicroalgos: bigint
  usdcBaseUnits: bigint
}

const ALGO_DECIMALS = 6
const USDC_DECIMALS = 6
const STUB_PRICE_PER_ALGO = 0.18
const ALGO_ASSET_ID = 0n
export const DEFAULT_SLIPPAGE_PCT = 1

/**
 * Floor balance kept in ALGO during a swap. Covers 0.1 ALGO MBR for the
 * USDC opt-in + 0.1 ALGO base account MBR + ~0.1 ALGO buffer for router
 * inner-tx fees and slippage headroom.
 */
export const ALGO_RESERVE_MICROALGOS = 300_000n

/**
 * Autoswap thresholds. The watcher keeps the deposit account at
 * AUTOSWAP_TARGET_MICROALGOS, sweeping ALGO→USDC when the balance climbs
 * over AUTOSWAP_HIGH_TRIGGER_MICROALGOS and refilling USDC→ALGO when it
 * drops under AUTOSWAP_LOW_TRIGGER_MICROALGOS. The hysteresis gap avoids
 * tiny uneconomic swaps and oscillation around the target.
 */
export const AUTOSWAP_TARGET_MICROALGOS = 1_000_000n
export const AUTOSWAP_HIGH_TRIGGER_MICROALGOS = 1_100_000n
export const AUTOSWAP_LOW_TRIGGER_MICROALGOS = 500_000n

/**
 * ALGO the emergency reserve has to be able to buy back — the *unfreeze*
 * minimum, deliberately decoupled from AUTOSWAP_TARGET_MICROALGOS. The refill
 * still fires toward the target whenever USDC allows (that is float policy);
 * this is only what the reserve guarantees is always purchasable.
 *
 * Validated arithmetic (2026-08-03):
 * - Operators pool every per-turn fee. open()'s payer leg is asserted fee = 0
 *   before signing, and the atomic settle group's payer ack is fee = 0 against
 *   the operator's 6×minFee. User-side ALGO buys swap-group fees, one-time
 *   opt-ins, ticket-box MBR, and the rare payer-signed standalone-settle
 *   fallback (~0.005 ALGO) — not ordinary turns.
 * - The account's own min balance is 0.471 ALGO (base 0.1 + USDC ASA 0.1 +
 *   escrow local-state 0.271), and readAccountBalances reports the RAW balance,
 *   so at the 0.5 low trigger the account still holds ~0.029 ALGO of free ALGO
 *   (~29 minFees). The rescue is small; the true worst-case deficit is 0.529
 *   ALGO, never the full 1.0 the reserve used to price.
 * - Ticket-slot MBR never lands here: ensureMbrDeposit runs inside the forward
 *   sweep arm only (ALGO > high trigger), so a starved account never reaches it.
 * - A swap group costs ~0.004 ALGO whatever its size, so refills below ~0.1
 *   ALGO go fee-dominated (>4%). 0.2 ALGO sits comfortably above that bound at
 *   ~2% and buys ~50 swap groups of headroom.
 */
export const UNFREEZE_DEFICIT_MICROALGOS = 200_000n

/**
 * USDC emergency reserve — swap fuel that guarantees the reverse refill above
 * (ALGO < AUTOSWAP_LOW_TRIGGER → USDC→ALGO) can always fire. The tiered
 * low-balance gate subtracts this from the raw USDC balance to get the
 * *spendable* balance, so inference can never drain USDC to a point where the
 * refill has nothing left to swap and an account with its MBR locked up is
 * frozen below fee level.
 *
 * `FIXED_MIN_USDC_RESERVE_MICROUSDC` is the cold-start fallback (no ALGO/USD
 * rate seen yet) and the floor; `EMERGENCY_RESERVE_MARGIN_BPS` (1.25×) pads
 * UNFREEZE_DEFICIT_MICROALGOS priced against the last-seen ALGO/USD rate. The
 * two cross over at $0.40/ALGO — below that the floor dominates.
 *
 * Note the refill's half-of-USDC safety brake: a reserve R delivers at most
 * R/2 of ALGO in one swap (then R/4, R/8… on later ticks, ≈ R ÷ price in
 * total). Even the thinnest case — the $0.10 floor at a pessimistic $1/ALGO —
 * buys 0.05 ALGO, enough to clear the low trigger in one swap. That is why the
 * margin stays at 1.25× rather than being fattened to offset the brake: the
 * reserve guarantees an unfreeze, and comfort buffering is the target's job.
 *
 * All values microUSDC (6 decimals).
 */
export const FIXED_MIN_USDC_RESERVE_MICROUSDC = 100_000n
export const EMERGENCY_RESERVE_MARGIN_BPS = 12_500n

export function maxConvertibleMicroalgos(algoMicroalgos: bigint): bigint {
  if (algoMicroalgos <= ALGO_RESERVE_MICROALGOS) return 0n
  return algoMicroalgos - ALGO_RESERVE_MICROALGOS
}

export interface QuoteConvertOptions {
  /** Required on mainnet; ignored on testnet/localnet (stub price). */
  address?: string
  /** Used to abort an in-flight router request when the input changes. */
  signal?: AbortSignal
}

/**
 * Returns an estimated USDC output for the given ALGO input.
 *
 * On mainnet this hits Haystack Router for a live route price. On
 * testnet/localnet the router is unavailable, so we fall back to a flat
 * STUB_PRICE_PER_ALGO purely so the demo flow has a number to render.
 */
export async function quoteConvert(
  algoMicroalgos: bigint,
  options: QuoteConvertOptions = {},
): Promise<ConvertQuote> {
  if (algoMicroalgos <= 0n) {
    return { algoMicroalgos, estimatedUsdcBaseUnits: 0n, pricePerAlgo: 0 }
  }

  const cfg = resolveAlgodConfig()
  if (cfg.network !== 'mainnet') {
    return stubQuote(algoMicroalgos)
  }

  const usdcAssetId = await resolveUsdcAssetId()
  const quote = await fetchSwapQuote({
    data: {
      fromASAID: ALGO_ASSET_ID.toString(),
      toASAID: usdcAssetId.toString(),
      amount: algoMicroalgos.toString(),
      address: options.address,
    },
  })
  if (options.signal?.aborted) {
    throw new DOMException('aborted', 'AbortError')
  }

  const usdcOut = BigInt(quote.quote)
  const pricePerAlgo =
    Number(usdcOut) / 10 ** USDC_DECIMALS / (Number(algoMicroalgos) / 10 ** ALGO_DECIMALS)

  return {
    algoMicroalgos,
    estimatedUsdcBaseUnits: usdcOut,
    pricePerAlgo,
  }
}

const ONE_ALGO_MICROALGOS = 1_000_000n

/**
 * Fetches the ALGO→USDC unit rate from a synthetic 1-ALGO router quote.
 *
 * Used by surfaces that want a "what is X ALGO worth?" display for amounts
 * too small to swap (where fee-adjusted quotes would round to $0). The
 * caller multiplies the returned rate by their actual balance.
 *
 * On testnet/localnet falls back to STUB_PRICE_PER_ALGO.
 */
export async function quoteAlgoUsdcRate(options: QuoteConvertOptions = {}): Promise<number> {
  const quote = await quoteConvert(ONE_ALGO_MICROALGOS, options)
  return quote.pricePerAlgo
}

function stubQuote(algoMicroalgos: bigint): ConvertQuote {
  const algoUnits = Number(algoMicroalgos) / 10 ** ALGO_DECIMALS
  const usdcUnits = algoUnits * STUB_PRICE_PER_ALGO
  const estimatedUsdcBaseUnits = BigInt(Math.floor(usdcUnits * 10 ** USDC_DECIMALS))
  return {
    algoMicroalgos,
    estimatedUsdcBaseUnits,
    pricePerAlgo: STUB_PRICE_PER_ALGO,
  }
}

export interface ConvertOptions {
  signer: Signer
  address: string
  algoMicroalgos: bigint
  needsOptIn: boolean
  /** 0–100, default 1 (= 1%). */
  slippagePct?: number
  onStage?: (stage: ConvertStage) => void
}

export type ConvertStage = 'preparing' | 'opting-in' | 'swapping' | 'confirming' | 'done'

/**
 * Converts ALGO → vUSDC, leaving ALGO_RESERVE_MICROALGOS behind for gas.
 *
 * Mainnet: routes the swap through Haystack Router (DEX aggregator).
 * Testnet/localnet: router is unavailable, so we run the opt-in (real)
 * and simulate the swap leg with a delay so the demo flow stays clickable.
 */
export async function convertAlgoToUsdc(options: ConvertOptions): Promise<ConvertResult> {
  const {
    signer,
    address,
    algoMicroalgos,
    needsOptIn,
    slippagePct = DEFAULT_SLIPPAGE_PCT,
    onStage,
  } = options
  const cfg = resolveAlgodConfig()

  onStage?.('preparing')

  if (needsOptIn) {
    onStage?.('opting-in')
    await submitUsdcOptIn(signer, address)
  }

  onStage?.('swapping')

  if (cfg.network !== 'mainnet') {
    return runStubSwap(algoMicroalgos, onStage)
  }

  const usdcAssetId = await resolveUsdcAssetId()
  const txSigner = makeAccountTransactionSigner(signer, address)

  const serializedQuote = await fetchSwapQuote({
    data: {
      fromASAID: ALGO_ASSET_ID.toString(),
      toASAID: usdcAssetId.toString(),
      amount: algoMicroalgos.toString(),
      address,
    },
  })

  const swap = await buildSwapComposer({
    serializedQuote,
    address,
    signer: txSigner,
    slippagePct,
  })

  await swap.execute()
  onStage?.('confirming')

  const summary = swap.getSummary()
  const usdcBaseUnits = summary?.outputAmount ?? BigInt(serializedQuote.quote)
  const algoSpent = summary?.inputAmount ?? algoMicroalgos

  onStage?.('done')
  return {
    algoMicroalgos: algoSpent,
    usdcBaseUnits,
  }
}

async function runStubSwap(
  algoMicroalgos: bigint,
  onStage?: (stage: ConvertStage) => void,
): Promise<ConvertResult> {
  await delay(2200)
  onStage?.('confirming')
  await delay(900)
  const quote = stubQuote(algoMicroalgos)
  onStage?.('done')
  return {
    algoMicroalgos,
    usdcBaseUnits: quote.estimatedUsdcBaseUnits,
  }
}

export interface ReverseConvertOptions {
  signer: Signer
  address: string
  usdcBaseUnits: bigint
  /** 0–100, default 1 (= 1%). */
  slippagePct?: number
  /**
   * Optional min-receive guard. If set and the router's quote for the
   * actual swap returns fewer ALGO microalgos than this floor, the swap
   * aborts before signing. Used by the autoswap watcher to bound the
   * drift between its 1-USDC probe quote and the real-amount quote.
   */
  minAlgoMicroalgos?: bigint
  onStage?: (stage: ConvertStage) => void
  /** Cap the group's life: the caller's own leg is valid for this many rounds after its first. */
  validRounds?: bigint
  /**
   * Called once, after the group is signed and before it is sent. If it
   * throws, nothing is sent: a caller that could not record the ids must not
   * be left with a swap it cannot trace.
   */
  onSigned?: (swap: SignedSwap) => void
}

export interface SignedSwap {
  /** Every transaction's id, in group order, taken from the signed bytes. */
  txIds: string[]
  /** The group can confirm only in rounds firstValid..lastValid inclusive: the latest first-valid and the earliest last-valid over all its legs. */
  firstValid: bigint
  lastValid: bigint
}

export interface ReverseConvertResult {
  usdcBaseUnits: bigint
  algoMicroalgos: bigint
  /** Undefined on the testnet/localnet stub, which sends nothing. */
  confirmedRound?: bigint
}

/**
 * Reverse direction of {@link convertAlgoToUsdc}: spends USDC to receive
 * ALGO. Used by the autoswap watcher to refill the deposit account's gas
 * float when fees have eaten into the ~1 ALGO reserve. ALGO is asset 0,
 * so no opt-in leg is ever needed.
 */
export async function convertUsdcToAlgo(
  options: ReverseConvertOptions,
): Promise<ReverseConvertResult> {
  const {
    signer,
    address,
    usdcBaseUnits,
    slippagePct = DEFAULT_SLIPPAGE_PCT,
    minAlgoMicroalgos,
    onStage,
    validRounds,
    onSigned,
  } = options
  const cfg = resolveAlgodConfig()

  onStage?.('preparing')
  onStage?.('swapping')

  if (cfg.network !== 'mainnet') {
    return runStubReverseSwap(usdcBaseUnits, onStage)
  }

  const usdcAssetId = await resolveUsdcAssetId()
  const txSigner = makeAccountTransactionSigner(signer, address)

  const serializedQuote = await fetchSwapQuote({
    data: {
      fromASAID: usdcAssetId.toString(),
      toASAID: ALGO_ASSET_ID.toString(),
      amount: usdcBaseUnits.toString(),
      address,
    },
  })

  if (minAlgoMicroalgos !== undefined && BigInt(serializedQuote.quote) < minAlgoMicroalgos) {
    throw new Error(
      `autoswap: USDC→ALGO quote drifted past tolerance (quoted ${serializedQuote.quote}, minimum ${minAlgoMicroalgos})`,
    )
  }

  const swap = await buildSwapComposer({
    serializedQuote,
    address,
    signer: txSigner,
    slippagePct,
    validRounds,
  })

  if (validRounds !== undefined || onSigned !== undefined) {
    // Signing first is what makes the reported ids the sent ones: execute()
    // reuses the signatures sign() cached rather than signing again.
    const signed = signedSwapOf(await swap.sign())
    // The cap went onto the wire transactions before the SDK built the group;
    // this checks the bytes it actually signed, so an SDK that rebuilt the
    // caller's leg from fresh params cannot send a group that outlives it.
    if (validRounds !== undefined && signed.lastValid - signed.firstValid > validRounds) {
      throw new Error(
        `swap: the signed group is valid for rounds ${signed.firstValid}..${signed.lastValid}, more than the ${validRounds} asked for`,
      )
    }
    onSigned?.(signed)
  }

  const { confirmedRound } = await swap.execute()
  onStage?.('confirming')

  const summary = swap.getSummary()
  const algoMicroalgos = summary?.outputAmount ?? BigInt(serializedQuote.quote)
  const usdcSpent = summary?.inputAmount ?? usdcBaseUnits

  onStage?.('done')
  return {
    usdcBaseUnits: usdcSpent,
    algoMicroalgos,
    confirmedRound,
  }
}

/**
 * Caps each of the caller's own legs (`signature === false`) to `validRounds`
 * rounds from `currentRound` (our node's, as its suggested params give it). A
 * group confirms only while every leg in it is valid, so one capped leg bounds
 * the whole group; the router's legs are left as the router built them.
 *
 * The window starts at `currentRound`, never at the router's first-valid: the
 * router builds from round params it can hold for a minute or more (seen 64
 * rounds behind the chain), and a cap counted from there can end before the
 * group is even sent. So the leg's first-valid is raised to `currentRound`
 * when it is behind it, and its last-valid capped from the result.
 *
 * Throws when there is no such leg, since the cap would then bound nothing.
 */
export function capOwnLegValidity(
  txns: readonly WireSwapTransaction[],
  validRounds: bigint,
  currentRound: bigint,
): WireSwapTransaction[] {
  if (!txns.some((t) => t.signature === false)) {
    throw new Error('swap: the router returned no transaction for this account to sign')
  }
  return txns.map((t) => {
    if (t.signature !== false) return t
    const txn = decodeUnsignedTransaction(base64ToBytes(t.data))
    const firstValid = txn.firstValid < currentRound ? currentRound : txn.firstValid
    const cap = firstValid + validRounds
    const lastValid = txn.lastValid < cap ? txn.lastValid : cap
    // Built from params staler than the router's own window: no round is left
    // for it, and sending it would only be refused and waited out.
    if (lastValid < firstValid) {
      throw new Error(
        `swap: the router's transaction expired at round ${txn.lastValid}, before round ${currentRound}`,
      )
    }
    if (firstValid === txn.firstValid && lastValid === txn.lastValid) return t
    // `readonly` in algosdk's types only; the haystack SDK mutates decoded
    // transactions the same way (it deletes `group`).
    const editable = txn as { firstValid: bigint; lastValid: bigint }
    editable.firstValid = firstValid
    editable.lastValid = lastValid
    return { ...t, data: bytesToBase64(encodeUnsignedTransaction(txn)) }
  })
}

function signedSwapOf(blobs: readonly Uint8Array[]): SignedSwap {
  const txns = blobs.map((blob) => decodeSignedTransaction(blob).txn)
  // Over every leg, not just the caller's: the SDK adds app opt-ins of its own
  // with suggested params, so their rounds can differ from the router's.
  let firstValid = txns[0].firstValid
  let lastValid = txns[0].lastValid
  for (const txn of txns) {
    if (txn.firstValid > firstValid) firstValid = txn.firstValid
    if (txn.lastValid < lastValid) lastValid = txn.lastValid
  }
  return { txIds: txns.map((txn) => txn.txID()), firstValid, lastValid }
}

async function runStubReverseSwap(
  usdcBaseUnits: bigint,
  onStage?: (stage: ConvertStage) => void,
): Promise<ReverseConvertResult> {
  await delay(2200)
  onStage?.('confirming')
  await delay(900)
  const usdcUnits = Number(usdcBaseUnits) / 10 ** USDC_DECIMALS
  const algoUnits = usdcUnits / STUB_PRICE_PER_ALGO
  const algoMicroalgos = BigInt(Math.floor(algoUnits * 10 ** ALGO_DECIMALS))
  onStage?.('done')
  return { usdcBaseUnits, algoMicroalgos }
}

/**
 * Estimates the USDC base units required to receive approximately
 * `targetAlgoMicroalgos` ALGO from the router. Used by the autoswap
 * watcher to size a refill swap rather than spending a fixed USDC amount.
 *
 * Implementation: the Haystack Router quote takes an `amount` in the
 * input asset and returns the output in the destination asset, so we
 * can't ask "how much USDC for X ALGO" directly. We compute the unit
 * rate from a reverse 1-USDC quote and back-compute the input amount.
 *
 * On testnet/localnet we fall back to the stub price.
 */
export async function quoteUsdcForAlgoTarget(
  targetAlgoMicroalgos: bigint,
  options: QuoteConvertOptions = {},
): Promise<bigint> {
  if (targetAlgoMicroalgos <= 0n) return 0n

  const cfg = resolveAlgodConfig()
  if (cfg.network !== 'mainnet') {
    return stubUsdcForAlgo(targetAlgoMicroalgos)
  }

  const usdcAssetId = await resolveUsdcAssetId()
  const ONE_USDC_BASE_UNITS = 10n ** BigInt(USDC_DECIMALS)
  const probe = await fetchSwapQuote({
    data: {
      fromASAID: usdcAssetId.toString(),
      toASAID: ALGO_ASSET_ID.toString(),
      amount: ONE_USDC_BASE_UNITS.toString(),
      address: options.address,
    },
  })
  if (options.signal?.aborted) {
    throw new DOMException('aborted', 'AbortError')
  }

  const algoPerUsdc = BigInt(probe.quote)
  if (algoPerUsdc <= 0n) return stubUsdcForAlgo(targetAlgoMicroalgos)

  // ceil-div so we don't undershoot; multiply by ONE_USDC_BASE_UNITS to
  // restore the USDC scale.
  return (targetAlgoMicroalgos * ONE_USDC_BASE_UNITS + algoPerUsdc - 1n) / algoPerUsdc
}

function stubUsdcForAlgo(targetAlgoMicroalgos: bigint): bigint {
  const algoUnits = Number(targetAlgoMicroalgos) / 10 ** ALGO_DECIMALS
  const usdcUnits = algoUnits * STUB_PRICE_PER_ALGO
  return BigInt(Math.ceil(usdcUnits * 10 ** USDC_DECIMALS))
}

/**
 * Builds a {@link SwapComposer} from an already-fetched quote. The composer's
 * `fetchSwapTransactions` call is delegated to {@link fetchSwapTxns}, which
 * resolves to the server fn or the direct browser call depending on the build
 * target (`./router`); this function only wires up the ingredients that were
 * always client-side (algod, signer) and constructs the composer directly.
 * Mirrors what `RouterClient.newSwap()` does internally.
 */
async function buildSwapComposer(params: {
  serializedQuote: SerializedSwapQuote
  address: string
  signer: ReturnType<typeof makeAccountTransactionSigner>
  slippagePct: number
  validRounds?: bigint
}): Promise<SwapComposer> {
  const { txns } = await fetchSwapTxns({
    data: {
      quote: params.serializedQuote,
      address: params.address,
      slippage: params.slippagePct,
    },
  })
  const algodClient = getAlgodClient()
  let swapTxns = txns
  if (params.validRounds !== undefined) {
    // Read after the router answered, so the window starts no earlier than
    // the moment the legs exist.
    const { firstValid: currentRound } = await algodClient.getTransactionParams().do()
    swapTxns = capOwnLegValidity(txns, params.validRounds, currentRound)
  }
  return new SwapComposer({
    quote: deserializeSwapQuote(params.serializedQuote),
    swapTxns: swapTxns as SwapTransaction[],
    algodClient,
    address: params.address,
    signer: params.signer,
  })
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
