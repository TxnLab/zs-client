/**
 * Account provisioning and worker-signed submits. The root key never leaves
 * the session worker; transactions go there as `bytesToSign()`.
 *
 * The registration leg runs once: USDC opt-in presence is the "already
 * seeded" signal, so an opted-in account gets no seed and no grant. The
 * retired-escrow reclaim and the MBR-pool deposit still run on every funding
 * pass. With a funder key in the build (never
 * mainnet or static, see `hasFunder`) registration is one atomic group: ALGO
 * seed, USDC opt-in, USDC fund. Without one it is a user-signed opt-in paid
 * from deposited ALGO.
 */

import { AlgoAmount } from '@algorandfoundation/algokit-utils/types/amount'
import {
  ensureMbrDeposit as sdkEnsureMbrDeposit,
  MbrDepositUnaffordableError,
  type MbrPoolChain,
} from '@txnlab/zerosignal'
import algosdk, { encodeAddress, waitForConfirmation } from 'algosdk'

import { explorerTxUrl, getAlgodClient, getAlgorandClient } from '../algorand/algod'
import {
  composeDepositMbr,
  isEscrowOptedIn,
  resolvePayerDeposit,
  resolveFreeQuotaMbrDue,
  resolveTicketMbr,
  resolveUsdcAssetId,
} from '../algorand/escrow'
import { reclaimRetiredEscrowDeposits } from '../algorand/escrow-clawback'
import { makeAccountTransactionSigner } from '../algorand/signer'
import {
  DEPOSIT_LANE_MIN_MICROALGOS,
  MBR_DEPOSIT_SLOTS,
  MIN_VIABLE_SETUP_MICROALGOS,
  REQUIRED_SETUP_MICROALGOS,
} from '../funding/funding-floor'
import { getTrialStatus } from '../onboarding/trial-signal'
import { hasFunder } from '../lib/build-target'

// Funder seed for fresh accounts: a deliberate 3-ALGO floor, grown to the full
// setup requirement if a large working set needs more, so a seeded account can
// always complete the USDC opt-in + escrow opt-in + pool deposit with headroom.
const ALGO_SEED_AMOUNT_MICROALGOS =
  REQUIRED_SETUP_MICROALGOS > 3_000_000n ? REQUIRED_SETUP_MICROALGOS : 3_000_000n
// Tied to the full setup requirement, not a flat amount, so an account holding
// enough to skip the seed but too little for the pool deposit can't fall
// through the gap.
const ALGO_SEED_THRESHOLD_MICROALGOS = REQUIRED_SETUP_MICROALGOS

// One-time USDC seed (decimals = 6, so 1 USDC = 1_000_000 base units).
const USDC_TARGET_BASE_UNITS = 1_000_000_000n // 1,000 USDC

function resolveFunderMnemonic(): string {
  const m = import.meta.env.VITE_FUNDER_MNEMONIC
  if (!m) {
    throw new Error('VITE_FUNDER_MNEMONIC not set in .env.local')
  }
  return m
}

/** Narrower than SessionClient, so tests and mocks can stand in. */
export interface Signer {
  sign(message: Uint8Array): Promise<Uint8Array>
  /**
   * Sign RAW bytes (no "TX"/"MX" tag) with the payer key — the reserve-request
   * payer signature (SPEC.md §3a). Optional so non-worker / legacy signers
   * that only sign transactions still satisfy the interface; the reserve path
   * simply skips signing when it's absent (the node accepts an unsigned
   * reserve under verify-if-present).
   */
  signBytes?(digest: Uint8Array): Promise<Uint8Array>
}

export interface SubmitResult {
  txid: string
  confirmedRound: bigint
  explorerUrl: string
}

export function addressFromPublicKey(publicKey: Uint8Array): string {
  return encodeAddress(publicKey)
}

interface AccountFundingState {
  algoBalanceMicroalgos: bigint
  usdcOptedIn: boolean
  usdcBalanceBaseUnits: bigint
}

/**
 * Opt-in is the asset id's presence in `assets[]`, never a balance: zero is
 * both opted-in-and-empty and not-opted-in, which need different remediations.
 */
