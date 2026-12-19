// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { captureArrivalSource, clearArrivalSource, readArrivalSource } from './arrival-source.ts'

// Its own node-environment file because the thing under test is the absence of
// `window`, which the jsdom suite can never reproduce. `getRouter()` calls
// captureArrivalSource, and tanstackStart's SPA-shell prerender runs
// `getRouter()` in Node — so dropping the guard does not fail a test, it fails
// `pnpm run build`.
describe('arrival source with no DOM (SSR / prerender)', () => {
  it('captures nothing rather than throwing on window.location', () => {
    expect(() => captureArrivalSource()).not.toThrow()
  })

  it('reads as unstashed and clears without throwing', () => {
    expect(readArrivalSource()).toBeNull()
    expect(() => clearArrivalSource()).not.toThrow()
  })
})
