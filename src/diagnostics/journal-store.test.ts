import { describe, expect, it, vi } from 'vitest'
import { createJournalStore, type JournalEvent } from './journal-store'
import { createDiagnosticId } from './report-store'

function event(overrides: Partial<JournalEvent> = {}): JournalEvent {
  return {
    id: overrides.id ?? createDiagnosticId(),
    capturedAt: overrides.capturedAt ?? 0,
    category: overrides.category ?? 'route',
    type: overrides.type ?? 'route:change',
    conversationId: overrides.conversationId ?? null,
    payload: overrides.payload,
    stack: overrides.stack,
  }
}

describe('createJournalStore', () => {
  it('enforces capacity by evicting the oldest event', () => {
    const store = createJournalStore(3)
    store.enqueue(event({ id: 'a' }))
    store.enqueue(event({ id: 'b' }))
    store.enqueue(event({ id: 'c' }))
    store.enqueue(event({ id: 'd' }))
    expect(store.snapshot().map((e) => e.id)).toEqual(['b', 'c', 'd'])
  })

  it('returns a stable snapshot reference between mutations', () => {
    const store = createJournalStore(5)
    store.enqueue(event({ id: 'a' }))
    const first = store.snapshot()
    const second = store.snapshot()
    expect(first).toBe(second)
    store.enqueue(event({ id: 'b' }))
    const third = store.snapshot()
    expect(third).not.toBe(first)
    expect(third).toHaveLength(2)
  })

  it('subscribe fires on enqueue and clear; unsubscribe stops the firing', () => {
    const store = createJournalStore(5)
    const listener = vi.fn()
    const unsub = store.subscribe(listener)

    store.enqueue(event({ id: 'a' }))
    expect(listener).toHaveBeenCalledTimes(1)

    store.clear()
    expect(listener).toHaveBeenCalledTimes(2)

    unsub()
    store.enqueue(event({ id: 'b' }))
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('snapshot is the cached reference (no fresh array per call)', () => {
    // Guards the second of the two useSyncExternalStore foot-guns.
    const store = createJournalStore(5)
    store.enqueue(event({ id: 'a' }))
    expect(store.snapshot()).toBe(store.snapshot())
  })
})