async function readFundingState(address: string): Promise<AccountFundingState> {
  const usdcAssetId = await resolveUsdcAssetId()
  const algod = getAlgodClient()
  const info = await algod.accountInformation(address).do()
  const holding = info.assets?.find((a) => BigInt(a.assetId) === usdcAssetId)
  return {
    algoBalanceMicroalgos: BigInt(info.amount),
    usdcOptedIn: holding !== undefined,
    usdcBalanceBaseUnits: holding ? BigInt(holding.amount) : 0n,
  }
}

/**
 * Order matters: Algorand evaluates group members in order, so the seed (when
 * present) creates the account before the account's own opt-in, and the
 * opt-in lands before the funder's USDC transfer is admitted.
 */
async function composeAndSubmitRegistrationGroup(
  signer: Signer,
  address: string,
  opts: { includeAlgoSeed: boolean },
): Promise<{ txid: string; confirmedRound: bigint }> {
  const mnemonic = resolveFunderMnemonic()
  const usdcAssetId = await resolveUsdcAssetId()
  const algorand = getAlgorandClient()
  const funder = algosdk.mnemonicToSecretKey(mnemonic)
  const funderSigner = algosdk.makeBasicAccountTransactionSigner(funder)
  const userSigner = makeAccountTransactionSigner(signer, address)

  const group = algorand.newGroup()

  if (opts.includeAlgoSeed) {
    group.addPayment({
      sender: funder.addr.toString(),
      receiver: address,
      amount: AlgoAmount.MicroAlgo(ALGO_SEED_AMOUNT_MICROALGOS),
      signer: funderSigner,
      note: 'algo seed',
    })
  }

  group.addAssetOptIn({
    sender: address,
    assetId: usdcAssetId,
    signer: userSigner,
    note: 'usdc opt-in',
  })

  group.addAssetTransfer({
    sender: funder.addr.toString(),
    receiver: address,
    assetId: usdcAssetId,
    amount: USDC_TARGET_BASE_UNITS,
    signer: funderSigner,
    note: 'usdc fund',
  })

  const result = await group.send()
  return {
    txid: result.txIds[0],
    confirmedRound: result.confirmations[0].confirmedRound!,
  }
}

/**
 * No-funder registration, paid from the user's own ALGO; called only once the
 * balance clears its lane's floor.
 */
async function composeAndSubmitSelfOptIn(
  signer: Signer,
  address: string,
): Promise<{ txid: string; confirmedRound: bigint }> {
  const usdcAssetId = await resolveUsdcAssetId()
  const algorand = getAlgorandClient()
  const userSigner = makeAccountTransactionSigner(signer, address)

  const group = algorand.newGroup()
  group.addAssetOptIn({
    sender: address,
    assetId: usdcAssetId,
    signer: userSigner,
    note: 'usdc opt-in (self)',
  })

  const result = await group.send()
  return {
    txid: result.txIds[0],
    confirmedRound: result.confirmations[0].confirmedRound!,
  }
}

/**
 * Funds the prepaid ticket-MBR pool that open() draws box MBR from. Takes an
 * explicit signer so it doesn't depend on the unlock's signer registration
 * having run.
 *
 * Returns whether it deposited; the autoswap tick re-ticks on true, since the
 * deposit just moved ALGO out of the account.
 *
 * Single-flight per address: concurrent callers (session bootstrap racing an
 * autoswap tick) share the one in-flight promise
 * so they can't each read `algoBalance < target` and both submit a shortfall
 * deposit (which would over-fund the pool). Once resolved, the entry clears so
 * the next call re-reads on-chain state.
 */
const ensureMbrDepositInFlight = new Map<string, Promise<boolean>>()

export function ensureMbrDeposit(signer: Signer, address: string): Promise<boolean> {
  const existing = ensureMbrDepositInFlight.get(address)
  if (existing) return existing
  const p = ensureMbrDepositOnce(signer, address).finally(() => {
    ensureMbrDepositInFlight.delete(address)
  })
  ensureMbrDepositInFlight.set(address, p)
  return p
}

