// The SDK Client's SpendGuard. Its rule: a ticket's max price may not exceed
// what the payer can spend of its USDC (spendable.ts), and equal is allowed.
//
// The chain is the backstop: an open the balance
// can't fund fails as a whole group and costs nothing, so nothing here counts
// tickets in flight. The guard only turns the plain case away cleanly, as
// insufficient_balance, before an open is tried. The SDK asks synchronously,
// so it decides on the read refresh() took before the turn. With no read, or
// a failed one, it allows.

import type { SpendGuard } from '@txnlab/zerosignal'

export interface ZsSpendGuardDeps {
  /** The payer's USDC holding, in base units. */
  readUsdc: () => Promise<bigint>
  /** What the payer can spend of that holding, as the rail's rule has it. */
  spendable: (usdcBaseUnits: bigint) => bigint
}

export interface ZsSpendGuard extends SpendGuard {
  /** Reads the balance the turn's checks decide on: before each turn, after a deposit. */
  refresh(): Promise<void>
}

/** A refusal at a checkpoint, as the SDK reads any throw: kind spend_cap. */
export class SpendCapError extends Error {
  constructor(
    readonly spendable: bigint,
    readonly wanted: bigint,
  ) {
    super(`spendable ${spendable} < ${wanted}`)
    this.name = 'SpendCapError'
  }
}

export function zsSpendGuard(deps: ZsSpendGuardDeps): ZsSpendGuard {
  let usdc: bigint | undefined

  function check(wanted: number): void {
    // Not a number of microUSDC: the open's own checks are the backstop.
    if (usdc === undefined || !Number.isFinite(wanted)) return
    const want = BigInt(Math.ceil(wanted))
    const spendable = deps.spendable(usdc)
    if (spendable < want) throw new SpendCapError(spendable, want)
  }

  return {
    async refresh() {
      try {
        usdc = await deps.readUsdc()
      } catch (err) {
        usdc = undefined
        console.warn('[zs/low-balance] balance read failed', err)
      }
    },
    admit: check,
    reserve: (_ticketId, maxPrice) => check(maxPrice),
    settle() {},
    release() {},
  }
}
