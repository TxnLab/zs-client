import { useEffect } from 'react'

import { repairBodyPointerEvents } from './body-pointer-events'

/**
 * Asserts the `<body>` pointer-events invariant once the dialog it sits in has
 * unmounted. See `./body-pointer-events` for the leak this catches — the one
 * where our own Radix layer inherits the SDK's stale `'none'` on the reopen and
 * writes it back a close later.
 *
 * Renders nothing. Two things about where and how it runs are load-bearing:
 *
 * - It must be a CHILD of `DialogContent`, not a sibling of the `<Dialog>`. Both
 *   funding surfaces keep `<DialogContent>` rendered and let `open` drive it, so
 *   the wrapper component never unmounts on close — only the portalled subtree
 *   Radix mounts beneath it does, and that subtree is what this has to ride.
 * - The repair is deferred by a microtask, which is what puts it after EVERY
 *   write in the teardown commit. Radix's own restore is not the one to worry
 *   about — `DismissableLayer` is this component's ancestor, and React destroys
 *   parent effects first, so that write has already landed. The one to worry
 *   about is a foreign layer torn down in the same commit, whose cleanup runs
 *   after this one. A macrotask would clear the page too, but only after a
 *   paint the user would see as a frozen frame.
 *
 * Mount it in any surface that hands the screen to a third party carrying its
 * own copy of Radix. Nothing else needs it: without a second dismissable-layer
 * module writing `<body>`, our cache cannot go stale.
 */
export function BodyPointerEventsGuard() {
  useEffect(
    () => () => {
      queueMicrotask(repairBodyPointerEvents)
    },
    [],
  )
  return null
}