/**
 * Thrown by {@link ensureMbrDeposit} when the payer's pool backs no ticket slot
 * and its spendable ALGO can't fund one. A first-class type — not an opaque
 * algod overspend — so the open path can surface the actionable
 * `mbr_pool_underfunded` ("add ALGO") error instead of the misleading
 * `mbr_pool_exhausted` ("too many in flight"). The SDK's, as Go's
 * ErrDepositUnaffordable.
 */
export { MbrDepositUnaffordableError }

/**
 * Narrow an unknown catch value to {@link MbrDepositUnaffordableError}. Also
 * matches by name, so an instance from a second copy of the SDK module, where
 * instanceof fails, still classifies. (A structured clone does not keep the
 * name: it resets a custom error's to "Error".)
 */
export function isMbrDepositUnaffordable(err: unknown): boolean {
  return (
    err instanceof MbrDepositUnaffordableError ||
    (err instanceof Error && err.name === 'MbrDepositUnaffordableError')
  )
}

/**
 * algod rejects the re-submission of an already-committed transaction with HTTP
 * 400 `TransactionPool.Remember: transaction already in ledger: <txid>`. For the
 * self opt-in that outcome is INDISTINGUISHABLE FROM SUCCESS: the transaction it
 * names is our own byte-identical opt-in (see the determinism note on
 * {@link ensureSessionFunded}), and it is in the ledger.
 *
 * Needed IN ADDITION to the per-address chain, which is per-JS-context and so
 * cannot see (a) a second browser tab on the same passkey account, or (b) a
 * follower whose `readFundingState` hit a load-balanced algod node still a round
 * behind the one that confirmed the leader, inside the 3s suggested-params cache.
 *
 * Matches the SPECIFIC tail, not the `TransactionPool.Remember:` prefix — that
 * prefix also fronts `txn dead`, fee errors and malformed-transaction
 * rejections, none of which mean success. Matches on the message rather than a
 * status code because algokit-utils re-throws algosdk's `URLTokenBaseHTTPError`
 * as a plain Error carrying only message/cause/name, with the algod body text
 * interpolated verbatim; it deletes `response.body` on the way through.
 */
function isAlreadyInLedger(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return message.includes('transaction already in ledger')
}

// Sized by the SDK (planMbrDeposit, Go's rule): as many whole slots as the
// account affords up to MBR_DEPOSIT_SLOTS, so a sponsored trial account seeded
// for two slots funds two. A pool that already backs a slot but can't add one
// is fine here — its open() has box-MBR — so that refusal reads as "nothing
// deposited"; only a pool backing none throws, for mbr_pool_underfunded.
async function ensureMbrDepositOnce(signer: Signer, address: string): Promise<boolean> {
  try {
    const { deposited } = await sdkEnsureMbrDeposit(
      mbrPoolChain(signer),
      address,
      MBR_DEPOSIT_SLOTS,
    )
    return deposited > 0n
  } catch (err) {
    if (err instanceof MbrDepositUnaffordableError && err.backedSlots >= 1n) return false
    throw err
  }
}

// The escrow app and the payer's account as the SDK's pool code reads and
// funds them.
function mbrPoolChain(signer: Signer): MbrPoolChain {
  return {
    ticketMbr: resolveTicketMbr,
    freeQuotaMbrDue: resolveFreeQuotaMbrDue,
    readPayerDeposit: (payer) => resolvePayerDeposit(payer),
    isPayerOptedIn: isEscrowOptedIn,
    spendableMicroAlgos: async (payer) => {
      const info = await getAlgodClient().accountInformation(payer).do()
      const spendable = BigInt(info.amount) - BigInt(info.minBalance)
      return spendable > 0n ? spendable : 0n
    },
    minTxnFee: async () => BigInt((await getAlgorandClient().getSuggestedParams()).minFee),
    depositMbr: (payer, amount, optIn) =>
      composeDepositMbr(payer, amount, optIn, makeAccountTransactionSigner(signer, payer)),
  }
}

