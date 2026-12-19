/**
 * Whether a group whose send or confirmation failed landed after all, decided
 * from the group's own transaction ids.
 *
 * Connect signs every group it sends (the setup swap, the card's fund group, a
 * revoke's kill and sweep) valid for a few rounds only, and a group is atomic,
 * so once every block in that window has been read without its ids it never
 * can land. Until then the caller holds what it holds (the account's lock
 * above all) and decides nothing.
 *
 * Blocks, not algod's pending-transaction lookup: the public algod is
 * load-balanced, and a node that is behind answers 404 or "pending" for a group
 * that already confirmed, so absence there proves nothing. A block's contents
 * are the same on every node of the network; a node that does not have the
 * block yet fails the read, and a failed read decides nothing.
 *
 * No I/O here: the reads arrive as `GroupWatchDeps`.
 */

/**
 * The widest window the watch will wait out, in rounds past the first valid
 * one. Every group Connect signs fits it (pinned in group-watch.test.ts); a
 * wider one could keep the account locked for minutes.
 */
export const GROUP_WATCH_MAX_WINDOW_ROUNDS = 10n
/** Between passes, after a read that failed: about a round. */
export const GROUP_WATCH_PAUSE_MS = 3_000
/**
 * When to stop waiting for a node that cannot be read. Ten rounds are about
 * half a minute; this leaves room for a node that drops out for a while.
 */
export const GROUP_WATCH_MAX_MS = 120_000

/** A signed group: its transaction ids, and the rounds it can confirm in. */
export interface GroupRef {
  txIds: string[]
  /** The first round the group can confirm in. */
  firstValid: bigint
  /** The last round the group can confirm in, inclusive. */
  lastValid: bigint
}

export type GroupVerdict =
  /** One of its ids is in the block at `round`. */
  | { kind: 'confirmed'; round: bigint }
  /** Every block it could confirm in has been read without it. */
  | { kind: 'expired' }
  /** The watch could not tell, or was not built to. */
  | { kind: 'unknown' }

export interface GroupWatchDeps {
  /** Throws unless the node being read serves the network the group was signed for. */
  checkNetwork(): Promise<void>
  /** The ids in that block. Throws when the block cannot be read (yet). */
  blockTxIds(round: bigint): Promise<string[]>
  pause(ms: number): Promise<void>
  /** A clock that never steps backwards (performance.now), in ms. */
  now(): number
}

/**
 * Reads the group's window a block at a time, each block once. A read that
 * throws ends the pass; the next pass, a pause later, starts at the block that
 * failed.
 *
 * The network is checked at the start of each pass and once more before
 * `expired`: a node on another network has clean blocks at the same round
 * numbers. A match needs no such check, since a transaction id commits to the
 * network's genesis hash and so is found on no other network.
 */
export async function watchGroup(ref: GroupRef, deps: GroupWatchDeps): Promise<GroupVerdict> {
  if (ref.txIds.length === 0 || ref.lastValid - ref.firstValid > GROUP_WATCH_MAX_WINDOW_ROUNDS) {
    return { kind: 'unknown' }
  }
  const ids = new Set(ref.txIds)
  const start = deps.now()
  let next = ref.firstValid
  for (;;) {
    try {
      await deps.checkNetwork()
      for (; next <= ref.lastValid; next++) {
        const inBlock = await deps.blockTxIds(next)
        if (inBlock.some((id) => ids.has(id))) return { kind: 'confirmed', round: next }
      }
      await deps.checkNetwork()
      return { kind: 'expired' }
    } catch {
      // Checked only here, after a pass that failed: a verdict the last pass
      // reached is worth more than having stopped on time.
      if (deps.now() - start >= GROUP_WATCH_MAX_MS) return { kind: 'unknown' }
      await deps.pause(GROUP_WATCH_PAUSE_MS)
    }
  }
}
