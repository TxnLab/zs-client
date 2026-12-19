import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  getMirrorStatus,
  resetMirrorStatus,
  setMirrorStatus,
  subscribeMirrorStatus,
} from './status'

// `useSyncExternalStore` reads change through reference equality, so this
// store's contract is exactly two things: publish a new object when something
// moved, and do not when nothing did. Getting the first wrong renders a control
// that is silently stale; getting the second wrong re-renders Settings on every
// poll tick.

afterEach(() => {
  resetMirrorStatus('idle')
})

function watch() {
  const listener = vi.fn()
  const unsubscribe = subscribeMirrorStatus(listener)
  return { listener, unsubscribe }
}

describe('mirror/status', () => {
  it('publishes a change', () => {
    const { listener, unsubscribe } = watch()
    setMirrorStatus({ phase: 'active' })
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('stays silent when nothing moved', () => {
    setMirrorStatus({ phase: 'active', connected: true })
    const { listener, unsubscribe } = watch()
    setMirrorStatus({ phase: 'active', connected: true })
    expect(listener).not.toHaveBeenCalled()
    unsubscribe()
  })

  it('publishes a field the comparison was never told about', () => {
    // The trap this store used to carry: the comparison was a hand-written
    // list of fields, so a field added to `MirrorStatus` and forgotten there
    // simply stopped notifying — the control rendered stale with no error
    // anywhere. `backend` is the field that would have hit it.
    setMirrorStatus({ connected: true, backend: 'fs-access' })
    const { listener, unsubscribe } = watch()
    setMirrorStatus({ backend: 's3' })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(getMirrorStatus().backend).toBe('s3')
    unsubscribe()
  })

  it('publishes a moved counter inside a nested field', () => {
    setMirrorStatus({ progress: { done: 1, total: 10 } })
    const { listener, unsubscribe } = watch()
    setMirrorStatus({ progress: { done: 2, total: 10 } })
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('publishes when a nested field gains a key', () => {
    // Comparing only the LEFT object's keys passes every test above, because
    // `progress` and `mirrored` are fixed-shape pairs today — so the two sides
    // always have identical key sets and the difference never shows. The next
    // counter added to either object would then stop notifying, silently.
    setMirrorStatus({ progress: { done: 1, total: 10 } })
    const { listener, unsubscribe } = watch()
    setMirrorStatus({ progress: { done: 1, total: 10, skipped: 2 } as never })
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('stays silent when a nested field is rebuilt with the same numbers', () => {
    // The seeding pass builds a fresh object every tick, so reference equality
    // alone would republish on every pass with nothing to show for it.
    setMirrorStatus({ mirrored: { conversations: 3, messages: 9 } })
    const { listener, unsubscribe } = watch()
    setMirrorStatus({ mirrored: { conversations: 3, messages: 9 } })
    expect(listener).not.toHaveBeenCalled()
    unsubscribe()
  })

  it('publishes when a field is cleared back to undefined', () => {
    // Clearing `pausedReason` is how recovery is announced; treating a present
    // key with an undefined value as "unchanged" would leave the error on
    // screen after the fault had gone.
    setMirrorStatus({ phase: 'paused', pausedReason: 'bucket-blocked' })
    const { listener, unsubscribe } = watch()
    setMirrorStatus({ pausedReason: undefined })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(getMirrorStatus().pausedReason).toBeUndefined()
    unsubscribe()
  })

  it('stops notifying an unsubscribed listener', () => {
    const { listener, unsubscribe } = watch()
    unsubscribe()
    setMirrorStatus({ phase: 'active' })
    expect(listener).not.toHaveBeenCalled()
  })
})