// Reclaim runs once per address per process. Unlike the MBR deposit (which
// re-checks on every funding pass, incl. the 30s autoswap ticks), the reclaim
// discovery costs an accountInformation scan + a probe per candidate, and once
// a retired pool is closed there is nothing left to find — so latch it to the
// first unlock rather than repeating the scan. The in-flight map coalesces
// concurrent callers (bootstrap racing an autoswap poll) onto one promise; the
// done set suppresses every subsequent call.
const reclaimReconciledAddresses = new Set<string>()
const reclaimInFlight = new Map<string, Promise<void>>()

/**
 * Reclaims a ticket-MBR deposit stranded in a *retired* escrow app the account
 * is still opted into, so {@link ensureMbrDeposit} against the current one has
 * the ALGO to fund itself.
 */
export function ensureRetiredDepositsReclaimed(signer: Signer, address: string): Promise<void> {
  if (reclaimReconciledAddresses.has(address)) return Promise.resolve()
  const existing = reclaimInFlight.get(address)
  if (existing) return existing
  const p = reclaimRetiredEscrowDeposits(signer, address)
    .then(() => {
      reclaimReconciledAddresses.add(address)
    })
    .finally(() => {
      reclaimInFlight.delete(address)
    })
  reclaimInFlight.set(address, p)
  return p
}

/**
 * `needs-funding`: no funder, and too little ALGO to self-fund the opt-in yet;
 * the deposit watcher re-invokes once ALGO lands. `failed` is returned, never
 * thrown.
 */
export type SessionFundingState =
  | 'algo-seeded-and-funded'
  | 'opted-in-and-funded'
  | 'self-opted-in'
  | 'needs-funding'
  | 'noop'
  | 'failed'

export interface SessionFundingResult {
  state: SessionFundingState
  error?: string
}

/**
 * Which path is trying to provision this account, and therefore how much ALGO
 * has to be on it first.
 *
 * - `trial` — the sponsored free trial. Provisions at
 *   {@link MIN_VIABLE_SETUP_MICROALGOS}, because the grant IS that amount.
 * - `deposit` — the user is funding themselves. DEFERS provisioning until
 *   {@link DEPOSIT_LANE_MIN_MICROALGOS}, so a partial deposit is never spent
 *   down into opt-ins and MBR it can't finish paying for. The money sits as
 *   ALGO, fully intact, until it's enough to complete the whole journey.
 */
export type ProvisionLane = 'trial' | 'deposit'

/**
 * The lane, when the caller hasn't said. The trial flow sets its status store
 * before provisioning, so an in-flight trial is self-identifying; everything
 * else — cold start, the autoswap opt-in poller — is a self-deposit.
 *
 * Deliberately NOT balance-derived: "holds ~0.74 ALGO" is exactly as true of a
 * sponsor grant as of a small manual deposit, and treating the two the same is
 * what put a partial depositor in the provisioned-but-broke state this defers
 * around.
 */
function currentLane(): ProvisionLane {
  const trial = getTrialStatus().kind
  return trial === 'granting' || trial === 'provisioning' ? 'trial' : 'deposit'
}

