/**
 * Keyed conversation-history carry for account-to-account migration
 * (Path 2). Account A and account B have DIFFERENT passkeys → different
 * rootKeys → different `dek.content` DEKs, so A's ciphertext does NOT open
 * under B. The carry therefore decrypts each record under A's `dek.content`
 * (the worker's AUXILIARY slot, loaded from A's phrase or a fresh assertion)
 * and RE-ENCRYPTS it under B's `dek.content` (the primary slot of the
 * freshly-minted destination), preserving the record id so the record-ID-only
 * AAD (`conv:{id}`, `msg:{conversationId}:{id}`) reproduces exactly on B.
 *
 * It decrypts, re-encrypts and puts, keyed on two real AGE codecs. It is
 * source-agnostic: the records may come from A's
 * on-device per-profile IDB (`readProfileHistoryRecords`) or from an
 * uploaded Path 1 backup envelope (`parseHistoryBackup`) — both are raw
 * AGE ciphertext under A's `dek.content`, so both feed the same loop.
 *
 * Folded into the shared move core so both `/migrate` and passkey-loss
 * `/recover` carry history (the latter previously moved funds only). The
 * caller re-hydrates the slice after the carry (mirroring `importHistory*`).
 */

import { conversationAAD, messageAAD, type EncryptionCodec } from './codec.ts'
import { writeProfileHistoryRecords } from './idb.ts'
import type { ConversationRecord, MessageRecord } from './schema.ts'

export interface HistoryCarrySource {
  conversations: ConversationRecord[]
  messages: MessageRecord[]
}

export interface HistoryCarryCounts {
  conversationsRead: number
  conversationsCarried: number
  conversationsSkipped: number
  conversationsFailed: number
  messagesRead: number
  messagesCarried: number
  messagesSkipped: number
  messagesFailed: number
  // Decrypt/re-encrypt failures, one note per record, safe to log.
  notes: string[]
}

export interface HistoryCarryArgs {
  /** Raw records sealed under the SOURCE's `dek.content` (idb or file). */
  source: HistoryCarrySource
  /** Codec for the SOURCE's `dek.content` (worker auxiliary slot). */
  srcCodec: EncryptionCodec
  /** Codec for the DESTINATION's `dek.content` (worker primary slot). */
  dstCodec: EncryptionCodec
  /** Destination profile's credentialId — its per-profile DB is the target. */
  destCredentialId: string
}

/**
 * Decrypt-under-A → re-encrypt-under-B → write into B's per-profile DB,
 * preserving record ids. Per-record tolerant: a single record that fails to
 * decrypt (e.g. a foreign blob that slipped into the source set) is counted
 * and skipped rather than aborting the whole carry — mirrors hydrate's
 * skip-on-fail posture. Writes are additive and
 * dedupe-by-id, so re-running is idempotent.
 */
export async function carryHistory(args: HistoryCarryArgs): Promise<HistoryCarryCounts> {
  const { source, srcCodec, dstCodec, destCredentialId } = args
  const counts: HistoryCarryCounts = {
    conversationsRead: source.conversations.length,
    conversationsCarried: 0,
    conversationsSkipped: 0,
    conversationsFailed: 0,
    messagesRead: source.messages.length,
    messagesCarried: 0,
    messagesSkipped: 0,
    messagesFailed: 0,
    notes: [],
  }

  const reConversations: ConversationRecord[] = []
  for (const rec of source.conversations) {
    try {
      const aad = conversationAAD(rec.id)
      const plaintext = await srcCodec.decrypt(rec.encrypted, aad)
      const encrypted = await dstCodec.encrypt(plaintext, aad)
      // Preserve id + timestamps + dirty verbatim; only `encrypted` is
      // recoded. The id carry is what makes the AAD reproduce on B.
      reConversations.push({
        id: rec.id,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
        dirty: rec.dirty,
        encrypted,
      })
    } catch (err) {
      counts.conversationsFailed += 1
      counts.notes.push(
        `conversation ${rec.id}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  const reMessages: MessageRecord[] = []
  for (const rec of source.messages) {
    try {
      const aad = messageAAD(rec.conversationId, rec.id)
      const plaintext = await srcCodec.decrypt(rec.encrypted, aad)
      const encrypted = await dstCodec.encrypt(plaintext, aad)
      const out: MessageRecord = {
        id: rec.id,
        conversationId: rec.conversationId,
        role: rec.role,
        createdAt: rec.createdAt,
        terminalReason: rec.terminalReason,
        dirty: rec.dirty,
        encrypted,
      }
      // Carry the pub-side `model` attribution verbatim when present — it's
      // clear metadata on the record (not inside `encrypted`), and its
      // `operatorId` is a bigint. Omit when absent so legacy decoders see
      // the same on-disk shape (schema-evolution pattern).
      if (rec.model) out.model = rec.model
      reMessages.push(out)
    } catch (err) {
      counts.messagesFailed += 1
      counts.notes.push(`message ${rec.id}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const written = await writeProfileHistoryRecords(destCredentialId, reConversations, reMessages)
  counts.conversationsCarried = written.conversationsAdded
  counts.conversationsSkipped = written.conversationsSkipped
  counts.messagesCarried = written.messagesAdded
  counts.messagesSkipped = written.messagesSkipped
  return counts
}
