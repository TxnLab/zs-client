import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { PeekingCardChannel, type PeekingCardNotice } from './peeking-card'

/**
 * Regression coverage for the single-slot notice channel's EXIT sequencing.
 *
 * jsdom never fires `transitionend` (there is no layout or animation engine),
 * which makes it the exact harness this needs: the channel used to hand the
 * exit off to that event and nothing else, so a notice swap wedged the channel
 * permanently — `displayed` frozen on the outgoing notice, `open` false, the
 * card still mounted but translated out of view. In the browser the same wedge
 * happened whenever `open` flipped false before the entry had painted (the
 * double-rAF window), which is why a minimized onboarding flow could lose its
 * "Finish setup" card with no way back.
 *
 * Every test here therefore asserts the channel makes progress WITHOUT a
 * transition event ever arriving.
 */

const A: PeekingCardNotice = { id: 'a', title: 'Notice A', testId: 'notice-a' }
const B: PeekingCardNotice = { id: 'b', title: 'Notice B', testId: 'notice-b' }

// Short durations keep the exit fallback (transformMs + slack) well inside
// waitFor's default timeout without making the test timing-sensitive.
const ENTER_MS = 20
const SWAP_MS = 20

function renderChannel(notice: PeekingCardNotice | null) {
  return render(<PeekingCardChannel notice={notice} enterMs={ENTER_MS} swapMs={SWAP_MS} />)
}

afterEach(cleanup)

describe('PeekingCardChannel', () => {
  it('shows the notice it mounts with', async () => {
    renderChannel(A)
    await waitFor(() => expect(screen.getByTestId('notice-a').dataset.open).toBe('true'))
  })

  it('hands off to the next notice when no transitionend ever fires', async () => {
    const { rerender } = renderChannel(A)
    await waitFor(() => expect(screen.getByTestId('notice-a').dataset.open).toBe('true'))

    rerender(<PeekingCardChannel notice={B} enterMs={ENTER_MS} swapMs={SWAP_MS} />)

    await waitFor(() => expect(screen.getByTestId('notice-b').dataset.open).toBe('true'))
    expect(screen.queryByTestId('notice-a')).toBeNull()
  })

  it('displays the latest notice when an id change lands inside the enter window', async () => {
    // The entry animates in a frame later (double rAF), so `shown` is still
    // false here. Swapping now used to leave nothing to transition, and the
    // channel could never recover.
    const { rerender } = renderChannel(A)
    rerender(<PeekingCardChannel notice={B} enterMs={ENTER_MS} swapMs={SWAP_MS} />)

    await waitFor(() => expect(screen.getByTestId('notice-b').dataset.open).toBe('true'))
  })

  it('empties the slot when the notice goes null', async () => {
    const { rerender } = renderChannel(A)
    await waitFor(() => expect(screen.getByTestId('notice-a').dataset.open).toBe('true'))

    rerender(<PeekingCardChannel notice={null} enterMs={ENTER_MS} swapMs={SWAP_MS} />)

    await waitFor(() => expect(screen.queryByTestId('notice-a')).toBeNull())
  })

  it('re-shows the same notice after a transient null without content churn', async () => {
    const { rerender } = renderChannel(A)
    await waitFor(() => expect(screen.getByTestId('notice-a').dataset.open).toBe('true'))

    rerender(<PeekingCardChannel notice={null} enterMs={ENTER_MS} swapMs={SWAP_MS} />)
    rerender(<PeekingCardChannel notice={A} enterMs={ENTER_MS} swapMs={SWAP_MS} />)

    await waitFor(() => expect(screen.getByTestId('notice-a').dataset.open).toBe('true'))
  })

  it('recovers the slot after a null that completes its exit', async () => {
    const { rerender } = renderChannel(A)
    await waitFor(() => expect(screen.getByTestId('notice-a').dataset.open).toBe('true'))

    rerender(<PeekingCardChannel notice={null} enterMs={ENTER_MS} swapMs={SWAP_MS} />)
    await waitFor(() => expect(screen.queryByTestId('notice-a')).toBeNull())

    rerender(<PeekingCardChannel notice={B} enterMs={ENTER_MS} swapMs={SWAP_MS} />)
    await waitFor(() => expect(screen.getByTestId('notice-b').dataset.open).toBe('true'))
  })
})
