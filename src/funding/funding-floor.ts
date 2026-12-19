/**
 * The funding floor a new account must clear before setup can run — shared
 * between the funding machinery (`src/auth/sign-submit.ts`, which enforces it)
 * and the onboarding display layer (which states it and measures shortfalls
 * against it). Lives here, import-light, so UI surfaces can derive the
 * displayed minimum from the SAME value `ensureSessionFunded` enforces without
 * pulling in the signing module's algosdk/algokit graph.
 */

// Working-set size for the prepaid ticket-MBR pool: concurrent ticket boxes
// one payer can hold open at once (parallel tool calls, the settle grace
// window). Configurable via VITE_ZS_MBR_DEPOSIT_SLOTS; default 10. Sized
// for concurrency, not lifetime count. Defined first because the funder seed
// and its threshold derive from it.
export const MBR_DEPOSIT_SLOTS: bigint = (() => {
  const raw = import.meta.env.VITE_ZS_MBR_DEPOSIT_SLOTS
  const n = raw ? Number(raw) : NaN
  return Number.isInteger(n) && n > 0 ? BigInt(n) : 10n
})()

// Up-front sizing estimates for the funder seed + seed threshold. These only
// SIZE the seed; the on-chain deposit uses the real mbrForTicket() read at
// deposit time. Per-slot is a deliberate over-pad of mbrForTicket()
// (~0.1153 ALGO) rounded up to 0.116 ALGO so the seed never under-provisions a
// slot. Fixed setup MBR = base (0.1) + vUSDC opt-in (0.1) + escrow-app
// local-state opt-in (≈0.271).
const MBR_PER_SLOT_MICROALGOS = 116_000n
// .2 for ALGO+USDC opt-in + .271 for escrow-app local-state opt-in
const FIXED_SETUP_MBR_MICROALGOS = 471_000n
// The free-quota box: the contract charges mbrForFreeQuota() (22_500) against
// the prepaid pool the first time the payer opens a FREE (max_price 0) ticket,
// and never refunds it — the box is never deleted, by design. Every floor here
// has to carry it, because an account provisioned for exactly N slots and no
// spare silently drops to N-1 the moment it sends its first free message: the
// box debit comes straight out of the pool. Padded like the per-slot estimate;
// the on-chain deposit uses the real mbrForFreeQuota() read at deposit time
// (and drops to 0 once the box exists — see resolveFreeQuotaMbrDue).
const FREE_QUOTA_MBR_MICROALGOS = 23_000n
// Spendable headroom left after a full setup (payer-signed fees; per-turn ALGO
// is ~0 since open()/settle() outer fees are operator-pooled).
const SETUP_HEADROOM_MICROALGOS = 500_000n
// What a fully-provisioned new account needs: fixed MBR + the pool deposit +
// the one-time free-quota box + headroom. Scales with the configured working
// set; all of it is recoverable EXCEPT the free-quota box term. At the default
// 10 slots ≈ 2.15 ALGO.
export const REQUIRED_SETUP_MICROALGOS =
  FIXED_SETUP_MBR_MICROALGOS +
  MBR_DEPOSIT_SLOTS * MBR_PER_SLOT_MICROALGOS +
  FREE_QUOTA_MBR_MICROALGOS +
  SETUP_HEADROOM_MICROALGOS

