import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { DetailPopup, DetailPopupContent, DetailPopupTrigger } from './detail-popup'
import { setMatchMediaCoarsePointer } from '@/test/use-mobile'

/**
 * The reason this component exists is a behaviour no snapshot can show: a
 * HoverCard binds pointer enter/leave and NOTHING else, so on a touch device
 * every evidence panel behind one is unreachable. These tests pin both branches
 * — that a tap opens the card where there is no hover, and that the hover
 * branch is still exactly a HoverCard, because the model-picker suites drive
 * those panels with `pointerEnter` and a silent switch to click-only would read
 * as "the panel no longer renders".
 */

function Subject() {
  return (
    <DetailPopup>
      <DetailPopupTrigger>
        <span data-testid="badge">attested</span>
      </DetailPopupTrigger>
      <DetailPopupContent data-testid="detail" side="bottom" align="start">
        the evidence
      </DetailPopupContent>
    </DetailPopup>
  )
}

afterEach(() => {
  cleanup()
  setMatchMediaCoarsePointer(false)
})

describe('DetailPopup on a coarse pointer', () => {
  it('opens on tap and dismisses on Escape', async () => {
    setMatchMediaCoarsePointer(true)
    render(<Subject />)

    // Radix Popover opens on pointerdown+click, the sequence a tap produces.
    const badge = screen.getByTestId('badge')
    fireEvent.pointerDown(badge, { button: 0, ctrlKey: false })
    fireEvent.click(badge)
    const detail = await screen.findByTestId('detail')
    expect(detail.textContent).toContain('the evidence')

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('detail')).toBeNull())
  })

  // A span gets no keyboard activation for free, and Radix's Slot only hands it
  // a click handler — so both keys are ours to bind.
  it.each(['Enter', ' '])('opens on %j', async (key) => {
    setMatchMediaCoarsePointer(true)
    render(<Subject />)

    const badge = screen.getByTestId('badge')
    expect(badge.tabIndex).toBe(0)
    expect(badge.getAttribute('role')).toBe('button')
    // Space scrolls unless the handler prevents it, and the card it opens is
    // what would scroll out from under the finger.
    expect(fireEvent.keyDown(badge, { key })).toBe(key !== ' ')
    expect((await screen.findByTestId('detail')).textContent).toContain('the evidence')
  })

  // The badges sit on surfaces that commit a selection on click. Opening the
  // card must not also pick the model behind it.
  it('does not let the tap reach an ancestor click handler', async () => {
    setMatchMediaCoarsePointer(true)
    let ancestorClicks = 0
    render(
      <div onClick={() => (ancestorClicks += 1)}>
        <Subject />
      </div>,
    )

    const badge = screen.getByTestId('badge')
    fireEvent.pointerDown(badge, { button: 0, ctrlKey: false })
    fireEvent.click(badge)
    await screen.findByTestId('detail')
    expect(ancestorClicks).toBe(0)
  })

  // The guard is `Enter`/`Space` and nothing else: with it widened, Tab toggles
  // the panel on the way out of the badge, as does any letter key.
  it('ignores every other key, including the one that leaves the badge', () => {
    setMatchMediaCoarsePointer(true)
    render(<Subject />)

    const badge = screen.getByTestId('badge')
    for (const key of ['Tab', 'ArrowDown', 'a']) {
      fireEvent.keyDown(badge, { key })
    }
    expect(screen.queryByTestId('detail')).toBeNull()
  })

  it('dismisses on a tap outside', async () => {
    setMatchMediaCoarsePointer(true)
    render(<Subject />)

    fireEvent.click(screen.getByTestId('badge'))
    await screen.findByTestId('detail')

    // Radix's dismissable layer listens on pointerdown, not click.
    fireEvent.pointerDown(document.body, { button: 0, ctrlKey: false })
    await waitFor(() => expect(screen.queryByTestId('detail')).toBeNull())
  })

  it('hovering does nothing — a coarse pointer emits enter on the way to a tap', () => {
    setMatchMediaCoarsePointer(true)
    render(<Subject />)

    fireEvent.pointerEnter(screen.getByTestId('badge'))
    expect(screen.queryByTestId('detail')).toBeNull()
  })
})

describe('DetailPopup on a fine pointer', () => {
  it('opens on hover', async () => {
    render(<Subject />)

    fireEvent.pointerEnter(screen.getByTestId('badge'))
    expect((await screen.findByTestId('detail')).textContent).toContain('the evidence')
  })

  // A HoverCard trigger is not a control: it must not take a tab stop or answer
  // a click, or the badge would read as interactive where hover already works.
  it('leaves the badge out of the tab order and ignores a click', () => {
    render(<Subject />)

    const badge = screen.getByTestId('badge')
    expect(badge.tabIndex).toBe(-1)
    fireEvent.click(badge)
    expect(screen.queryByTestId('detail')).toBeNull()
  })
})
