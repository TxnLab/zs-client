import { afterEach, describe, expect, it } from 'vitest'

import { repairBodyPointerEvents } from './body-pointer-events'

afterEach(() => {
  document.body.style.pointerEvents = ''
  document.body.innerHTML = ''
})

describe('repairBodyPointerEvents', () => {
  it('clears a leaked `none` once no dialog is mounted', () => {
    document.body.style.pointerEvents = 'none'
    repairBodyPointerEvents()
    expect(document.body.style.pointerEvents).toBe('')
  })

  it('leaves `none` alone while a dialog is still open', () => {
    // An outer Deposit modal that closed *after* the SDK's modal: it still owns
    // the page's inertness, and clearing it would let clicks through its overlay.
    document.body.innerHTML = '<div data-slot="dialog-content"></div>'
    document.body.style.pointerEvents = 'none'
    repairBodyPointerEvents()
    expect(document.body.style.pointerEvents).toBe('none')
  })

  it('does not touch a body that was never made inert', () => {
    repairBodyPointerEvents()
    expect(document.body.style.pointerEvents).toBe('')
  })

  it('does not clobber an unrelated author-set value', () => {
    document.body.style.pointerEvents = 'auto'
    repairBodyPointerEvents()
    expect(document.body.style.pointerEvents).toBe('auto')
  })
})

describe('repairBodyPointerEvents and the app’s other modal surfaces', () => {
  // Radix restores `<body>` only as its LAST layer unmounts, so a dialog that
  // closes underneath one of these leaves an inert page that its sibling still
  // owns. Clearing it there would let clicks through that sibling's overlay.
  it.each(['alert-dialog-content', 'sheet-content', 'drawer-content'])(
    'leaves `none` alone while a %s is mounted',
    (slot) => {
      document.body.innerHTML = `<div data-slot="${slot}"></div>`
      document.body.style.pointerEvents = 'none'
      repairBodyPointerEvents()
      expect(document.body.style.pointerEvents).toBe('none')
    },
  )
})

describe('repairBodyPointerEvents and elements that only look modal', () => {
  // The selector's upper bound. Widening it is as wrong as narrowing it: a
  // `[data-slot$="-content"]` would match a card, a tab panel, an expanded
  // reasoning block — things on the page essentially always — and quietly turn
  // the repair into a permanent no-op.
  it('still repairs while non-modal `-content` slots are on the page', () => {
    document.body.innerHTML =
      '<div data-slot="card-content"></div><div data-slot="collapsible-content"></div>'
    document.body.style.pointerEvents = 'none'
    repairBodyPointerEvents()
    expect(document.body.style.pointerEvents).toBe('')
  })

  // A closing modal is still a modal: Radix keeps the element in the DOM for the
  // length of its exit animation (`data-closed:animate-out ... duration-100` in
  // components/ui/dialog), overlay and all, and only then restores `<body>`.
  // Clearing under it would let clicks through a scrim the user can still see.
  // jsdom runs no animations, so nothing else in the suite sees this state.
  it('leaves `none` alone while a dialog is still animating out', () => {
    document.body.innerHTML = '<div data-slot="dialog-content" data-state="closed"></div>'
    document.body.style.pointerEvents = 'none'
    repairBodyPointerEvents()
    expect(document.body.style.pointerEvents).toBe('none')
  })
})
