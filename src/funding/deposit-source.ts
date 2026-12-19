/**
 * Where a deposit that just landed came from, and the one-line success note
 * that describes it.
 *
 * Two surfaces reach a "you're funded" screen — the recurring Balance & funds
 * modal (`src/chat/balance-funds-modal.tsx`) and the first-run onboarding flow
 * (`src/onboarding/onboarding-steps.tsx`) — and both must say what actually
 * happened. Onboarding used to hardcode the ALGO wording, which is right for
 * most arrivals but wrong for the one path that converts nothing: a direct USDC
 * send. Keeping the copy table and the derivation here means the two surfaces
 * can't drift, and keeps this module import-light so either can use it.
 *
 * Note that the card lane can ALSO deliver ALGO — Unifold requests native ALGO
 * for a not-yet-opted-in account (see `unifold-lane.tsx`) — so that path can
 * convert exactly like a plain ALGO send. It gets its own copy not because the
 * mechanism differs but because the user thinks in terms of the lane they
 * chose, not the leg underneath it. Only `usdc` describes an arrival with no
 * conversion at all.
 *
 * Detection is therefore thin: the LANE identifies the card path, and inside
 * the single crypto lane the only thing separating an ALGO send from a direct
 * USDC send is whether an ALGO→USDC sweep was observed while waiting.
 */

/** Which deposit path is in flight. `null` ⇒ none entered (see the note in
 *  {@link resolveDepositSource} about the conservative default). */
export type DepositLane = 'card' | 'crypto'

export type DepositSource = 'algo' | 'usdc' | 'card' | 'usdc-algo-pending'

export const SUCCESS_NOTE: Record<DepositSource, string> = {
  algo: 'Your ALGO was swapped to USDC — the currency each request settles in.',
  usdc: 'Your USDC was added successfully — no conversion needed.',
  card: 'Your card purchase arrived as dollars, ready to spend per message.',
  // The user rescued a stalled ALGO deposit by sending USDC. Three things this
  // must do: NOT claim a swap happened (this case used to render the `algo`
  // note, which was simply false), say the ALGO is safe, and say the retry
  // continues — the deposit is not lost, just unconverted.
  'usdc-algo-pending':
    'Your USDC was added — you’re ready to go. Your earlier ALGO hasn’t converted yet; it’s safe in your account and we’ll keep trying.',
}

/**
 * Resolve what to tell the user about the deposit that just landed.
 *
 * `sawConverting` must be a LATCH (an ALGO→USDC sweep was observed at any point
 * while the deposit was outstanding), not an instantaneous read: by the time
 * USDC has arrived the sweep is already over, so sampling the autoswap state at
 * landing time always reads false.
 *
 * With no lane and no observed sweep — e.g. USDC arrived while the user sat on
 * the picker, or a funder seeded the account — this returns `'usdc'`. That is
 * the conservative default on purpose: claiming a conversion that didn't happen
 * is worse than staying quiet about one that did.
 *
 * `algoPending` is the one case where staying quiet isn't enough: USDC landed
 * while an EARLIER ALGO deposit is still stuck unconverted (a stalled swap), so
 * the note has to account for the ALGO the user can still see in the account.
 * It only refines the no-sweep branch — an observed sweep still wins.
 */
export function resolveDepositSource({
  lane,
  sawConverting,
  algoPending = false,
}: {
  lane: DepositLane | null
  sawConverting: boolean
  /** A forward (ALGO→USDC) conversion is outstanding and stalled. */
  algoPending?: boolean
}): DepositSource {
  if (lane === 'card') return 'card'
  if (sawConverting) return 'algo'
  return algoPending ? 'usdc-algo-pending' : 'usdc'
}
