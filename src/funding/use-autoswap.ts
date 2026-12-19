import { useEffect } from 'react'

import { ensureMbrDeposit, ensureSessionFunded, type Signer } from '../auth/sign-submit'
import { ifConnectIdle } from '../connect/op-lock'
import { hasFunder } from '../lib/build-target'
import { readAccountBalances } from './balances'
import {
  AUTOSWAP_HIGH_TRIGGER_MICROALGOS,
  AUTOSWAP_LOW_TRIGGER_MICROALGOS,
  AUTOSWAP_TARGET_MICROALGOS,
  convertAlgoToUsdc,
  convertUsdcToAlgo,
  quoteUsdcForAlgoTarget,
} from './convert'
import {
  type AutoswapDirection,
  clearSwapStall,
  getSwapAvailability,
  isAutoswapSuspended,
  markSwapUnavailable,
  recordSwapFailure,
  recordSwapSuccess,
  setAutoswapState,
  subscribeAutoswapKick,
} from './autoswap-bus'
import { isRouterRejection } from './router-client'
import { recordJournalEvent } from '../diagnostics/journal'
import { requestBalanceRefresh } from '../state/balance-refresh'

const POLL_INTERVAL_MS = 30_000

/**
 * Wall-clock bound on a single tick.
 *
 * Without it a hung request is invisible AND wedging: `inFlight` stays true, so
 * every later tick early-returns, no failure is ever recorded, and the stall
 * threshold can never fire — an indefinite "Converting to dollars" reached by a
 * route the threshold alone doesn't close. Bounding the tick turns a hang into
 * an ordinary failure that feeds the threshold like any other.
 *
 * A deadline rather than an `AbortSignal`: `convert.ts` accepts a signal but
 * only checks it cooperatively between awaits, so it cannot interrupt a fetch
 * that never settles. This bounds the wait regardless of what the callee does.
 * The abandoned request is harmless — the next tick re-reads balances, so a
 * swap that did land is simply not re-swept.
 *
 * ~3.75× the ~8s measured happy path (quote → execute → confirmation), which
 * clears a slow-but-real confirmation without letting a hang run long. Note a
 * hang costs a full deadline per failure, so the hang path reaches `stalled`
 * more slowly than an erroring one — finite either way, which is the point.
 */
export const TICK_DEADLINE_MS = 30_000

/** Reject if `work` hasn't settled within `ms`. */
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`autoswap tick exceeded ${ms}ms`))
    }, ms)
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err: unknown) => {
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      },
    )
  })
}

/** Best-effort cause label for a journal payload. Kept to a name + message and
 * capped, so a router error body can't flood the ring; strings only, since the
 * journal is exported with a bare `JSON.stringify` (no bigint replacer). */
function describeSwapFailure(err: unknown): string {
  const raw =
    err instanceof Error
      ? `${err.name}: ${err.message}`
      : typeof err === 'object' && err !== null && 'message' in err
        ? String((err as { message: unknown }).message)
        : String(err)
  return raw.length > 200 ? `${raw.slice(0, 200)}…` : raw
}

function journalRecovered(direction: AutoswapDirection, via: 'success' | 'no-surplus'): void {
  recordJournalEvent({
    category: 'autoswap',
    type: 'autoswap:recovered',
    conversationId: null,
    payload: { direction, via },
  })
}

/**
 * Background watcher that holds the deposit account at a stable ~1 ALGO
 * float. When the balance climbs above {@link AUTOSWAP_HIGH_TRIGGER_MICROALGOS}
 * the surplus is swept to USDC; when it drops below
 * {@link AUTOSWAP_LOW_TRIGGER_MICROALGOS} a chunk of USDC is reverse-swapped
 * back to top up gas.
 *
 * Mounted globally from ChatViewLayout so it runs whenever the session is
 * unlocked, regardless of whether the Deposit modal is open. Errors are
 * swallowed (logged to console) — a background failure must never break
 * the chat surface; the next tick retries. The one exception is the router
 * refusing our API key, which cannot resolve itself: that latches the swap off
 * via `markSwapUnavailable` so the funding UI can say so.
 *
 * The watcher carries up to two roles, gated independently:
 *   - When no funder is configured (self-funding — MainNet or static), it
 *     first runs a USDC-opt-in poller: re-invoking `ensureSessionFunded`
 *     until the account self-funds its opt-in (a no-op once opted in). This
 *     is also how an in-session ALGO deposit gets the account ready to
 *     receive USDC without a reload.
 *   - Once opted in, it rebalances ALGO↔USDC via the Haystack Router. Every
 *     build target can reach the router: a backed build proxies it through a
 *     server fn, the static build calls it from the browser (see `./router`).
 * On a MainNet build (Vercel or IPFS) both apply: the watcher polls the opt-in,
 * then — once opted in — swaps the surplus ALGO to USDC. In a funder build
 * (TestNet dev) the account is opted in at registration, so only the swap role
 * is active.
 */
