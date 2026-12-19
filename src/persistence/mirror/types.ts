// Wire vocabulary for the folder mirror — the sealed envelopes that carry
// chat records into a user-chosen (usually cloud-synced) directory.
//
// The folder must be the user's own storage, never ours: there is no
// first-party backend. The verbatim-ciphertext posture is the one-shot
// backup's.
//
// The envelope carries the stored record VERBATIM — the existing AGE blob
// under `dek.content` plus its pub fields — and seals the whole thing again
// under a sibling `dek.mirror` identity. Two consequences worth stating,
// because they are the reason the design works at all:
//
//   1. The fast path never decrypts. Push and pull move bytes; only a
//      genuine concurrent-edit split (see merge.ts) ever opens the inner
//      blob. Same property `history-backup.ts` relies on.
//   2. Nothing the pub/priv split leaves in the clear for IDB indexing —
//      `createdAt`, `role`, `terminalReason`, `model.operatorId` — reaches
//      the sync provider, because the outer seal covers the whole record.

import type { ConversationRecord, MessageRecord } from '../schema.ts'

export const MIRROR_FORMAT = 'zs-mirror'
export const MIRROR_VERSION = 1

export type MirrorKind = 'conv' | 'msg' | 'tomb' | 'head'

/**
 * Hybrid-logical-clock stamp, `<ms>.<counter>.<deviceId>` with fixed-width
 * zero-padded numeric parts so a plain string compare IS the total order.
 * See clock.ts for why a wall clock alone is not enough.
 */
export type Stamp = string

// The per-field LWW registers a conversation carries. `body` covers
// everything that is not independently editable (createdAt, updatedAt,
// developerContext, dirty, and the ciphertext itself).
//
// The split exists because `conversationRenamed` / `conversationPinned` /
// `conversationSystemPromptSet` deliberately do NOT bump `updatedAt` (see
// the reducer comments in state/conversation/slice.ts) — so a merge keyed on
// `updatedAt` would silently discard a rename. Registers give each editable
// field its own causality.
export const CONVERSATION_REGISTERS = ['title', 'pinnedAt', 'systemPrompt', 'body'] as const
export type ConversationRegister = (typeof CONVERSATION_REGISTERS)[number]

// Messages get a single register. The only mutable message content is
// `items` (edit / compaction) plus the receipt and usage numbers, and those
// are written by the same device that ran the turn — so splitting them into
// independent registers would model a concurrency that cannot occur.
export const MESSAGE_REGISTERS = ['body'] as const
export type MessageRegister = (typeof MESSAGE_REGISTERS)[number]

export type ConversationStamps = Record<ConversationRegister, Stamp>
export type MessageStamps = Record<MessageRegister, Stamp>

export interface ConversationEnvelope {
  f: typeof MIRROR_FORMAT
  v: typeof MIRROR_VERSION
  kind: 'conv'
  deviceId: string
  stamps: ConversationStamps
  record: ConversationRecord
}

export interface MessageEnvelope {
  f: typeof MIRROR_FORMAT
  v: typeof MIRROR_VERSION
  kind: 'msg'
  deviceId: string
  stamps: MessageStamps
  record: MessageRecord
}

/**
 * A deletion the user explicitly asked for. Tombstones are the ONLY thing
 * that removes data anywhere in this system — absence of a file never means
 * deletion, in either direction. See merge.ts and push.ts for why that rule
 * is load-bearing rather than fastidious.
 *
 * A conversation tombstone covers its messages too: applying it goes through
 * `deleteConversationRecord`, which already cascades in one transaction, so
 * a deleted chat costs one tombstone rather than one per turn.
 */
export interface TombstoneEnvelope {
  f: typeof MIRROR_FORMAT
  v: typeof MIRROR_VERSION
  kind: 'tomb'
  deviceId: string
  stamp: Stamp
  target: {
    kind: 'conv' | 'msg'
    id: string
    /** Present for message tombstones so a pull can suppress by conversation. */
    conversationId?: string
    /** ISO timestamp, informational only — never a merge key. */
    at: string
  }
}

/**
 * Per-device push counter. A puller reads only its peers' heads; a peer
 * whose `seq` has not moved has its entire subtree skipped, which is what
 * keeps steady-state polling O(devices) instead of O(files).
 *
 * Deliberately advisory: cloud providers replicate files in arbitrary order,
 * so a bumped `seq` can arrive before the records it advertises. "Seq moved
 * but the file is missing" always means "look again later" and never
 * anything stronger. Only timer ticks may skip on it — focus, visibility and
 * manual refresh always enumerate in full.
 */
export interface HeadEnvelope {
  f: typeof MIRROR_FORMAT
  v: typeof MIRROR_VERSION
  kind: 'head'
  deviceId: string
  seq: number
}

export type MirrorEnvelope =
  | ConversationEnvelope
  | MessageEnvelope
  | TombstoneEnvelope
  | HeadEnvelope

/** Malformed, mis-filed, or structurally invalid — never retried until the file changes. */
export class MirrorEnvelopeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MirrorEnvelopeError'
  }
}

/**
 * A format version this build does not know. Distinct from
 * `MirrorEnvelopeError` because the caller must treat it differently: an
 * unknown-version file is left strictly alone — never applied, never
 * garbage-collected — so a newer client sharing the folder does not lose
 * data to an older one.
 */
export class MirrorVersionError extends Error {
  readonly version: unknown
  constructor(version: unknown) {
    super(`unsupported mirror envelope version ${String(version)}`)
    this.name = 'MirrorVersionError'
    this.version = version
  }
}
