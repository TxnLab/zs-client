/**
 * Delete account A's local data after a completed account-to-account move —
 * the irreversible-move semantics ("identical state on B except the new
 * passkey; nothing left behind on A"). Runs only when A's credentialId is
 * known (always on `/migrate`; on `/recover` when the on-device source was
 * located by decrypt-probe). Each step is best-effort: a partial cleanup must
 * never fail the move, which already committed on-chain.
 *
 */
import { deleteSession } from '../auth/idb'
import { clearProfileSettings } from '../auth/settings-rekey'
import { deleteConversationDb } from '../persistence/index'
import { deleteMirrorDb } from '../persistence/mirror/bookkeeping'

export async function discardSourceLocalData(sourceCredentialId: string): Promise<void> {
  // Conversation IDB (the per-profile `hayai-client-<cred>` database).
  try {
    await deleteConversationDb(sourceCredentialId)
  } catch {
    // ignore — a leftover DB is harmless; it never decrypts under B.
  }
  // A's folder-mirror bookkeeping: its directory handle, push ledger and scan
  // cache. Dropped rather than carried, because B is a different passkey and
  // therefore a different `dek.mirror` — B could not read a single file in
  // A's folder, so inheriting the connection would present a folder that
  // silently never syncs. B connects its own.
  //
  // Note this deletes only the LOCAL bookkeeping. A's files in the folder are
  // left untouched: the move is irreversible on this device, but that folder
  // may be the user's only remaining copy of that history, and deleting data
  // out of a directory they own is not ours to do.
  try {
    await deleteMirrorDb(sourceCredentialId)
  } catch {
    // ignore
  }
  // Warm session record (the PRF-wrapped rootKey ciphertext for A).
  try {
    await deleteSession(sourceCredentialId)
  } catch {
    // ignore
  }
  // A's connector state: sealed vendor tokens and the encrypted local-folder
  // index. Behind the literal flag so a build without connectors carries none
  // of it (scripts/check-connectors-dce.mjs).
  if (import.meta.env.VITE_ZS_CONNECTORS === '1') {
    try {
      await (await import('../connectors/wipe.ts')).deleteConnectorDbs(sourceCredentialId)
    } catch {
      // ignore
    }
  }
  // A's four per-profile keyed localStorage settings.
  clearProfileSettings(sourceCredentialId)
}