export function useAutoswap(address: string | null, signer: Signer): void {
  useEffect(() => {
    if (!address) return

    // The opt-in poller is needed when no funder is configured (self-funding),
    // because registration may report 'needs-funding' and must retry as the
    // user deposits ALGO. It latches off once the account is opted in, and the
    // swap phase runs from there. A funder build (TestNet dev) opts the account
    // in at registration, so there's nothing to poll.
    //
    // The swap phase used to carry a second predicate — `!isStaticBuild()` — on
    // the belief that the Haystack Router needed a server runtime to proxy it.
    // It does not: the key is a non-secret query param and the router is CORS-
    // open, so the static build calls it from the browser (`./router`). The
    // only thing that turns the swap off now is the router refusing our key,
    // which latches via the availability state below.
    const selfFunding = !hasFunder()

    let cancelled = false
    let inFlight = false
    // Funder builds opt the account in at registration — nothing to poll, so
    // start settled. Self-funding builds must reach 'noop' / 'self-opted-in'
    // before any swap can land USDC.
    let optInSettled = !selfFunding

    /** Which conversion, if any, a tick got as far as attempting. A mutable box
     * rather than a local so the bounded wrapper's catch can still read what the
     * body reached before it threw or timed out. */
    interface Attempted {
      direction: AutoswapDirection | null
    }

    async function tick() {
      if (cancelled || inFlight) return
      // Parked by a caller that owns the account's on-chain state for the
      // duration (the local-dev close-out). Gated HERE rather than around the
      // deposit call so the whole tick is a no-op: it must also skip the
      // self-funding `ensureSessionFunded` phase below, which is on-chain and
      // runs on MainNet local dev (no funder configured). Sitting above
      // `inFlight = true` keeps a suspended tick from touching the bus at all —
      // the `finally` would otherwise clobber `setAutoswapState({kind:'idle'})`
      // — and from accruing stall evidence.
      if (isAutoswapSuspended()) return
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        return
      }
      inFlight = true
      // Stays null through every early return above the attempt, so the stall
      // threshold counts ATTEMPTS rather than ticks: a hidden tab, an unsettled
      // opt-in or a balance below the trigger must never look like a failing
      // swap.
      const attempted: Attempted = { direction: null }
      let retick = false
      // False only when ZeroSignal Connect held the account's lock and the
      // body never started: the swap state on the bus is then not this tick's
      // to reset.
      let ran = true
      try {
        if (import.meta.env.VITE_ZS_CONNECT === '1') {
          // The lock is taken INSIDE the deadline, around the body. At the
          // deadline this tick gives up, but a body that is still running goes
          // on holding the lock, so an approval in another tab keeps waiting
          // for it and cannot start beside it.
          const run = await withDeadline(
            ifConnectIdle(address!, () => runTick(attempted)),
            TICK_DEADLINE_MS,
          )
          ran = run.ran
          retick = run.ran && run.value
        } else {
          retick = await withDeadline(runTick(attempted), TICK_DEADLINE_MS)
        }
      } catch (err) {
        const attempt = attempted.direction
        // Distinguish "the router refused our key" from "the network
        // hiccuped". Only the former is durable: it will keep failing for the
        // life of this bundle, so latch the swap off and let the funding UI
        // read that state, rather than looping silently.
        //
        // Everything else — network blips, a drifted quote, a flattened
        // server-fn error on Vercel, a request that hung past the deadline —
        // keeps retrying, but no longer silently: a failed ATTEMPT feeds the
        // stall threshold, so a router that keeps refusing for any reason
        // eventually says so. A rejection is diagnosed and does not also count
        // as a stall failure. A throw from BEFORE the attempt (a balance read,
        // the opt-in poll) leaves `attempt` null and counts as neither.
        const status = isRouterRejection(err)
        if (status !== null) {
          markSwapUnavailable(status)
        } else if (attempt !== null) {
          const outcome = recordSwapFailure(attempt)
          // Only journal failures up to and including the transition. Those are
          // the ones with calibration value — the run that crossed the floors is
          // exactly what a future threshold retune reads. Once stalled, further
          // failures say nothing new, and at the 5s onboarding kick cadence they
          // bury the 200-event ring within minutes: a stall left open for an
          // hour produced 128 of 135 events in one export, evicting every other
          // category. Same reasoning as the `lastJournaledRef` dedupe on
          // `selection:stale-recovery`. The stall's duration stays derivable
          // from the `autoswap:stalled` / `autoswap:recovered` timestamps.
          if (!outcome.stalled || outcome.transitioned) {
            recordJournalEvent({
              category: 'autoswap',
              type: 'autoswap:failure',
              conversationId: null,
              payload: {
                direction: attempt,
                consecutiveFailures: outcome.consecutiveFailures,
                elapsedMs: outcome.elapsedMs,
                cause: describeSwapFailure(err),
              },
            })
          }
          if (outcome.transitioned) {
            recordJournalEvent({
              category: 'autoswap',
              type: 'autoswap:stalled',
              conversationId: null,
              payload: {
                direction: attempt,
                consecutiveFailures: outcome.consecutiveFailures,
                elapsedMs: outcome.elapsedMs,
              },
            })
          }
        }
        console.warn('[autoswap] tick failed', err)
      } finally {
        // Don't clobber the bus to `idle` when this effect instance has been
        // cancelled — a subsequent watcher (e.g. after an address change) may
        // have already taken ownership and put the bus into a `swapping`
        // state; this finally would race-clobber it.
        if (!cancelled && ran) setAutoswapState({ kind: 'idle' })
        inFlight = false
      }
      // Outside the finally, so `inFlight` is already clear and the follow-up
      // isn't swallowed by the re-entry guard. `tick()` re-checks cancelled +
      // visibility, so this is a safe no-op if we've unmounted.
      if (retick && !cancelled) queueMicrotask(() => void tick())
    }

    /** Resolves true when the tick wants an immediate follow-up (see the pool
     * deposit below). The caller re-ticks AFTER its `finally` has cleared
     * `inFlight`, so the follow-up can't be swallowed by the re-entry guard. */
    async function runTick(attempted: Attempted): Promise<boolean> {
      // Phase 1 — self-funding USDC opt-in poller. Re-invoke until the
      // account is opted in, then latch. Until then we cannot receive USDC,
      // so the swap phase must wait.
      if (selfFunding && !optInSettled) {
        const { state } = await ensureSessionFunded(signer, address!)
        if (cancelled) return false
        if (state === 'noop' || state === 'self-opted-in') {
          // Opted in — fall through to rebalance below, same tick.
          optInSettled = true
        } else {
          // 'needs-funding' / 'failed' — keep polling; don't swap yet. The
          // next tick retries once the user deposits ALGO.
          return false
        }
      }

      // Phase 2 — ALGO↔USDC rebalancing. Skipped once the router has refused
      // our key. Deliberately gates phase 2 only: the opt-in poller above is
      // on-chain and independent of the router, so it must keep running even
      // when conversion is off — otherwise a rejection would also strand the
      // account short of being able to hold USDC at all.
      //
      // Narrowed to the REJECTION arm on purpose. A `stalled` availability is
      // by definition "attempts keep failing and we keep trying" — gating the
      // loop on it would freeze the very state it describes, and nothing
      // could ever clear it.
      const avail = getSwapAvailability()
      if (avail.kind === 'unavailable' && avail.reason === 'router-rejected') return false

      const b = await readAccountBalances(address!)
      if (cancelled) return false

      if (b.algoMicroalgos > AUTOSWAP_HIGH_TRIGGER_MICROALGOS) {
        // The forward attempt starts HERE, not at the conversion call below —
        // the MBR deposit is part of it. A persistently failing deposit
        // (algod trouble while the router is fine) throws every tick with the
        // surplus still sitting there, which is precisely the indefinite
        // "Converting to dollars" this threshold exists to end; marking the
        // attempt only after the gate would leave that case uncounted.
        // The `deposited` re-tick below returns without throwing, so it costs
        // nothing. A balance-read failure above still counts as neither
        // direction, deliberately: it's not attributable to a swap, and an
        // offline client shouldn't be alarmed into "send USDC instead" advice
        // it can't act on anyway.
        attempted.direction = 'algo-to-usdc'
        // Gate the surplus sweep on the prepaid ticket-MBR pool being funded.
        // The deposit (~1.15 ALGO at the default 10 slots) is moved OUT of the
        // account, so it must settle BEFORE anything above AUTOSWAP_TARGET
        // counts as sweepable surplus — otherwise the sweep starves the pool
        // and the account wedges (AUTOSWAP_LOW_TRIGGER sits below
        // AUTOSWAP_TARGET, so the reverse refill never fires to rescue it).
        // ensureMbrDeposit is idempotent + single-flight and a cheap no-op
        // once the pool is covered (one resolvePayerDeposit box read; ticket
        // MBR is cached), so we call it on every surplus tick rather than
        // latching "funded". That keeps the gate honest if the pool is later
        // drained — a user withdraw/close refunds ALGO that this would
        // otherwise sweep straight back out — and self-heals a bootstrap/
        // opt-in deposit whose error was swallowed. A throw propagates to the
        // tick catch, so the sweep below never runs and the next tick retries.
        // Only the forward sweep is gated; the reverse refill always runs,
        // since adding ALGO can only help fund the pool.
        const deposited = await ensureMbrDeposit(signer, address!)
        if (cancelled) return false
        // The deposit just moved ALGO out of the account; recompute surplus on
        // a fresh tick rather than sweeping the now-stale balance. Ask for an
        // immediate re-tick instead of waiting the full 30s cadence — otherwise
        // a fresh onboarding account whose ticket-MBR pool wasn't funded yet
        // stalls a whole poll interval between depositing and sweeping.
        //
        // Signalled to the caller rather than queued here: the caller schedules
        // it after its own `finally` has cleared `inFlight`, so the follow-up
        // can't be swallowed by the re-entry guard. This used to rely on the
        // microtask landing after the enclosing `finally`, which stopped being
        // true once the body was wrapped in a deadline (extra promise hops).
        if (deposited) return true
        const surplus = b.algoMicroalgos - AUTOSWAP_TARGET_MICROALGOS
        setAutoswapState({
          kind: 'swapping',
          direction: 'algo-to-usdc',
          stage: 'preparing',
        })
        await convertAlgoToUsdc({
          signer,
          address: address!,
          algoMicroalgos: surplus,
          needsOptIn: !b.usdcOptedIn,
          onStage: (stage) =>
            setAutoswapState({
              kind: 'swapping',
              direction: 'algo-to-usdc',
              stage,
            }),
        })
        // A conversion actually resolved: end any failure run, and let the
        // success screens latch "we saw a conversion" off something a failed
        // attempt cannot set.
        if (recordSwapSuccess('algo-to-usdc')) journalRecovered('algo-to-usdc', 'success')
        // The sweep confirmed USDC into the account. Push a balance refresh so
        // surfaces reading the shared `['balance']` cache — and the onboarding
        // flow, which flips "Converting…" → "You're funded" on the next read —
        // reflect the funded balance now instead of waiting for their own poll.
        if (!cancelled) requestBalanceRefresh()
      } else if (
        b.algoMicroalgos < AUTOSWAP_LOW_TRIGGER_MICROALGOS &&
        b.usdcOptedIn &&
        b.usdcBaseUnits > 0n
      ) {
        const deficit = AUTOSWAP_TARGET_MICROALGOS - b.algoMicroalgos
        // The quote is part of the attempt — a router that can't price the
        // refill has failed it just as surely as one that can't build the
        // txns.
        attempted.direction = 'usdc-to-algo'
        const usdcNeeded = await quoteUsdcForAlgoTarget(deficit, {
          address: address!,
        })
        // Safety brake: never spend more than half of USDC on a single
        // refill, even if the router returns an outlier quote.
        const usdcCap = b.usdcBaseUnits / 2n
        const usdcSpend = usdcNeeded < usdcCap ? usdcNeeded : usdcCap
        if (usdcSpend > 0n) {
          // Bound the drift between the 1-USDC probe rate and the
          // real-amount quote: require the actual swap to return at
          // least 95% of what the probe rate predicted for usdcSpend.
          // Linear extrapolation: expectedOut = usdcSpend * deficit /
          // usdcNeeded, since (usdcNeeded ≈ deficit at probe rate).
          const expectedAlgoOut = (usdcSpend * deficit) / usdcNeeded
          const minAlgoMicroalgos = (expectedAlgoOut * 95n) / 100n
          setAutoswapState({
            kind: 'swapping',
            direction: 'usdc-to-algo',
            stage: 'preparing',
          })
          await convertUsdcToAlgo({
            signer,
            address: address!,
            usdcBaseUnits: usdcSpend,
            minAlgoMicroalgos,
            onStage: (stage) =>
              setAutoswapState({
                kind: 'swapping',
                direction: 'usdc-to-algo',
                stage,
              }),
          })
          if (recordSwapSuccess('usdc-to-algo')) journalRecovered('usdc-to-algo', 'success')
        }
      } else {
        // Neither trigger fired — there is nothing to convert, so any stall
        // is moot (the user withdrew, or the balance moved on). Clearing here
        // is what stops a stalled state outliving the deposit that caused it.
        // Journal against the direction that was actually stalled — a reverse
        // refill can be the one cleared here just as easily as the forward
        // sweep.
        const cleared = clearSwapStall()
        if (cleared !== null) journalRecovered(cleared, 'no-surplus')
      }
      return false
    }

    const timer = setInterval(() => {
      void tick()
    }, POLL_INTERVAL_MS)
    void tick()

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void tick()
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility)
    }

    // Run immediately when a fast deposit detector (the onboarding poller) sees
    // swappable ALGO, rather than waiting up to 30s for the next interval tick.
    const unsubscribeKick = subscribeAutoswapKick(() => {
      void tick()
    })

    return () => {
      cancelled = true
      if (timer) clearInterval(timer)
      unsubscribeKick()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [address, signer])
}
