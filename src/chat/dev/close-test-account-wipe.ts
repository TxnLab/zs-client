/**
 * Phase C of the LOCAL-DEV-ONLY test-account close-out: delete every scrap of
 * this account's on-device state, so the browser matches the chain (where the
 * account no longer exists).
 *
 * DEV-ONLY. Reachable only from ./close-test-account-dialog, which renders
 * behind a literal `import.meta.env.DEV` gate so Rollup tree-shakes this module
 * out of production builds. Nothing else may import it (`pnpm run verify:dce`).
 *
 * Account-scoped state is keyed by the WebAuthn credentialId (hex), not the
 * address.
 *
 * Every step is best-effort and recorded in the summary rather than thrown: a
 * partial wipe must never block the sign-out that follows, and a leftover
 * credential-scoped database is inert once its session record is gone (nothing
 * ever reopens it, and it would never decrypt under a different passkey).
 */

import { deleteSession } from '../../auth/idb'
import { discardSourceLocalData } from '../../migration/discard-source'

export interface LocalWipeSummary {
  dbsDeleted: string[]
  /** Deletions that were blocked by an open connection, or outright failed. */
  dbsBlockedOrFailed: string[]
  keysRemoved: string[]
}

/**
 * Per-credential IndexedDB databases that `discardSourceLocalData` does NOT
 * cover — it only knows the conversation DB. Prefixes mirror each owner module's
 * `DB_NAME_PREFIX`:
 *   - ../../diagnostics/idb-storage  (request-history + journal)
 *   - ../../rag/index-store          (on-device RAG vector index)
 *   - ../../state/user-prompt/store  (global system prompt)
 *
 * NOT included: `prf-session-key`. That database is shared across profiles — it
 * holds one ROW per credentialId — so only the row may be deleted, never the DB.
 */
// NB `zs-mirror-<cred>` is deliberately absent: `discardSourceLocalData`
// already deletes it (an account move must drop the folder connection, since
// the destination's `dek.mirror` cannot read a single file in the source's
// folder), and listing it here too would issue the delete twice.
// `zs-journal-<cred>` is absent too: it is the only local record of the
// profile's open tickets, so no wipe deletes it (../../persistence/zs-journal).
const EXTRA_DB_PREFIXES = ['hayai-diagnostics', 'hayai-rag', 'hayai-userprompt'] as const

/**
 * Account-scoped localStorage keys that `clearProfileSettings` does not carry.
 *
 * Hardcoded rather than imported: each owner module keeps its key builder
 * private, and exporting three more constants purely for a dev tool would widen
 * the production surface. The drift risk is covered behaviorally in
 * ./close-test-account-wipe.test.ts, which seeds through the REAL setters and
 * asserts nothing keyed to the credentialId survives.
 */
const EXTRA_KEY_PREFIXES = [
  'hayai:onboarding', // ../onboarding-storage
  'hayai:displayNameEnc', // ../../auth/display-name
] as const

/** Mirrors `deleteConversationDb` in ../../persistence/idb.
 *
 * `onblocked` resolves rather than hanging, and is the LIKELY path here: the
 * diagnostics / RAG / user-prompt modules each cache an open `IDBDatabase` at
 * module scope, and those connections only close when the page navigates. The
 * delete stays pending and completes on the sign-out navigation that follows. */
function deleteIdbDatabase(name: string): Promise<'deleted' | 'blocked'> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      resolve('blocked')
      return
    }
    const req = indexedDB.deleteDatabase(name)
    req.onsuccess = () => resolve('deleted')
    req.onerror = () => reject(req.error)
    req.onblocked = () => resolve('blocked')
  })
}

function removeKey(key: string, summary: LocalWipeSummary): void {
  try {
    if (localStorage.getItem(key) === null) return
    localStorage.removeItem(key)
    summary.keysRemoved.push(key)
  } catch {
    // localStorage can be disabled — non-fatal.
  }
}

/**
 * Delete this account's local data. Run immediately before signing out — the
 * caller must capture `credentialId` while the session is still live, since it
 * goes null the moment `session.clear()` runs.
 */
export async function wipeAccountLocalData(credentialId: string): Promise<LocalWipeSummary> {
  const summary: LocalWipeSummary = {
    dbsDeleted: [],
    dbsBlockedOrFailed: [],
    keysRemoved: [],
  }

  // The shared post-move discard: conversation DB + warm session record + the
  // credentialId-keyed settings. Reused rather than reimplemented so the keyed
  // settings list stays in one place (../../auth/settings-rekey).
  try {
    await discardSourceLocalData(credentialId)
    summary.dbsDeleted.push(`hayai-client-${credentialId}`)
  } catch {
    summary.dbsBlockedOrFailed.push(`hayai-client-${credentialId}`)
  }

  // Belt-and-braces on the warm record. `session.clear()` deletes the row too,
  // but calling it here also flips the module's `sessionLive` latch to false
  // synchronously — the disarm that stops a warm-session writer resurrecting the
  // row in the window between this wipe and the sign-out.
  try {
    await deleteSession(credentialId)
  } catch {
    // ignore — the row is deleted again by session.clear().
  }

  for (const prefix of EXTRA_DB_PREFIXES) {
    const name = `${prefix}-${credentialId}`
    try {
      const outcome = await deleteIdbDatabase(name)
      if (outcome === 'deleted') summary.dbsDeleted.push(name)
      else summary.dbsBlockedOrFailed.push(name)
    } catch {
      summary.dbsBlockedOrFailed.push(name)
    }
  }

  for (const prefix of EXTRA_KEY_PREFIXES) {
    removeKey(`${prefix}:${credentialId}`, summary)
  }

  return summary
}
