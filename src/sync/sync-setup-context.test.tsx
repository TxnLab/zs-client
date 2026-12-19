/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'

// The wizard's own behaviour is covered by `-sync.test.tsx`; here it is a probe
// for what the provider handed it.
vi.mock('./sync-wizard', () => ({
  SyncWizard: ({ entry, onClose }: { entry: unknown; onClose?: () => void }) => {
    // Stands in for the real wizard swapping screens, so the assertions below
    // can tell a step change from a remount of the dialog itself.
    const [screen, setScreen] = useState('first')
    return (
      <div data-testid="wizard" data-entry={JSON.stringify(entry)} data-screen={screen}>
        <button type="button" data-testid="wizard-next" onClick={() => setScreen('second')}>
          next
        </button>
        <button type="button" data-testid="wizard-close" onClick={onClose}>
          close
        </button>
      </div>
    )
  },
}))

import { SyncSetupProvider, useSyncSetup, type SyncSetupOptions } from './sync-setup-context'

afterEach(cleanup)

function Harness({ options }: { options?: SyncSetupOptions }) {
  const { open, openSyncSetup, close } = useSyncSetup()
  return (
    <>
      <span data-testid="open-flag">{String(open)}</span>
      <button type="button" data-testid="open" onClick={() => openSyncSetup(options)} />
      <button type="button" data-testid="close" onClick={close} />
    </>
  )
}

function mount(options?: SyncSetupOptions, props: Record<string, unknown> = {}) {
  return render(
    <SyncSetupProvider {...props}>
      <Harness options={options} />
    </SyncSetupProvider>,
  )
}

function entry(): unknown {
  const node = document.querySelector('[data-testid="wizard"]')
  if (!node) throw new Error('the dialog did not open')
  return JSON.parse(node.getAttribute('data-entry') ?? 'null')
}

describe('SyncSetupProvider — what each entry point opens', () => {
  it('renders nothing until something opens it', () => {
    const { getByTestId } = mount()
    expect(getByTestId('open-flag').textContent).toBe('false')
    expect(document.querySelector('[data-testid="wizard"]')).toBeNull()
  })

  it('opens on the lane choice when no step is named', () => {
    const { getByTestId } = mount()
    act(() => fireEvent.click(getByTestId('open')))
    expect(entry()).toEqual({ lane: null, step: 'choose' })
  })

  it('opens each Fix target on its own repair lane, seeded from the connection', () => {
    // Not the middle of the six-beat setup lane. Landing there put the user in
    // a first-time flow — "Create a bucket named zs-…" for the bucket they are
    // already syncing to — with a rail promising steps they took long ago.
    const targets = [
      { step: 'keys', lane: 'repair-keys', opensOn: 'keys' },
      { step: 'console', lane: 'repair-cors', opensOn: 'cors' },
    ] as const

    for (const { step, lane, opensOn } of targets) {
      const { getByTestId } = mount({ step })
      act(() => fireEvent.click(getByTestId('open')))
      expect(entry()).toEqual({ lane, step: opensOn, seedFromStored: true })
      cleanup()
    }
  })

  it('opens the hand-off on Done with no draft at all', () => {
    // The Done screen reads the stored connection itself, behind a passkey.
    const { getByTestId } = mount({ step: 'done' })
    act(() => fireEvent.click(getByTestId('open')))
    expect(entry()).toEqual({ lane: 'bucket', step: 'done' })
  })

  it('carries an explicit seed through to the wizard', () => {
    const { getByTestId } = mount({ step: 'keys', seed: { bucket: 'zs-abcdefgh' } })
    act(() => fireEvent.click(getByTestId('open')))
    expect(entry()).toMatchObject({ seed: { bucket: 'zs-abcdefgh' } })
  })
})

