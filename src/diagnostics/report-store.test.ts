import { describe, expect, it, vi } from 'vitest'
import { createDiagnosticId, createMemoryStore, type DiagnosticRecord } from './report-store'

function record(overrides: Partial<DiagnosticRecord> = {}): DiagnosticRecord {
  return {
    id: overrides.id ?? createDiagnosticId(),
    capturedAt: overrides.capturedAt ?? 0,
    conversationId: overrides.conversationId ?? null,
    request: overrides.request ?? {},
    responseEvents: overrides.responseEvents ?? [],
    terminalState: overrides.terminalState ?? null,
  }
}

describe('createMemoryStore', () => {
  it('throws when capacity is not positive', () => {
    expect(() => createMemoryStore(0)).toThrow()
    expect(() => createMemoryStore(-1)).toThrow()
  })

  it('enforces capacity by evicting the oldest record', () => {
    const store = createMemoryStore(3)
    store.enqueue(record({ id: 'a' }))
    store.enqueue(record({ id: 'b' }))
    store.enqueue(record({ id: 'c' }))
    store.enqueue(record({ id: 'd' }))
    const snap = store.snapshot()
    expect(snap.map((r) => r.id)).toEqual(['b', 'c', 'd'])
  })

  it('snapshot returns a copy, not the live buffer', () => {
    const store = createMemoryStore(5)
    store.enqueue(record({ id: 'a' }))
    const first = store.snapshot()
    store.enqueue(record({ id: 'b' }))
    // First snapshot must not have grown.
    expect(first).toHaveLength(1)
    expect(first[0].id).toBe('a')
  })

  it('subscribe fires on enqueue and clear; unsubscribe stops the firing', () => {
    const store = createMemoryStore(5)
    const listener = vi.fn()
    const unsub = store.subscribe(listener)

    store.enqueue(record({ id: 'a' }))
    expect(listener).toHaveBeenCalledTimes(1)

    store.clear()
    expect(listener).toHaveBeenCalledTimes(2)

    unsub()
    store.enqueue(record({ id: 'b' }))
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('update mutates the matching record in place and notifies', () => {
    const store = createMemoryStore(5)
    const listener = vi.fn()
    store.enqueue(record({ id: 'a' }))
    store.subscribe(listener)

    store.update('a', (r) => {
      r.responseEvents.push({ type: 'response.created' })
      r.terminalState = { reason: 'completed-clean', timestamp: 42 }
    })

    const snap = store.snapshot()
    expect(snap[0].responseEvents).toEqual([{ type: 'response.created' }])
    expect(snap[0].terminalState).toEqual({
      reason: 'completed-clean',
      timestamp: 42,
    })
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('update is a no-op on an unknown id', () => {
    const store = createMemoryStore(5)
    const listener = vi.fn()
    store.subscribe(listener)
    store.update('does-not-exist', (r) => {
      r.terminalState = { reason: 'x', timestamp: 0 }
    })
    expect(listener).not.toHaveBeenCalled()
  })

  it('clear empties the buffer', () => {
    const store = createMemoryStore(5)
    store.enqueue(record({ id: 'a' }))
    store.enqueue(record({ id: 'b' }))
    store.clear()
    expect(store.snapshot()).toEqual([])
  })
})

describe('createDiagnosticId', () => {
  it('produces unique-enough ids back-to-back', () => {
    const ids = new Set<string>()
    for (let i = 0; i < 200; i++) ids.add(createDiagnosticId())
    expect(ids.size).toBe(200)
  })
})
