/**
 * Whether a setup swap whose send threw landed after all: the group watch
 * (./group-watch) under the names Approve's swap path was built with.
 *
 * The router sends the swap and then waits for it to confirm, and that wait
 * can fail by itself. Approve holds the account's lock while it finds out: let
 * go too early and the chat tab's autoswap sells the bought ALGO straight
 * back. So the swap is signed valid for a few rounds only, and the watch
 * decides from blocks whether it ever can land.
 */
import {
  GROUP_WATCH_MAX_MS,
  GROUP_WATCH_MAX_WINDOW_ROUNDS,
  GROUP_WATCH_PAUSE_MS,
  watchGroup,
  type GroupRef,
  type GroupVerdict,
  type GroupWatchDeps,
} from './group-watch'

/**
 * How far past its first valid round a swap Approve signs may still confirm:
 * the window is inclusive at both ends, so eleven blocks in all. As wide as
 * the watch will wait out, and no wider.
 */
export const SWAP_VALIDITY_ROUNDS = GROUP_WATCH_MAX_WINDOW_ROUNDS
export const SWAP_WATCH_PAUSE_MS = GROUP_WATCH_PAUSE_MS
export const SWAP_WATCH_MAX_MS = GROUP_WATCH_MAX_MS

export type SwapRef = GroupRef
export type SwapVerdict = GroupVerdict
export type SwapWatchDeps = GroupWatchDeps

export const watchSwap = watchGroup
