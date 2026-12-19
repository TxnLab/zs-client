// The merge algebra. Pure: no IndexedDB, no filesystem, no codec. Given the
// set of copies of a record that currently exist across every device's
// subtree, decide what the record should be.
//
// Two rules carry the whole design, and both are easy to "simplify" into
// bugs, so they are stated here and pinned by tests named after them.
//
// **1. Merge never keys on `updatedAt`.** `conversationRenamed`,
// `conversationPinned` and `conversationSystemPromptSet` deliberately do not
// bump it (the reducers say so, because bumping would re-sort the sidebar on
// a rename). A last-write-wins keyed on `updatedAt` would therefore drop a
// rename on the floor while reporting success. Instead each independently
// editable field is its own LWW register with its own stamp, so a rename on
// one machine and a pin on another both survive.
//
// **2. A tombstone beats everything, for as long as it exists.** Not the
// highest stamp — everything, including a strictly later edit. Deleting a chat
// is a privacy action, and resurrecting one the user deleted because another
// device happened to touch it afterwards is a worse failure than losing that
// touch. There is deliberately no state in this system in which a deleted chat
// can come back.
//
// Tombstones are therefore PERMANENT. The obvious way to bound them — retire
// one once no file for its record exists anywhere in the folder — is unsound
// here, and was briefly implemented before a test caught it: ingesting is not
// republishing, so a device that pulled a record holds it in IndexedDB with
// no file of its own in the folder. "No file anywhere" says nothing about
// whether that device has applied the deletion, and retiring on that basis
// strands the delete on every device that had only ingested the record.
//
// Bounding them properly needs each device to acknowledge the deletions it
// has applied, which is a protocol this does not have. Until then a tombstone
// is a few hundred bytes that lives forever.

import { compareStamps, maxStamp } from './clock.ts'
import {
  CONVERSATION_REGISTERS,
  MESSAGE_REGISTERS,
  type ConversationRegister,
  type ConversationStamps,
  type MessageStamps,
  type Stamp,
  type TombstoneEnvelope,
} from './types.ts'
import type { ConversationRecord, MessageRecord } from '../schema.ts'

export interface ConversationCandidate {
  deviceId: string
  stamps: ConversationStamps
  record: ConversationRecord
}

export interface MessageCandidate {
  deviceId: string
  stamps: MessageStamps
  record: MessageRecord
}

export interface TombstoneCandidate {
  deviceId: string
  stamp: Stamp
  target: TombstoneEnvelope['target']
}

/**
 * Pick the winning candidate for one register.
 *
 * A stamp ends with its minting device's id, so two candidates for the same
 * record can never produce an exact tie unless one device wrote the same
 * record twice — which the layout makes impossible (one file per device per
 * record). The `deviceId` fallback is therefore unreachable in practice, and
 * exists so the function is a total order rather than a partial one: every
 * device must compute the same answer without coordinating, and "whatever
 * order the directory listing happened to arrive in" is not that.
 */
function winnerFor<C extends { deviceId: string; stamps: Record<string, Stamp> }>(
  candidates: readonly C[],
  register: string,
): C {
  let best = candidates[0]
  for (let i = 1; i < candidates.length; i++) {
    const c = candidates[i]
    const cmp = compareStamps(c.stamps[register], best.stamps[register])
    if (cmp > 0 || (cmp === 0 && c.deviceId < best.deviceId)) best = c
  }
  return best
}

function maxStamps<S extends Record<string, Stamp>>(
  candidates: readonly { stamps: S }[],
  registers: readonly string[],
): S {
  const out = {} as Record<string, Stamp>
  for (const r of registers) {
    let acc = candidates[0].stamps[r]
    for (let i = 1; i < candidates.length; i++) acc = maxStamp(acc, candidates[i].stamps[r])
    out[r] = acc
  }
  return out as S
}

/**
 * The per-register maximum across a set of stamp maps.
 *
 * Exported so a caller can decide whether anything needs applying using only
 * the stamps it already has indexed — without opening a single record file.
 * That check is what keeps a poll from re-reading an archive whose message
 * blobs each carry a pasted image inline.
 */
export function mergedStamps(
  stampSets: readonly Record<string, Stamp>[],
  registers: readonly string[],
): Record<string, Stamp> {
  const out: Record<string, Stamp> = {}
  for (const r of registers) {
    let acc = ''
    for (const set of stampSets) acc = maxStamp(acc, set[r] ?? '')
    out[r] = acc
  }
  return out
}

/** The newest tombstone for a record. Any tombstone deletes; this just picks one to record. */
export function newestTombstone(
  tombstones: readonly TombstoneCandidate[],
): TombstoneCandidate | null {
  if (tombstones.length === 0) return null
  let best = tombstones[0]
  for (let i = 1; i < tombstones.length; i++) {
    const t = tombstones[i]
    const cmp = compareStamps(t.stamp, best.stamp)
    if (cmp > 0 || (cmp === 0 && t.deviceId < best.deviceId)) best = t
  }
  return best
}

