/**
 * Locate a SOURCE profile's per-profile conversation DB on this device by
 * its `dek.content` codec — without knowing the source credentialId.
 *
 * Why this exists: on `/recover` the 24-word phrase reconstructs account A's
 * rootKey (and therefore its address + `dek.content` codec) but NOT its
 * WebAuthn `credentialId`, and the per-profile DB name embeds the
 * credentialId (`hayai-client-${credentialId}`). So to read A's on-device
 * history we enumerate the `hayai-client-*` databases and decrypt-probe one
 * record from each under A's codec; the DB whose record opens is A's, and
 * its name yields A's credentialId (used for the history carry, settings
 * re-key, and deleting A's local data). On `/migrate` the source
 * credentialId comes straight from the assertion, so this probe is not
 * needed there.
 *
 * Enumeration requires `indexedDB.databases()` (Chrome/Safari/Edge; not
 * Firefox as of 2026-06). Where it is unavailable we cannot discover an
 * unknown credentialId, so `/recover` on-device falls back to the uploaded
 * backup file. `/migrate` is unaffected.
 */

import { conversationAAD, messageAAD, type EncryptionCodec } from './codec.ts'
import { readProfileHistoryRecords } from './idb.ts'

const PROFILE_DB_PREFIX = 'hayai-client-'

export interface ProfileLocatorResult {
  /** The matched source credentialId, or null if none decrypted. */
  credentialId: string | null
  /**
   * False when `indexedDB.databases()` is unavailable (e.g. Firefox), so the
   * caller can distinguish "enumerated, found nothing" from "could not
   * enumerate at all" and steer the user to the file source.
   */
  enumerable: boolean
}

function hasDatabasesApi(): boolean {
  if (typeof indexedDB === 'undefined') return false
  return (
    typeof (indexedDB as IDBFactory & { databases?: () => Promise<IDBDatabaseInfo[]> })
      .databases === 'function'
  )
}

/** Extract the credentialId suffix from a `hayai-client-<cid>` DB name. */
function credentialIdFromDbName(name: string): string | null {
  if (!name.startsWith(PROFILE_DB_PREFIX)) return null
  const cid = name.slice(PROFILE_DB_PREFIX.length)
  return cid.length > 0 ? cid : null
}

/**
 * Find the credentialId of the on-device profile whose records decrypt under
 * `srcCodec`. Tries the first conversation, then the first message (a profile
 * may have conversations with no separately-probeable message, or vice
 * versa). `excludeCredentialIds` skips DBs already known to belong to the
 * destination/other accounts (an optimisation — they would not decrypt under
 * the source codec anyway). Never throws: enumeration or probe failures
 * resolve to `{ credentialId: null }`.
 */
export async function locateProfileByCodec(
  srcCodec: EncryptionCodec,
  excludeCredentialIds: string[] = [],
): Promise<ProfileLocatorResult> {
  if (!hasDatabasesApi()) return { credentialId: null, enumerable: false }
  const exclude = new Set(excludeCredentialIds)

  let infos: IDBDatabaseInfo[]
  try {
    infos = await (
      indexedDB as IDBFactory & { databases: () => Promise<IDBDatabaseInfo[]> }
    ).databases()
  } catch {
    return { credentialId: null, enumerable: false }
  }

  const candidates = infos
    .map((i) => i.name)
    .filter((n): n is string => typeof n === 'string')
    .map(credentialIdFromDbName)
    .filter((cid): cid is string => cid !== null && !exclude.has(cid))

  for (const cid of candidates) {
    try {
      const { conversations, messages } = await readProfileHistoryRecords(cid)
      if (await opensUnder(srcCodec, conversations, messages)) {
        return { credentialId: cid, enumerable: true }
      }
    } catch {
      // Unreadable candidate — skip and keep probing.
    }
  }
  return { credentialId: null, enumerable: true }
}

async function opensUnder(
  codec: EncryptionCodec,
  conversations: ConversationProbe[],
  messages: MessageProbe[],
): Promise<boolean> {
  const conv = conversations[0]
  if (conv) {
    try {
      await codec.decrypt(conv.encrypted, conversationAAD(conv.id))
      return true
    } catch {
      // Wrong codec for this DB — fall through; a foreign blob here means
      // this whole DB belongs to a different account.
      return false
    }
  }
  const msg = messages[0]
  if (msg) {
    try {
      await codec.decrypt(msg.encrypted, messageAAD(msg.conversationId, msg.id))
      return true
    } catch {
      return false
    }
  }
  // Empty DB — nothing to probe and nothing to carry.
  return false
}

// Both at-rest ciphertext shapes: a probe that only accepted the legacy
// string would report "this profile will not open" for a byte-shaped DB and
// silently take multi-account detection with it.
interface ConversationProbe {
  id: string
  encrypted: string | Uint8Array
}
interface MessageProbe {
  id: string
  conversationId: string
  encrypted: string | Uint8Array
}
