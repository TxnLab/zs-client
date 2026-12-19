import { fireEvent } from '@testing-library/react'

/**
 * Whether clicking `el` would leave the document. A router `<Link>` and a plain
 * `<a>` render the same `href`, so only the click tells them apart: the router
 * prevents the default to navigate in-document. Observed from a window
 * listener, after React's own handlers have run, which then cancels the
 * navigation so jsdom doesn't attempt (and log) a real one.
 */
export function clickLeavesDocument(el: HTMLElement): boolean {
  let leaves = false
  const observe = (e: Event) => {
    leaves = !e.defaultPrevented
    e.preventDefault()
  }
  window.addEventListener('click', observe)
  try {
    fireEvent.click(el)
  } finally {
    window.removeEventListener('click', observe)
  }
  return leaves
}
