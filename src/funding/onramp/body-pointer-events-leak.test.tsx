import { useState } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { SdkModalLayer } from '../../test/sdk-dismissable-layer'
import { BodyPointerEventsGuard } from './body-pointer-events-guard'

afterEach(() => {
  cleanup()
  document.body.style.pointerEvents = ''
})

/**
 * The leak itself, driven through two REAL Radix dismissable-layer module
 * instances — ours and a duplicate standing in for the one the Unifold SDK
 * inlines. Nothing here models Radix's caching rule; both sides run it.
 *
 * The steps are the handoff a funding surface performs, sequenced explicitly
 * because jsdom cannot produce the timing that sequences it in a browser: there
 * the host dialog's exit animation keeps its layer mounted for a beat after the
 * flow starts, and the SDK's modal opens inside that window.
 */
function Handoff({
  hostOpen,
  sdkOpen,
  guarded,
  sameInstance = false,
}: {
  hostOpen: boolean
  sdkOpen: boolean
  guarded: boolean
  /** Play the second modal from OUR Radix instead, to show the leak needs two. */
  sameInstance?: boolean
}) {
  return (
    <>
      <Dialog open={hostOpen}>
        <DialogContent data-testid="host-dialog">
          {guarded ? <BodyPointerEventsGuard /> : null}
          <DialogTitle>Host</DialogTitle>
          <DialogDescription>Host dialog</DialogDescription>
        </DialogContent>
      </Dialog>
      {sdkOpen ? (
        sameInstance ? (
          <Dialog open>
            <DialogContent data-testid="second-dialog">
              <DialogTitle>Second</DialogTitle>
              <DialogDescription>Second dialog</DialogDescription>
            </DialogContent>
          </Dialog>
        ) : (
          <SdkModalLayer />
        )
      ) : null}
    </>
  )
}

/** Drives the handoff and answers with what `<body>` is left holding. */
async function runHandoff(guarded: boolean, sameInstance = false) {
  let setState: (next: { hostOpen: boolean; sdkOpen: boolean }) => void = () => {}
  function Harness() {
    const [state, set] = useState({ hostOpen: true, sdkOpen: false })
    setState = set
    return <Handoff {...state} guarded={guarded} sameInstance={sameInstance} />
  }
  render(<Harness />)
  const step = async (next: { hostOpen: boolean; sdkOpen: boolean }) => {
    await act(async () => {
      setState(next)
    })
  }
  const seen: string[] = []

  // 1. Our modal owns the page: our copy of Radix caches `''` and applies
  //    `'none'`.
  seen.push(document.body.style.pointerEvents)

  // 2. The user picks the card lane. Our dialog closes, but its exit animation
  //    is still running when the SDK's modal opens, so the SDK's copy captures
  //    the page as it finds it: inert.
  await step({ hostOpen: true, sdkOpen: true })
  await step({ hostOpen: false, sdkOpen: true })
  seen.push(document.body.style.pointerEvents)

  // 3. The user dismisses the SDK and our dialog comes back. The SDK's copy
  //    hands its stale `'none'` to `<body>`, and our re-mounting layer caches
  //    that as the value to restore.
  await step({ hostOpen: true, sdkOpen: false })
  seen.push(document.body.style.pointerEvents)

  // 4. The user closes our modal, and Radix faithfully restores the `'none'` it
  //    was handed. Nothing runs after this.
  await step({ hostOpen: false, sdkOpen: false })
  seen.push(document.body.style.pointerEvents)

  return { seen, dialogMounted: document.querySelector('[data-slot="dialog-content"]') !== null }
}

describe('the `<body>` pointer-events leak between two Radix copies', () => {
  /**
   * The control. Without it the repair test below would pass just as well
   * against a handoff that never leaked — which is precisely what happens if
   * the SDK's layer stops being a SEPARATE module instance: one shared cache
   * gets the bookkeeping right, and there is nothing left to repair.
   */
  it('strands the page when nothing asserts the invariant', async () => {
    const { seen, dialogMounted } = await runHandoff(false)

    expect(dialogMounted).toBe(false)
    // Our modal owns the page; then the SDK's modal owns the screen while the
    // page reads `''` — our layer restored the `''` IT cached, and the `'none'`
    // it applied now lives only in the SDK's cache. That `''` is the signature
    // of the two caches disagreeing: with a single instance it would read
    // `'none'` throughout.
    expect(seen).toEqual(['none', '', 'none', 'none'])
  })

  /**
   * The premise the whole repair rests on: it takes TWO module instances. Run
   * the identical handoff with the second modal built from OUR Radix and the
   * bookkeeping is correct throughout — one cache, one layer set, no stale value
   * to hand back, and `<body>` inert exactly while a modal is up. Nothing to
   * repair, which is why no other dialog in the app needs the guard.
   */
  it('does not leak when both modals come from the same Radix instance', async () => {
    const { seen } = await runHandoff(false, true)

    expect(seen).toEqual(['none', 'none', 'none', ''])
  })

  it('leaves the page clickable once both modals have closed in turn', async () => {
    const { seen, dialogMounted } = await runHandoff(true)

    expect(dialogMounted).toBe(false)
    expect(seen).toEqual(['none', '', 'none', ''])
  })
})
