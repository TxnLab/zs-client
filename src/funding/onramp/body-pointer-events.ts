/**
 * Every modal surface in this app: the four `components/ui` primitives that
 * mount a Radix layer with outside pointer events disabled. The SDK's own modal
 * is deliberately NOT here — a leak is exactly what it leaves behind.
 */
const MODAL_CONTENT_SELECTOR =
  '[data-slot="dialog-content"], [data-slot="alert-dialog-content"], [data-slot="sheet-content"], [data-slot="drawer-content"]'

/**
 * Repair for a `pointer-events: none` that Radix leaks onto `<body>`.
 *
 * Radix's `DismissableLayer` sets `document.body.style.pointerEvents = 'none'`
 * when the first modal layer mounts, caching the prior value in a **module-level**
 * `originalBodyPointerEvents`, and writes that cached value back when the last
 * layer unmounts.
 *
 * `@unifold/connect-react` inlines its own copy of `react-dismissable-layer` into
 * its bundle, so two independent module instances — ours and the SDK's — each keep
 * their own cache and their own layer set, while both write the one real `<body>`.
 * Open our Dialog (cache `''`, body → `'none'`), then open Unifold's modal inside
 * it (cache `'none'`, body → `'none'`), and the caches disagree.
 *
 * Whichever cache holds a stale `'none'`, the damage is deferred: the write
 * that strands the page happens when the layer holding it unmounts, which can be
 * long after the mistake. Two unmounts can be the one that lands it, so there
 * are two call sites.
 *
 * **The SDK's layer goes last.** Press Escape in the Deposit modal and Radix's
 * own escape handler dismisses *our* Dialog (its keydown listener registered
 * first, and it calls `preventDefault()`, so the SDK's layer sees
 * `defaultPrevented` and stands down). Our whole subtree, the SDK's Dialog
 * included, is deleted at once. React destroys parent effects before child
 * effects, so our layer restores `''` and *then* the SDK's restores its cached
 * `'none'`. Last write wins. The lane's own teardown (`unifold-lane`) repairs
 * this, and it is the only repair for the shape where our dialog does not come
 * back at all — a flow that ends while the host modal is closed leaves nothing
 * else to run.
 *
 * **Our layer goes last, one close later.** Our Dialog closes for the duration
 * of the flow and reopens when the SDK dismisses. If the SDK's layer is still
 * mounted when ours remounts — the two are torn down and rebuilt around each
 * other, and the SDK's dismissal is asynchronous — our module caches the
 * `'none'` the SDK's layer is holding. (The SDK's own cache can go stale the
 * same way at the other end of the flow, when its modal opens over our
 * still-animating dialog; both arrive here.) Nothing looks wrong yet, because a
 * dialog IS open. The leak lands when the user closes OUR dialog and Radix
 * faithfully restores the `'none'` it was handed — after which nothing runs. The
 * lane's teardown repair cannot catch this one: our re-opened dialog
 * legitimately exists when it fires. `BodyPointerEventsGuard`, mounted inside
 * the dialog content, is what asserts the invariant that late.
 *
 * Either way: once the layer that broke the invariant is gone, assert it —
 * `<body>` may only be `pointer-events: none` while some dialog is mounted.
 *
 * Must run *after* the commit that unmounts the offending layer (a microtask,
 * not the cleanup itself — cleanups within a commit all run before it).
 */
export function repairBodyPointerEvents(): void {
  if (typeof document === 'undefined') return
  // Anything other than 'none' is either untouched or already restored.
  if (document.body.style.pointerEvents !== 'none') return
  // A modal of ours is still open and legitimately wants the page inert — the
  // repair must not reach past the layer it is cleaning up after and un-inert
  // the page under a modal that is still there. Radix restores `<body>` only
  // when its LAST such layer goes, so a dialog closing under an alert dialog
  // (or a sheet, or a drawer) leaves a `'none'` that is nobody's mistake.
  if (document.querySelector(MODAL_CONTENT_SELECTOR) !== null) return
  document.body.style.pointerEvents = ''
}
