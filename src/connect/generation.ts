/**
 * Which generation of an origin's key is live: the lowest one whose tombstone
 * (./tombstone) is not in the escrow.
 *
 * The chain is the only record. A generation kept on the device would let a
 * second device, or this one after its storage is cleared, hand out a key the
 * user already revoked.
 */
import algosdk from 'algosdk'

/**
 * Revokes of one app a user can make before connect refuses it. Each locks
 * the escrow's tombstone cost (mbrForTombstone, 15,700 µALGO today) for good,
 * and the walk is one read per GENERATION_WALK_BATCH generations, so the cap
 * bounds a popup's wait rather than anything a user is expected to reach.
 */
export const MAX_GENERATION_WALK = 64

/**
 * Generations asked about in one read: as many as one simulate group takes
 * (the SDK's TOMBSTONE_READ_MAX, which a test holds this to). A literal so
 * this module needs nothing from the SDK or ./chain.
 */
export const GENERATION_WALK_BATCH = 15

export class GenerationWalkError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GenerationWalkError'
  }
}

export interface GenerationKeys {
  card: Uint8Array
  tombstone: Uint8Array
}

export interface ResolveLiveGenerationDeps {
  /** The card and tombstone public keys for a generation, from the session worker. */
  keys: (generation: number) => Promise<GenerationKeys>
  /**
   * Whether each tombstone address is set, in order, all from one read.
   * Must throw when the chain can't be read: an unread tombstone is not an absent one.
   */
  tombstonesSet: (tombstoneAddresses: string[]) => Promise<boolean[]>
  maxWalk?: number
  batch?: number
}

export async function resolveLiveGeneration(
  deps: ResolveLiveGenerationDeps,
): Promise<{ generation: number; cardAddress: string }> {
  const maxWalk = deps.maxWalk ?? MAX_GENERATION_WALK
  const batch = deps.batch ?? GENERATION_WALK_BATCH
  if (!Number.isSafeInteger(batch) || batch < 1) {
    throw new Error(`connect: a generation walk batch of ${batch}`)
  }
  for (let first = 0; first < maxWalk; first += batch) {
    const generations = Array.from(
      { length: Math.min(batch, maxWalk - first) },
      (_, i) => first + i,
    )
    const keys = await Promise.all(generations.map((generation) => deps.keys(generation)))
    const set = await deps.tombstonesSet(keys.map((k) => algosdk.encodeAddress(k.tombstone)))
    // Not a GenerationWalkError, which says every generation is revoked: an
    // answer that does not line up with the question is no answer at all, and
    // a missing entry must never read as "not set".
    if (set.length !== keys.length) {
      throw new Error(`connect: ${set.length} tombstone answers for ${keys.length} generations`)
    }
    for (let i = 0; i < keys.length; i++) {
      if (set[i] === false) {
        return { generation: generations[i], cardAddress: algosdk.encodeAddress(keys[i].card) }
      }
      if (set[i] !== true) throw new Error('connect: a tombstone answer that is not a bool')
    }
  }
  throw new GenerationWalkError(`all ${maxWalk} generations are revoked`)
}
