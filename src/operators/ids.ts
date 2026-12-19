/*
 * Copyright (c) 2026. TxnLab Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * On-chain id narrowing, in its own leaf module.
 *
 * `selection-adapter.ts` re-exports it. A leaf, so a module the adapter imports
 * can narrow an id without importing the adapter back; the alternative, a bare
 * `Number(id)`, is exactly the silent precision loss the assert exists to
 * prevent.
 */

/**
 * Narrow an on-chain id (bigint) — an operator id OR a node id — to the `number`
 * the shared `selection.Operator` uses. Both are monotonic counters that stay
 * well within the safe-integer range; we assert rather than silently lose
 * precision if that ever stops being true.
 */
export function idToNumber(id: bigint): number {
  if (id > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`id ${id} exceeds Number.MAX_SAFE_INTEGER`)
  }
  return Number(id)
}
