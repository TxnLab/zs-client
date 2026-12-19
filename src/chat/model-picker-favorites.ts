/**
 * Per-device favorites short-list for the model picker.
 *
 * Deliberately the lightest possible persistence shape (single fixed
 * localStorage key, JSON-encoded `string[]` of starred model ids). No
 * encryption seam, no IDB schema, no wire change. Cross-device sync is a
 * follow-up, and the IDB port rides whichever cycle resolves the encryption-codec
 * retirement question.
 *
 * SSR-safe: every read/write guards `typeof window` so the module is safe
 * to import at module top level in TanStack Start's universal entry. Write
 * failures (Safari private mode, quota exhaustion) degrade silently —
 * favorites stay in caller state for the session but don't persist.
 *
 * MODEL-KEYED, NOT ROW-KEYED, and deliberately left that way when the picker
 * grew an attested twin per split model: starring either row stars both, and both
 * appear (adjacently) under Favorites. Re-keying to `uniqueRowKey` would mean a
 * migration of this stored array for no user benefit — nobody wants a model
 * starred on confidential hardware but not otherwise.
 */

export const FAVORITES_STORAGE_KEY = 'hayai:model-picker:favorites:v1'

function safeLocalStorage(): Storage | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function readFavorites(): string[] {
  const ls = safeLocalStorage()
  if (!ls) return []
  let raw: string | null
  try {
    raw = ls.getItem(FAVORITES_STORAGE_KEY)
  } catch {
    return []
  }
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: string[] = []
    for (const v of parsed) if (typeof v === 'string') out.push(v)
    return out
  } catch {
    return []
  }
}

export function writeFavorites(ids: readonly string[]): void {
  const ls = safeLocalStorage()
  if (!ls) return
  try {
    ls.setItem(FAVORITES_STORAGE_KEY, JSON.stringify([...ids]))
  } catch {
    // Quota / private-mode write failure — degrade silently. The caller's
    // in-memory state keeps the toggle visible for the session; the next
    // mount falls back to whatever last persisted.
  }
}

export function clearFavorites(): void {
  const ls = safeLocalStorage()
  if (!ls) return
  try {
    ls.removeItem(FAVORITES_STORAGE_KEY)
  } catch {
    // Same silent-degrade as writeFavorites — there is no remediation
    // surface for a removeItem failure short of forcing a reload.
  }
}