// The SELF-DEPOSIT lane's minimum: what onboarding states, and — because the
// deposit lane defers provisioning to it — what the client actually waits for
// before spending a cent of the user's ALGO on opt-ins and MBR. One number,
// displayed and enforced, which is the whole point.
//
// It was two numbers and then three, and every version drifted. The reason for
// 5: a deposit at the old 3 nets only ~$0.07 USDC after setup + swap, BELOW the
// $0.10 emergency reserve — so the flow's own recommended deposit left the
// account at $0.00 spendable, provisioned but unable to do anything with it. 5
// nets ~$0.40 (~$0.30 spendable) and carries margin against ALGO price drops.
//
// Below this the deposit lane holds: no opt-in, no MBR spend, no swap, and the
// raw ALGO balance therefore IS the cumulative total the shortfall message
// counts toward (nothing has been consumed or converted). That is what lets one
// ALGO-denominated sentence cover the whole sub-minimum band without any
// deposit-history bookkeeping.
//
// It does NOT apply to the trial lane, which still provisions at
// MIN_VIABLE_SETUP_MICROALGOS below — the sponsor grant IS that floor. Nor to
// already-provisioned accounts, which never reach the gate at all.
export const DEPOSIT_LANE_MIN_MICROALGOS =
  REQUIRED_SETUP_MICROALGOS > 5_000_000n ? REQUIRED_SETUP_MICROALGOS : 5_000_000n

// --- Bare-minimum provisioning (the free-model / sponsored-trial floor) ------
//
// A brand-new account can't open even a *free* (cost = 0) ticket without one-
// time ALGO: base-account MBR, a USDC ASA opt-in, the escrow-app local-state
// opt-in, MBR for its ticket boxes, and the free-quota box the first free open
// creates. MIN_VIABLE_SETUP is the ABSOLUTE bare minimum covering all of those
// for MIN_TICKET_SLOTS concurrent tickets. It is
// (a) the floor the self-fund path gates the USDC opt-in on — for EVERY account,
// sponsored or self-deposited, not just the trial — and (b) exactly what the
// sponsor grant sends. Above it, ensureMbrDeposit funds as many slots as the
// balance affords, up to MBR_DEPOSIT_SLOTS: the 10-slot working set is an IDEAL,
// not a requirement, so a larger manual deposit grows the pool while a bare-
// minimum account still gets its MIN_TICKET_SLOTS slots.

// Bare-minimum concurrent tickets a new account is provisioned for. (The
// affordable-slots CAP / ideal working set stays MBR_DEPOSIT_SLOTS.)
export const MIN_TICKET_SLOTS = 2n

// Network fees for the setup txns (USDC opt-in + the MBR-pool deposit group)
// plus a small operating buffer so the account isn't left exactly at min-balance.
const SETUP_FEE_BUDGET_MICROALGOS = 10_000n

// Absolute bare minimum to make an account usable on free models:
//   FIXED_SETUP_MBR (base 0.1 + USDC ASA 0.1 + escrow local-state 0.271 = 0.471)
//   + MIN_TICKET_SLOTS × MBR_PER_SLOT (2 × 0.116 = 0.232)
//   + FREE_QUOTA_MBR (0.023)
//   + SETUP_FEE_BUDGET (0.010)
//   = 0.736 ALGO
// Below this the self opt-in can't safely run, so the self-fund path reports
// 'needs-funding' and waits for more ALGO. All of it is recoverable MBR except
// the free-quota box term.
//
// The quota term is load-bearing, not padding: ensureMbrDeposit funds whole
// slots out of spendable balance FIRST and only adds the sub-slot quota term if
// the wallet still covers it on top (dropping it otherwise, deliberately —
// slots are what serve requests). Without it here, an account seeded at exactly
// this floor funds its two slots, drops the quota term for want of ~0.014 ALGO,
// and then permanently loses a slot to the box debit on its first free message
// — with no spendable ALGO left for the sub-slot top-up to self-heal.
export const MIN_VIABLE_SETUP_MICROALGOS =
  FIXED_SETUP_MBR_MICROALGOS +
  MIN_TICKET_SLOTS * MBR_PER_SLOT_MICROALGOS +
  FREE_QUOTA_MBR_MICROALGOS +
  SETUP_FEE_BUDGET_MICROALGOS

// What the sponsor server sends a freshly-created account: exactly the bare
// minimum above (~0.74 ALGO, recoverable MBR apart from the free-quota box —
// no USDC). The global daily budget cap (sponsor-gate) is denominated in
// multiples of this.
export const SPONSOR_GRANT_MICROALGOS = MIN_VIABLE_SETUP_MICROALGOS
