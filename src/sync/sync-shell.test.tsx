/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'

// The rail carries a router `Link` to the home page; this file is about the box
// around it, so the router stays out of it.
vi.mock('./sync-rail', () => ({ SyncRail: () => <aside data-testid="rail" /> }))

import { SyncShell } from './sync-shell'

afterEach(cleanup)

/** The dimensions the two containers are supposed to agree on. */
const BOX = [
  'max-w-[min(calc(100%-2rem),1040px)]',
  'h-[min(720px,calc(100dvh-2rem))]',
  'rounded-2xl',
  'overflow-hidden',
]

function pageBox(): HTMLElement {
  const node = document.querySelector('.\\@container')?.parentElement
  if (!node) throw new Error('no shell box')
  return node
}

describe('SyncShell — the two containers are the same box', () => {
  it('gives the route card the shared dimensions', () => {
    render(
      <SyncShell lane={null} step="choose">
        <p>content</p>
      </SyncShell>,
    )
    for (const cls of BOX) expect(pageBox().className).toContain(cls)
  })

  it('renders only the box CONTENTS in a dialog, never its own DialogContent', () => {
    // The `DialogContent` belongs to `SyncSetupProvider`, one level above the
    // step switch. Rendered here it would be unmounted and remounted on every
    // screen change: visibly the dialog vanishing and reopening, and worse —
    // Radix marks all but the topmost dismissable layer `pointer-events: none`,
    // so a remounted layer leaves the close button and the overlay dead and
    // delivers Escape to a layer that is no longer on screen.
    render(
      <SyncShell lane={null} step="choose" container="dialog">
        <p>content</p>
      </SyncShell>,
    )
    expect(document.querySelector('[data-testid="sync-setup-dialog"]')).toBeNull()
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()
    // The inner box is still there — the wizard renders inside it.
    expect(document.querySelector('.\\@container')).not.toBeNull()
  })

  it('puts the container query on the inner wrapper, not the box', () => {
    // `@container` has to sit inside the sized element: on the box itself the
    // query would resolve against the box's own parent, which is the viewport
    // on the route and the portal on the dialog.
    render(
      <SyncShell lane={null} step="choose">
        <p>content</p>
      </SyncShell>,
    )
    const query = document.querySelector('.\\@container')
    expect(query).not.toBeNull()
    expect(pageBox().contains(query)).toBe(true)
  })
})
