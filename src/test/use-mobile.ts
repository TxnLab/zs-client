// Per-test helpers to drive the matchMedia-dependent branches under jsdom:
// the mobile branch of `useIsMobile` / `useIsBelowPickerBreakpoint` (and any
// other `(max-width: …px)` consumer) and the `(pointer: coarse)` branch of
// `isCoarsePointer()` (src/lib/is-coarse-pointer.ts). The global polyfill in
// setup-env.ts returns `matches: false` so all tests default to desktop +
// fine pointer; opt-in tests call these in `beforeEach` *before* `render()`
// to flip a branch, and reset (`setMatchMediaMobile(false)` /
// `setMatchMediaCoarsePointer(false)`) in `afterEach`.
//
// The breakpoint hooks read `window.innerWidth` directly inside their
// effect (src/hooks/use-mobile.ts), so patching only `matchMedia` is
// insufficient — both must change in lockstep. The mock parses the
// breakpoint out of each query so every max-width threshold (767px,
// 859px, 1023px…) resolves against the same innerWidth instead of
// hard-coding one query string.
//
// Both setters install the same mock reading two module-level knobs —
// viewport width and pointer coarseness are independent, so setting one
// never clobbers the other (a test may need mobile viewport AND coarse
// pointer).
let mockInnerWidth = 1024
let mockCoarsePointer = false

function installMatchMediaMock(): void {
  window.matchMedia = (query: string) => {
    const maxWidth = /\(max-width:\s*(\d+)px\)/.exec(query)
    const matches = /\(pointer:\s*coarse\)/.test(query)
      ? mockCoarsePointer
      : maxWidth !== null && mockInnerWidth <= Number(maxWidth[1])
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    } as unknown as MediaQueryList
  }
}

export function setMatchMediaMobile(isMobile: boolean): void {
  mockInnerWidth = isMobile ? 360 : 1024
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    value: mockInnerWidth,
  })
  installMatchMediaMock()
}

export function setMatchMediaCoarsePointer(coarse: boolean): void {
  mockCoarsePointer = coarse
  installMatchMediaMock()
}
