import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useState } from 'react'

import { ShortcutsModal } from './shortcuts-modal'
import { shortcutLabel } from './shortcuts'

// Radix Dialog can poke matchMedia; provide a no-op shim so the portal
// mounts under jsdom.
beforeEach(() => {
  if (!window.matchMedia) {
    window.matchMedia = (query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList
  }
})

afterEach(() => {
  cleanup()
})

describe('<ShortcutsModal>', () => {
  it('renders the grouped shortcut list when open', () => {
    render(<ShortcutsModal open onOpenChange={() => {}} />)

    expect(screen.getByText('Keyboard shortcuts')).toBeTruthy()
    // Representative rows from three different groups.
    expect(screen.getByText('Search chats')).toBeTruthy()
    expect(screen.getByText('Toggle sidebar')).toBeTruthy()
    expect(screen.getByText('Send message')).toBeTruthy()
    // Group headings.
    expect(screen.getByText('General')).toBeTruthy()
    expect(screen.getByText('Composer')).toBeTruthy()
  })

  it('renders nothing when closed', () => {
    render(<ShortcutsModal open={false} onOpenChange={() => {}} />)
    expect(screen.queryByText('Keyboard shortcuts')).toBeNull()
  })

  it('hides the Developer group unless diagnostics are discoverable', () => {
    // Default test env: diagnostics is not enabled/discoverable.
    render(<ShortcutsModal open onOpenChange={() => {}} />)
    expect(screen.queryByText('Developer')).toBeNull()
    expect(screen.queryByText('Open diagnostics')).toBeNull()
  })

  it('surfaces its own reopen shortcut in the description', () => {
    render(<ShortcutsModal open onOpenChange={() => {}} />)
    // The label appears in the description keycap and again on the
    // "Show keyboard shortcuts" row, so there's at least one match.
    expect(screen.getAllByText(shortcutLabel('shortcutsHelp')).length).toBeGreaterThan(0)
  })

  it('closes on Escape via the parent onOpenChange', async () => {
    function Harness() {
      const [open, setOpen] = useState(true)
      return <ShortcutsModal open={open} onOpenChange={setOpen} />
    }
    render(<Harness />)
    expect(screen.getByText('Keyboard shortcuts')).toBeTruthy()

    act(() => {
      fireEvent.keyDown(document.body, { key: 'Escape' })
    })

    await waitFor(() => expect(screen.queryByText('Keyboard shortcuts')).toBeNull())
  })
})