export type ConversationResolution =
  | { outcome: 'deleted'; tombstone: TombstoneCandidate }
  /** One candidate wins every register — its record is usable verbatim, no decrypt. */
  | { outcome: 'dominating'; winner: ConversationCandidate; stamps: ConversationStamps }
  /**
   * Different candidates win different registers: a genuine concurrent edit
   * (renamed here, pinned there). The caller must decrypt each named winner,
   * take that field from it, re-encrypt, and republish under its own device
   * id with `stamps` — which are the per-register maxima, so the republished
   * copy dominates every parent and the split collapses on the next pass.
   *
   * This is the only path in the entire mirror that handles cleartext.
   */
  | {
      outcome: 'split'
      winners: Record<ConversationRegister, ConversationCandidate>
      stamps: ConversationStamps
    }

export function resolveConversation(
  candidates: readonly ConversationCandidate[],
  tombstones: readonly TombstoneCandidate[],
): ConversationResolution | null {
  const tomb = newestTombstone(tombstones)
  if (tomb) return { outcome: 'deleted', tombstone: tomb }
  if (candidates.length === 0) return null

  const winners = {} as Record<ConversationRegister, ConversationCandidate>
  for (const r of CONVERSATION_REGISTERS) winners[r] = winnerFor(candidates, r)
  const stamps = maxStamps(candidates, CONVERSATION_REGISTERS) as ConversationStamps

  const first = winners[CONVERSATION_REGISTERS[0]]
  const unanimous = CONVERSATION_REGISTERS.every((r) => winners[r] === first)
  if (unanimous) return { outcome: 'dominating', winner: first, stamps }
  return { outcome: 'split', winners, stamps }
}

export type MessageResolution =
  | { outcome: 'deleted'; tombstone: TombstoneCandidate }
  | { outcome: 'dominating'; winner: MessageCandidate; stamps: MessageStamps }

/**
 * Messages carry a single register, so a split is not representable — which
 * is deliberate, not an omission. The only mutable message content is
 * `items` (edit / compaction) plus the receipt and usage figures, and those
 * are written by the device that ran the turn. Modelling them as independent
 * registers would invent a concurrency that cannot occur and would then have
 * to invent a rule for reconciling half a message.
 */
export function resolveMessage(
  candidates: readonly MessageCandidate[],
  tombstones: readonly TombstoneCandidate[],
): MessageResolution | null {
  const tomb = newestTombstone(tombstones)
  if (tomb) return { outcome: 'deleted', tombstone: tomb }
  if (candidates.length === 0) return null
  const winner = winnerFor(candidates, 'body')
  return { outcome: 'dominating', winner, stamps: maxStamps(candidates, MESSAGE_REGISTERS) }
}

/**
 * May this device retire its own copy of a record?
 *
 * Eligible only when some OTHER copy that is present right now dominates it
 * component-wise — every register at least as new, at least one strictly
 * newer. Note the quantifier: dominated by a *single* other file, never by
 * the union of several. That is what makes the rule safe without
 * coordination.
 *
 * Why it cannot race: for `c` to be eligible some strictly-dominating copy
 * must exist, so a copy holding a unique maximum for any register is
 * dominated by nothing and is never eligible on any device. The maximum for
 * every register is therefore held by at least one file at every instant, and
 * two devices cannot concurrently delete the last holder of a maximum,
 * because neither can see anything above it. (This is also why the split
 * republish is safe: it carries the maxima, so it dominates its parents and
 * makes them collectable.)
 */
export function isGcEligible<C extends { deviceId: string; stamps: Record<string, Stamp> }>(
  candidate: C,
  all: readonly C[],
  registers: readonly string[],
): boolean {
  for (const other of all) {
    if (other === candidate || other.deviceId === candidate.deviceId) continue
    let strictlyNewerSomewhere = false
    let dominatesEverywhere = true
    for (const r of registers) {
      const cmp = compareStamps(other.stamps[r], candidate.stamps[r])
      if (cmp < 0) {
        dominatesEverywhere = false
        break
      }
      if (cmp > 0) strictlyNewerSomewhere = true
    }
    if (dominatesEverywhere && strictlyNewerSomewhere) return true
  }
  return false
}

/**
 * Conversations whose deletion suppresses their messages wholesale.
 *
 * Applying a conversation tombstone goes through `deleteConversationRecord`,
 * which already cascades to that conversation's messages inside one
 * transaction — so a deleted chat costs one tombstone rather than one per
 * turn, and a peer that has not yet seen the cascade still stops ingesting
 * and pushing that conversation's messages.
 */
export function suppressedConversationIds(tombstones: readonly TombstoneCandidate[]): Set<string> {
  const out = new Set<string>()
  for (const t of tombstones) {
    if (t.target.kind === 'conv') out.add(t.target.id)
  }
  return out
}