/**
 * Per-address serialization for {@link ensureSessionFunded}.
 *
 * The body is a read-then-write with a multi-second await between the halves —
 * `readFundingState` reads `usdcOptedIn: false`, then `composeAndSubmitSelfOptIn`
 * spends ~12s awaiting confirmation — and it has SIX independent entry points
 * with no shared guard: the trial (`use-sponsor-trial.ts`), the autoswap opt-in
 * poller (`use-autoswap.ts`), cold and warm start (`session-provider.tsx`, which
 * calls setPublicKey — and so mounts the autoswap watcher — BEFORE its own call
 * here), choosing Algorand after unlocking (`provisionAlgorand`, which also
 * starts the autoswap watcher by moving the payer to Algorand), and a
 * cancelled-but-still-running autoswap effect (its `cancelled` flag is checked
 * only AFTER the await). Two of them overlapping both see "not opted in" and
 * both submit.
 *
 * The second submission is not merely wasteful. The opt-in is fully
 * deterministic — fixed sender/asset/amount-0, a constant note, no lease, no
 * nonce — and algokit caches suggested params for 3s on the process-wide client,
 * so two submissions inside that window are BYTE-IDENTICAL and therefore the
 * same txid. algod 400s the loser with `TransactionPool.Remember: transaction
 * already in ledger`, the loser returns 'failed', and 'failed' skips its
 * reclaim + MBR-deposit tail below and never latches the poller's `optInSettled`.
 *
 * SERIALIZE, not coalesce — deliberately NOT the {@link ensureMbrDeposit} shape.
 * A coalesced follower would inherit the leader's LANE, and the lanes genuinely
 * differ per caller. A `lane: 'deposit'` leader about to return 'needs-funding'
 * would hand that verdict to a `lane: 'trial'` follower, whose caller ignores
 * the return value and completes onboarding anyway — leaving a ~0.736 ALGO grant
 * on an account that, once the trial store flips to 'ready', every later
 * {@link currentLane} reads as 'deposit' and measures against the 5 ALGO floor.
 * Permanently stuck, marked onboarded. Re-running the body instead costs one
 * `accountInformation` read (the asset id is process-cached), after which
 * `usdcOptedIn` is true and the follower reports 'noop' truthfully FOR ITS OWN
 * LANE.
 *
 * Depth is bounded by the chain replacing its tail rather than appending: N
 * concurrent callers run N times, never N².
 */
const sessionFundingChain = new Map<string, Promise<void>>()

export function ensureSessionFunded(
  signer: Signer,
  address: string,
  { lane = currentLane() }: { lane?: ProvisionLane } = {},
): Promise<SessionFundingResult> {
  // `lane` resolves HERE, in the caller's turn, exactly as the default parameter
  // did before this wrapper existed. Load-bearing: a caller that entered while a
  // trial was provisioning must keep the trial floor even if the trial store has
  // moved on by the time its turn in the queue comes up. Resolving it inside the
  // queued body would hand the deposit lane's 5 ALGO floor to the trial's own
  // retry path.
  const prior = sessionFundingChain.get(address) ?? Promise.resolve()
  const run = prior.then(() => ensureSessionFundedOnce(signer, address, lane))

  // The chain link never rejects, so one caller's failure can't cascade into
  // every queued successor. (ensureSessionFundedOnce catches everything into
  // {state:'failed'} today; the chain must not depend on that staying true.)
  const settled = run.then(
    () => {},
    () => {},
  )
  sessionFundingChain.set(address, settled)
  void settled.then(() => {
    // Only the CURRENT tail may clear the slot. A later caller has already
    // replaced it, and clearing then would let the next arrival run in parallel
    // with the queued one — reopening the race this guard exists to close.
    if (sessionFundingChain.get(address) === settled) sessionFundingChain.delete(address)
  })
  return run
}

