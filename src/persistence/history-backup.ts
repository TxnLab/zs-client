// Same-passkey encrypted chat-history backup / restore (Path 1).
//
// Export reads the active profile's RAW stored conversation + message
// records — the verbatim AGE ciphertext blobs plus their clear `pub`
// metadata — and serialises them into a single versioned JSON envelope
// for client-side download. NOTHING is decrypted here (contrast the
// single-chat Markdown export, which decrypts to a plaintext transcript):
// the backup stays encrypted end to end and is only usable on the SAME
// passkey, because the destination re-derives the identical `dek.content`
// DEK and the at-rest AAD is record-ID-only, so the ciphertext decrypts
// by construction on any same-passkey device.
//
// Import parses + validates the envelope and writes the records into the
// ACTIVE profile's DB (never the reconstructed source DB name), additive
// and dedupe-by-record-ID, then the caller re-hydrates. The
// active-profile-DB target decrypts even when a synced passkey surfaces a
// different credentialId.

import { normalizeCiphertextForStorage, toCiphertextBase64 } from './codec.ts'
import {
  getAllConversationRecords,
  getAllMessageRecords,
  importHistoryRecords,
  type ConversationRecord,
  type HistoryImportCounts,
  type MessageRecord,
} from './index.ts'

// Discriminator + version. `format` rejects unrelated JSON files cleanly;
// `version` is the forward-compat hook for a future at-rest codec / AAD
// change.
export const BACKUP_FORMAT = 'zerosignal-chat-backup'
export const BACKUP_VERSION = 1

export interface HistoryBackupEnvelope {
  format: typeof BACKUP_FORMAT
  version: typeof BACKUP_VERSION
  // ISO timestamp the backup was produced. Informational only — not
  // load-bearing for restore.
  exportedAt: string
  conversations: ConversationRecord[]
  messages: MessageRecord[]
}

// Thrown for every user-facing validation failure on import. The message
// is safe to surface verbatim in the Settings UI.
export class HistoryBackupError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HistoryBackupError'
  }
}

// MessageRecord's pub-side `model.operatorId` is a bigint (uint64 operator
// id). JSON can't represent bigint, so we tag it on the way out and revive
// it on the way in, preserving the exact stored shape round-trip. The tag
// is namespaced to avoid colliding with any real string field.
function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? { $bigint: value.toString() } : value
}

function isBigintTag(value: unknown): value is { $bigint: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    '$bigint' in value &&
    typeof (value as { $bigint: unknown }).$bigint === 'string'
  )
}

function bigintReviver(_key: string, value: unknown): unknown {
  return isBigintTag(value) ? BigInt(value.$bigint) : value
}

// The archive format is fixed at a base64 `encrypted` string, which is what
// keeps BACKUP_VERSION at 1 through the at-rest bytes migration:
// an archive written by a newer
// build still restores on an older one, and vice versa. A byte-shaped record
// would otherwise `JSON.stringify` to `{"0":82,"1":...}`: valid JSON that
// `parseHistoryBackup` rejects and that carries no recoverable ciphertext.
// Already-string ciphertext is returned untouched, so a string-shaped archive
// is byte-for-byte what this release's predecessor wrote.
function withBase64Ciphertext<T extends { encrypted: string | Uint8Array }>(record: T): T {
  return typeof record.encrypted === 'string'
    ? record
    : { ...record, encrypted: toCiphertextBase64(record.encrypted) }
}

/**
 * Serialise raw conversation + message records into the versioned backup
 * envelope (pretty-printed JSON). Pure — no IDB, no DOM — so it is
 * unit-testable in isolation, mirroring the single-chat export's split.
 */
export function serializeHistoryBackup(
  conversations: ConversationRecord[],
  messages: MessageRecord[],
  exportedAt: string,
): string {
  const envelope: HistoryBackupEnvelope = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt,
    conversations: conversations.map(withBase64Ciphertext),
    messages: messages.map(withBase64Ciphertext),
  }
  return JSON.stringify(envelope, bigintReplacer, 2)
}

