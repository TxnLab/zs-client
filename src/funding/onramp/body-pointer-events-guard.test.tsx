import { useEffect, useLayoutEffect } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BodyPointerEventsGuard } from './body-pointer-events-guard'

afterEach(() => {
  cleanup()
  document.body.style.pointerEvents = ''
})

/**
 * A layer that writes `<body>` from its OWN unmount cleanup, after the guard's.
 * React runs sibling cleanups in tree order, so this stands in for the write the
 * guard has to outlast: the SDK's duplicated Radix layer restoring its stale
 * `'none'` once ours has already restored.
 */
function LateWriter() {
  useEffect(
    () => () => {
      document.body.style.pointerEvents = 'none'
    },
    [],
  )
  return null
}

describe('BodyPointerEventsGuard', () => {
  it('asserts the invariant after every cleanup in the commit, not mid-teardown', async () => {
    const { unmount } = render(
      <>
        <BodyPointerEventsGuard />
        <LateWriter />
      </>,
    )
    // Let the mount commit drain first. Without this yield a repair queued at
    // MOUNT would still flush after the unmount below, and this test would pass
    // for a guard that never rides the teardown at all.
    await act(async () => {})

    await act(async () => {
      unmount()
    })

    expect(document.body.style.pointerEvents).toBe('')
  })

  /**
   * The guard's cleanup has to be a PASSIVE one. React runs every layout cleanup
   * in the mutation phase and every passive cleanup in a later one, so a layout
   * cleanup here would queue the repair before Radix's own passive restore had
   * written `<body>` — the repair would read a clean page, no-op, and Radix
   * would strand it a moment later. Under `act()` both phases flush inside one
   * task, which is why no other test in the suite can tell the two apart.
   */
  it('schedules from the passive phase, after the layout cleanups', async () => {
    const scheduled: string[] = []
    const queue = vi.spyOn(globalThis, 'queueMicrotask')
    function LayoutPhaseWitness() {
      useLayoutEffect(
        () => () => {
          scheduled.push(queue.mock.calls.length > 0 ? 'already-scheduled' : 'not-yet')
        },
        [],
      )
      return null
    }
    const { unmount } = render(
      <>
        <BodyPointerEventsGuard />
        <LayoutPhaseWitness />
      </>,
    )
    await act(async () => {})
    queue.mockClear()

    await act(async () => {
      unmount()
    })

    // The guard is rendered FIRST, so if its cleanup ran in the mutation phase
    // it would have run before this witness's and the repair would already be
    // queued. It is not: the guard is still waiting for the passive phase.
    expect(scheduled).toEqual(['not-yet'])
    queue.mockRestore()
  })

  it('leaves a dialog that is still mounted in charge of the page', async () => {
    document.body.insertAdjacentHTML('beforeend', '<div data-slot="dialog-content"></div>')
    const { unmount } = render(
      <>
        <BodyPointerEventsGuard />
        <LateWriter />
      </>,
    )
    await act(async () => {})

    await act(async () => {
      unmount()
    })

    expect(document.body.style.pointerEvents).toBe('none')
    document.querySelector('[data-slot="dialog-content"]')?.remove()
  })
})