async function ensureSessionFundedOnce(
  signer: Signer,
  address: string,
  lane: ProvisionLane,
): Promise<SessionFundingResult> {
  try {
    const state = await readFundingState(address)

    let result: SessionFundingResult
    // USDC opt-in presence is the authoritative "already seeded" signal:
    // accounts are seeded exactly once at registration, so an opted-in
    // account is a no-op — no balance check, no recurring top-ups.
    if (state.usdcOptedIn) {
      result = { state: 'noop' }
    } else if (!hasFunder()) {
      // No funder configured (MainNet / Vercel production, or the static
      // no-backend build): there is no funder mnemonic in the
      // bundle, so the account self-funds its USDC opt-in from ALGO the
      // user has deposited (or a sponsor grant seeded — see sponsor-server.ts).
      // Below the lane's floor the opt-in doesn't execute yet — report
      // 'needs-funding' (non-fatal); the deposit watcher re-invokes once more
      // ALGO lands. Above it, ensureMbrDeposit (below) funds as many ticket
      // slots as the balance affords.
      //
      // The floors differ by lane on purpose. The trial's is the bare minimum
      // because the sponsor grant is sized to it exactly. The self-deposit
      // lane's is much higher, and the difference is what the user is left
      // holding on a partial deposit: provisioning at the bare minimum consumes
      // the ALGO into opt-ins and MBR and hands back an account with a few cents
      // of USDC — below the fee reserve, so unspendable — whereas deferring
      // leaves the deposit whole, as ALGO, until it can complete the journey.
      // Funding what it can is therefore scoped to the trial lane rather than
      // dropped.
      const floor = lane === 'trial' ? MIN_VIABLE_SETUP_MICROALGOS : DEPOSIT_LANE_MIN_MICROALGOS
      if (state.algoBalanceMicroalgos < floor) {
        return { state: 'needs-funding' }
      }
      try {
        await composeAndSubmitSelfOptIn(signer, address)
      } catch (submitErr) {
        // The error STRING never decides the outcome — it only buys a
        // confirming re-read, and the CHAIN decides. Anything else, and any
        // "already in ledger" the chain doesn't corroborate, still fails
        // loudly: masking a real 400 (overspend, below-min-balance, frozen
        // asset) here would leave the account unprovisioned while every caller
        // reported success.
        if (!isAlreadyInLedger(submitErr)) throw submitErr
        const after = await readFundingState(address)
        if (!after.usdcOptedIn) throw submitErr
      }
      result = { state: 'self-opted-in' }
    } else {
      const includeAlgoSeed = state.algoBalanceMicroalgos < ALGO_SEED_THRESHOLD_MICROALGOS
      await composeAndSubmitRegistrationGroup(signer, address, {
        includeAlgoSeed,
      })
      result = {
        state: includeAlgoSeed ? 'algo-seeded-and-funded' : 'opted-in-and-funded',
      }
    }

    // Before the pool deposit, which needs the recovered ALGO on the account
    // (the reclaim awaits confirmation; see escrow-clawback.ts). A failure
    // must never block boot.
    try {
      await ensureRetiredDepositsReclaimed(signer, address)
    } catch (reclaimErr) {
      console.warn(
        `[zs/funding] retired-deposit reclaim failed: ${
          reclaimErr instanceof Error
            ? (reclaimErr.stack ?? reclaimErr.message)
            : String(reclaimErr)
        }`,
      )
    }

    // On the 'noop' path too: an opted-in account may still lack a pool.
    // Best-effort: open() surfaces a missing pool and the next unlock retries.
    try {
      await ensureMbrDeposit(signer, address)
    } catch (depErr) {
      // Interpolate into the message string — the dev-log forwarder renders a
      // second Error/object arg as `{}`, hiding the real cause.
      console.warn(
        `[zs/funding] MBR deposit not established: ${
          depErr instanceof Error ? (depErr.stack ?? depErr.message) : String(depErr)
        }`,
      )
    }

    return result
  } catch (err) {
    // Surface the cause — a funder-side failure (stale/unfunded
    // VITE_FUNDER_MNEMONIC after a localnet reset, asset opt-in/fund revert)
    // otherwise vanishes into the returned state and the account is left
    // unprovisioned (no ALGO, not opted into USDC), so the first open()
    // reverts with "asset <usdc> missing from <payer>".
    console.error(
      `[zs/funding] session funding failed: ${
        err instanceof Error ? (err.stack ?? err.message) : String(err)
      }`,
    )
    return { state: 'failed', error: String(err) }
  }
}

export async function signAndSubmitWithSession(
  signer: Signer,
  address: string,
): Promise<SubmitResult> {
  const algod = getAlgodClient()
  const suggestedParams = await algod.getTransactionParams().do()

  const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: address,
    receiver: address,
    amount: 0,
    suggestedParams,
    // Wrap the encoded bytes: under jsdom + algosdk's bundled copy the
    // raw TextEncoder result fails algosdk's `instanceof Uint8Array`
    // realm check. The copy normalizes the realm.
    note: new Uint8Array(new TextEncoder().encode('prf-session-key session-signed')),
  })

  const bytesToSign = txn.bytesToSign()
  const signature = await signer.sign(bytesToSign)

  const signedBytes = txn.attachSignature(address, signature)
  const { txid } = await algod.sendRawTransaction(signedBytes).do()
  const confirmed = await waitForConfirmation(algod, txid, 4)

  return {
    txid,
    confirmedRound: confirmed.confirmedRound!,
    explorerUrl: explorerTxUrl(txid),
  }
}