function assertRecordId(value: unknown, kind: string): asserts value is { id: string } {
  if (
    typeof value !== 'object' ||
    value === null ||
    typeof (value as { id?: unknown }).id !== 'string' ||
    typeof (value as { encrypted?: unknown }).encrypted !== 'string'
  ) {
    throw new HistoryBackupError(
      `Backup file is malformed (a ${kind} record is missing id/ciphertext).`,
    )
  }
}

/**
 * Parse + validate a backup file's text into a typed envelope. Rejects
 * non-JSON, the wrong `format`, an unsupported `version`, and structurally
 * malformed record arrays — each with a message safe to show the user.
 */
export function parseHistoryBackup(text: string): HistoryBackupEnvelope {
  let parsed: unknown
  try {
    parsed = JSON.parse(text, bigintReviver)
  } catch {
    throw new HistoryBackupError('This file could not be read as a backup (invalid JSON).')
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new HistoryBackupError("This file isn't a ZeroSignal chat backup.")
  }
  const obj = parsed as Record<string, unknown>
  if (obj.format !== BACKUP_FORMAT) {
    throw new HistoryBackupError("This file isn't a ZeroSignal chat backup.")
  }
  if (obj.version !== BACKUP_VERSION) {
    throw new HistoryBackupError(
      `Unsupported backup version ${String(obj.version)} — this app reads version ${BACKUP_VERSION}.`,
    )
  }
  if (!Array.isArray(obj.conversations) || !Array.isArray(obj.messages)) {
    throw new HistoryBackupError(
      'Backup file is malformed (missing conversation or message records).',
    )
  }
  for (const rec of obj.conversations) assertRecordId(rec, 'conversation')
  for (const rec of obj.messages) assertRecordId(rec, 'message')
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : '',
    conversations: obj.conversations as ConversationRecord[],
    messages: obj.messages as MessageRecord[],
  }
}

/**
 * Suggested download filename: `zerosignal-chat-backup-YYYY-MM-DD.json`,
 * stamped from local date.
 */
export function backupFilename(now: Date = new Date()): string {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${BACKUP_FORMAT}-${year}-${month}-${day}.json`
}

// Trigger a client-side Blob download. Mirrors the single-chat export's
// downloadMarkdown — separated from the pure serialiser so the serialiser
// stays DOM-free and unit-testable. No server round-trip.
function downloadBackup(filename: string, json: string): void {
  const blob = new Blob([json], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

export interface BackupExportSummary {
  conversations: number
  messages: number
}

/**
 * Read the active profile's raw records, serialise them into the backup
 * envelope, and trigger a download. Returns the record counts for a
 * confirmation message. NB: reads ciphertext verbatim — does not route
 * through `loadMessagesForConversation` (which decrypts).
 */
export async function exportHistoryBackup(now: Date = new Date()): Promise<BackupExportSummary> {
  const [conversations, messages] = await Promise.all([
    getAllConversationRecords(),
    getAllMessageRecords(),
  ])
  const json = serializeHistoryBackup(conversations, messages, now.toISOString())
  downloadBackup(backupFilename(now), json)
  return { conversations: conversations.length, messages: messages.length }
}

/**
 * Parse + validate a backup file's text and merge its records into the
 * active profile's DB (additive, dedupe-by-record-ID). Returns the
 * added/skipped counts. The caller re-hydrates the slice afterwards.
 * Throws `HistoryBackupError` for any validation failure.
 */
export async function importHistoryBackup(text: string): Promise<HistoryImportCounts> {
  const envelope = parseHistoryBackup(text)
  // The archive is base64 by format; the store is bytes. Converting on the way
  // in keeps a restore from re-seeding the legacy shape (a string the decoder
  // rejects is kept verbatim and fails closed at decrypt, as before).
  return importHistoryRecords(
    envelope.conversations.map(normalizeCiphertextForStorage),
    envelope.messages.map(normalizeCiphertextForStorage),
  )
}
