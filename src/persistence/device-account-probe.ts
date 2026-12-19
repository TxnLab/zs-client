/**
 * Probe for evidence that an account has been *used* on this device —
 * specifically whether any per-credential conversation database
 * (`hayai-client-${credentialId}`) holds at least one conversation.
 *
 * This is a heuristic proxy for "returning user" that drives the adaptive
 * sign-in card on `/`. Crucially, unlike the warm-session record — which
 * the logout flow deletes (`clear()` → `deleteSession`, see
 * ../auth/session-provider) — a conversation DB SURVIVES an explicit
 * logout; it is only dropped on full profile retirement
 * (`deleteConversationDb`). So a user who created an account, chatted,
 * then logged out still reads as returning. The sign-in card ORs this
 * with `hasWarmRecord` to also catch the created-but-never-chatted case.
 *
 * Constraints that shape the implementation:
 *  - Pre-unlock the active credentialId is unknown by design (in-memory
 *    only, no persisted pointer — see persistence/idb.ts), so we cannot
 *    open "the" DB directly. We enumerate `indexedDB.databases()` and
 *    match the per-credential name prefix.
 *  - `indexedDB.databases()` is unimplemented in Firefox (no ETA as of
 *    2026-06); there this resolves false and the caller falls back to
 *    `hasWarmRecord` alone. We feature-detect rather than UA-sniff so a
 *    future Firefox release silently upgrades.
 *  - We only open names `databases()` already reported as existing, so
 *    there is no create-empty-shell side effect — but we still guard the
 *    `onupgradeneeded` path defensively and roll back any shell.
 *  - Counting ciphertext records needs no DEK: existence, not content.
 *
 * Never throws: any failure resolves false (→ create-primary default).
 */

// Per-credential conversation DBs are named `hayai-client-${credentialId}`
// (persistence/idb.ts `dbNameFor`). The trailing dash excludes the legacy
// unprefixed `hayai-client` DB, written by builds before per-account profiles.
const DB_NAME_PREFIX = 'hayai-client-'
const CONVERSATIONS_STORE = 'conversations'

function hasDatabasesApi(): boolean {
  if (typeof indexedDB === 'undefined') return false
  return (
    typeof (indexedDB as IDBFactory & { databases?: () => Promise<IDBDatabaseInfo[]> })
      .databases === 'function'
  )
}

// Open a known-existing conversation DB and count its conversations store.
// Opens without an explicit version so an existing DB is never upgraded.
// Resolves 0 on any error or on the (defensive) fresh-create path.
function countConversations(name: string): Promise<number> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(0)
  return new Promise((resolve) => {
    let createdFresh = false
    let req: IDBOpenDBRequest
    try {
      req = indexedDB.open(name)
    } catch {
      // Some browsers throw synchronously on a disabled IDB (private mode).
      resolve(0)
      return
    }
    req.onupgradeneeded = () => {
      // We only open names databases() reported, so this should not fire —
      // but if it does, the DB was absent and open() just created an empty
      // shell. Treat as zero and clean up below.
      createdFresh = true
    }
    req.onsuccess = () => {
      const db = req.result
      if (createdFresh || !db.objectStoreNames.contains(CONVERSATIONS_STORE)) {
        db.close()
        if (createdFresh) {
          // Roll back the empty shell so the probe stays side-effect-free.
          const del = indexedDB.deleteDatabase(name)
          del.onsuccess = () => resolve(0)
          del.onerror = () => resolve(0)
          del.onblocked = () => resolve(0)
          return
        }
        resolve(0)
        return
      }
      try {
        const tx = db.transaction(CONVERSATIONS_STORE, 'readonly')
        const countReq = tx.objectStore(CONVERSATIONS_STORE).count()
        countReq.onsuccess = () => {
          resolve(countReq.result)
          db.close()
        }
        countReq.onerror = () => {
          resolve(0)
          db.close()
        }
      } catch {
        db.close()
        resolve(0)
      }
    }
    req.onerror = () => resolve(0)
    req.onblocked = () => resolve(0)
  })
}

/**
 * Returns true iff at least one per-credential conversation DB on this
 * origin holds at least one conversation. False where unknowable
 * (Firefox's missing `databases()`, IDB disabled, or any error).
 */
export async function probeDeviceConversationActivity(): Promise<boolean> {
  if (!hasDatabasesApi()) return false
  try {
    const infos = await (
      indexedDB as IDBFactory & { databases: () => Promise<IDBDatabaseInfo[]> }
    ).databases()
    const names = infos
      .map((i) => i.name)
      .filter((n): n is string => !!n && n.startsWith(DB_NAME_PREFIX))
    if (names.length === 0) return false
    const counts = await Promise.all(names.map(countConversations))
    return counts.some((c) => c > 0)
  } catch {
    // databases() rejection (rare; spec-compliant browsers should not).
    return false
  }
}