describe('SyncSetupProvider — handing off to Settings', () => {
  it('tells the layout to close Settings as it opens', () => {
    const onOpen = vi.fn()
    const { getByTestId } = mount(undefined, { onOpen })
    act(() => fireEvent.click(getByTestId('open')))
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('tells the layout to put Settings back as it closes', () => {
    // Nesting the wizard inside the Settings dialog would have it inherit that
    // dialog's dismissal and focus trap, so the two hand off explicitly instead.
    const onClose = vi.fn()
    const { getByTestId } = mount(undefined, { onClose })
    act(() => fireEvent.click(getByTestId('open')))
    act(() => fireEvent.click(getByTestId('close')))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(getByTestId('open-flag').textContent).toBe('false')
  })

  it('closes from the wizard’s own Done primary', () => {
    const onClose = vi.fn()
    const { getByTestId } = mount(undefined, { onClose })
    act(() => fireEvent.click(getByTestId('open')))
    act(() => fireEvent.click(getByTestId('wizard-close')))
    expect(document.querySelector('[data-testid="wizard"]')).toBeNull()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('reopens on the step it was asked for, not where the last visit ended', () => {
    // The wizard is unmounted between visits, so `useSyncFlow` re-reads its
    // opening lane and step as initial state rather than resuming.
    const { getByTestId, rerender } = render(
      <SyncSetupProvider>
        <Harness options={{ step: 'console' }} />
      </SyncSetupProvider>,
    )
    act(() => fireEvent.click(getByTestId('open')))
    expect(entry()).toMatchObject({ lane: 'repair-cors', step: 'cors' })
    act(() => fireEvent.click(getByTestId('close')))

    rerender(
      <SyncSetupProvider>
        <Harness options={{ step: 'keys' }} />
      </SyncSetupProvider>,
    )
    act(() => fireEvent.click(getByTestId('open')))
    expect(entry()).toMatchObject({ lane: 'repair-keys', step: 'keys' })
  })
})

describe('SyncSetupProvider — used without a provider', () => {
  it('leaves the entry points inert rather than throwing', () => {
    // A surface outside `/chat`, or a test that mounts the status card on its
    // own, still renders the buttons; they simply do nothing.
    const { getByTestId } = render(<Harness />)
    expect(getByTestId('open-flag').textContent).toBe('false')
    act(() => fireEvent.click(getByTestId('open')))
    expect(document.querySelector('[data-testid="wizard"]')).toBeNull()
  })
})

describe('SyncSetupProvider — the dialog element survives the whole visit', () => {
  const BOX = [
    'max-w-[min(calc(100%-2rem),1040px)]',
    'h-[min(720px,calc(100dvh-2rem))]',
    'rounded-2xl',
    'overflow-hidden',
  ]

  function dialog(): HTMLElement {
    const node = document.querySelector<HTMLElement>('[data-testid="sync-setup-dialog"]')
    if (!node) throw new Error('the dialog did not open')
    return node
  }

  it('wears the same box dimensions as the route card', () => {
    const { getByTestId } = mount()
    act(() => fireEvent.click(getByTestId('open')))
    for (const cls of BOX) expect(dialog().className).toContain(cls)
  })

  it('is the SAME element before and after the wizard changes screens', () => {
    // The bug this pins: with `DialogContent` inside `SyncShell`, every screen
    // was a different one — the dialog visibly vanished and reopened between
    // steps, and the remounted dismissable layer left the close button, the
    // overlay and Escape dead.
    const { getByTestId } = mount()
    act(() => fireEvent.click(getByTestId('open')))
    const before = dialog()
    expect(getByTestId('wizard').getAttribute('data-screen')).toBe('first')

    act(() => fireEvent.click(getByTestId('wizard-next')))
    expect(getByTestId('wizard').getAttribute('data-screen')).toBe('second')
    expect(dialog()).toBe(before)
  })

  it('lifts the close button above the content pane', () => {
    // The pane inside carries `z-10` and the close button is a positioned
    // sibling at `z-auto`, so without this it is painted under a transparent
    // pane and every click on it lands on the pane.
    const { getByTestId } = mount()
    act(() => fireEvent.click(getByTestId('open')))
    expect(dialog().className).toContain('*:data-[slot=dialog-close]:z-20')
    expect(dialog().querySelector('[data-slot="dialog-close"]')).not.toBeNull()
  })

  it('closes from the close button, and still closes after a step change', () => {
    const onClose = vi.fn()
    const { getByTestId } = mount(undefined, { onClose })
    act(() => fireEvent.click(getByTestId('open')))
    act(() => fireEvent.click(getByTestId('wizard-next')))

    const close = dialog().querySelector<HTMLElement>('[data-slot="dialog-close"]')
    expect(close).not.toBeNull()
    act(() => fireEvent.click(close as HTMLElement))
    expect(document.querySelector('[data-testid="sync-setup-dialog"]')).toBeNull()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes on Escape, and still closes after a step change', () => {
    // Dismissal is restricted, not removed.
    const onClose = vi.fn()
    const { getByTestId } = mount(undefined, { onClose })
    act(() => fireEvent.click(getByTestId('open')))
    act(() => fireEvent.click(getByTestId('wizard-next')))

    act(() => {
      fireEvent.keyDown(document, { key: 'Escape' })
    })
    expect(document.querySelector('[data-testid="sync-setup-dialog"]')).toBeNull()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does not close when something outside it is clicked', () => {
    // The wizard opens a provider console in another tab, the native folder
    // picker, and a passkey prompt. Two of those land a click outside the
    // dialog on the way back, and Radix would read that as "dismiss" — losing a
    // half-filled form, or a credential the user was mid-scan on.
    const onClose = vi.fn()
    const { getByTestId } = mount(undefined, { onClose })
    act(() => fireEvent.click(getByTestId('open')))
    act(() => {
      fireEvent.pointerDown(document.body)
      fireEvent.mouseDown(document.body)
    })
    expect(document.querySelector('[data-testid="sync-setup-dialog"]')).not.toBeNull()
    expect(onClose).not.toHaveBeenCalled()
  })
})
