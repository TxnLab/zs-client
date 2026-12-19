// A minimal size-bounded Map insertion — the browser mirror of the
// proxy's evictOversize. Keeps a module-level cache from growing without limit
// as the fleet churns (departed nodes accumulating) while never evicting an
// entry that a recent bulk re-set touched.
//
// On set, the key is re-inserted as the newest (delete-then-set), so a bulk
// re-set of the current set (every live entry rewritten at once) moves
// all live entries to the newest positions; eviction then removes the truly
// oldest — a departed node no re-set touched — rather than one just refreshed.
// Reads stay pure (no recency mutation): the bulk re-set is what maintains
// freshness, so read-side LRU bookkeeping would only add hot-path cost.
export function boundedMapSet<K, V>(m: Map<K, V>, key: K, value: V, max: number): void {
  if (m.has(key)) m.delete(key)
  m.set(key, value)
  if (max > 0) {
    while (m.size > max) {
      const oldest = m.keys().next().value
      if (oldest === undefined) break
      m.delete(oldest)
    }
  }
}
