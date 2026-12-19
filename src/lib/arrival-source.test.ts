import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { captureArrivalSource, clearArrivalSource, readArrivalSource } from './arrival-source.ts'

const STASH_KEY = 'hayai:arrival-src'

// setup-env clears localStorage between tests but not sessionStorage, and the
// address is process-wide in jsdom — both have to be reset by hand.
beforeEach(() => {
  sessionStorage.clear()
  window.history.replaceState(null, '', '/')
})

afterEach(() => {
  sessionStorage.clear()
  window.history.replaceState(null, '', '/')
})

function seed(url: string, state: unknown = null): void {
  window.history.replaceState(state, '', url)
}

describe('captureArrivalSource — reading the tag', () => {
  it('stashes a recognised fragment tag and leaves no fragment behind', () => {
    seed('/login#src=x')
    captureArrivalSource()
    expect(readArrivalSource()).toBe('x')
    // Not '#': parseHref reads a bare hash as '#', which is a different location.
    expect(window.location.hash).toBe('')
    expect(window.location.pathname).toBe('/login')
  })

  it('reads the query form as a fallback', () => {
    seed('/login?src=x')
    captureArrivalSource()
    expect(readArrivalSource()).toBe('x')
    expect(window.location.search).toBe('')
  })

  it('lets the fragment win when both forms are present, and strips both', () => {
    // The query form would land in the host's access logs, so it is only ever
    // the fallback — never the value that wins.
    seed('/login?src=telegram#src=x')
    captureArrivalSource()
    expect(readArrivalSource()).toBe('x')
    expect(window.location.search).toBe('')
    expect(window.location.hash).toBe('')
  })

  it('strips an unrecognised value without stashing it', () => {
    seed('/login#src=bogus')
    captureArrivalSource()
    expect(readArrivalSource()).toBeNull()
    // Stripped anyway: an unknown tag means nothing to us, and leaving it in
    // place would let it ride through every share of this URL.
    expect(window.location.hash).toBe('')
  })

  it('captures on any route, not just /login', () => {
    seed('/chat/abc#src=x')
    captureArrivalSource()
    expect(readArrivalSource()).toBe('x')
    expect(window.location.pathname).toBe('/chat/abc')
    expect(window.location.hash).toBe('')
  })
})

describe('captureArrivalSource — what the strip must not damage', () => {
  it('keeps every other query param', () => {
    seed('/?diagnostics=1&src=x')
    captureArrivalSource()
    expect(window.location.search).toBe('?diagnostics=1')
  })

  it('leaves a plain in-page anchor byte-identical', () => {
    seed('/#how-it-works')
    captureArrivalSource()
    expect(window.location.hash).toBe('#how-it-works')
  })

  it("leaves /sync's connection deep link byte-identical", () => {
    // connection-string.ts emits a RAW colon on purpose; re-serializing the
    // fragment through URLSearchParams would percent-encode it and break the
    // prefix check that comment exists to protect.
    const link = '#c=zsmirror1:abc-def_ghi'
    seed(`/sync${link}`)
    captureArrivalSource()
    expect(window.location.hash).toBe(link)
  })

  it.each([
    ['a trailing separator', '/login#src=x&'],
    ['a leading separator', '/login#&src=x'],
  ])('emits no bare # for %s', (_label, url) => {
    // A bare '#' is not the same location as none: parseHref reads it as
    // hash '#', and CopyPageLinkButton would hand the user a trailing '#'.
    seed(url)
    captureArrivalSource()
    expect(window.location.hash).toBe('')
    expect(window.location.href.endsWith('#')).toBe(false)
  })

  it('preserves query bytes a URLSearchParams round-trip would rewrite', () => {
    // The same rule the fragment gets, and for the same reason: re-serializing
    // turns %20 into +, / into %2F, and a valueless param into `name=`.
    seed('/?q=a b&redirect=/chat/1:2&diagnostics&src=x')
    captureArrivalSource()
    expect(window.location.search).toBe('?q=a%20b&redirect=/chat/1:2&diagnostics')
  })

  it('does not stash a tag whose escape is malformed, but still strips it', () => {
    seed('/login#src=%zz')
    captureArrivalSource()
    expect(readArrivalSource()).toBeNull()
    expect(window.location.hash).toBe('')
  })

  it('does not touch history at all when there is no tag', () => {
    seed('/#how-it-works')
    const replace = vi.spyOn(window.history, 'replaceState')
    try {
      captureArrivalSource()
      expect(replace).not.toHaveBeenCalled()
    } finally {
      replace.mockRestore()
    }
  })

  it('preserves the existing history state', () => {
    // A falsy state makes parseHref mint a fresh entry at index 0, resetting
    // canGoBack() and the router's pop-delta arithmetic.
    seed('/login#src=x', { __TSR_index: 3, key: 'abc' })
    captureArrivalSource()
    expect(window.history.state).toEqual({ __TSR_index: 3, key: 'abc' })
  })

  it('rewrites the entry rather than pushing a new one', () => {
    seed('/login#src=x')
    const push = vi.spyOn(window.history, 'pushState')
    try {
      captureArrivalSource()
      expect(window.location.hash).toBe('')
      expect(push).not.toHaveBeenCalled()
    } finally {
      push.mockRestore()
    }
  })
})

describe('captureArrivalSource — the address part that carries no tag', () => {
  // Every other strip case populates one part and leaves the other empty, so
  // these two pin the "leave it untouched" fallbacks rather than the rewrite.
  it('keeps the query when the tag rode the fragment', () => {
    seed('/login?redirect=/chat/1#src=x')
    captureArrivalSource()
    expect(window.location.search).toBe('?redirect=/chat/1')
    expect(window.location.hash).toBe('')
  })

  it('keeps the fragment when the tag rode the query', () => {
    // The query form is the documented t.co fallback; the anchor is not ours
    // to strip.
    seed('/?src=x#how-it-works')
    captureArrivalSource()
    expect(window.location.search).toBe('')
    expect(window.location.hash).toBe('#how-it-works')
  })
})

describe('captureArrivalSource — the allowlist', () => {
  it('decodes a percent-encoded tag', () => {
    seed('/login#src=%78')
    captureArrivalSource()
    expect(readArrivalSource()).toBe('x')
  })

  it('does not accept a token that merely starts with a known one', () => {
    // Membership, not prefix matching: 'xtra' has no SOURCE_LABEL, so an
    // accepted near-miss would render the notice with an empty brand name.
    seed('/login#src=xtra')
    captureArrivalSource()
    expect(readArrivalSource()).toBeNull()
  })

  it('rejects a near-miss token already sitting in storage', () => {
    sessionStorage.setItem(STASH_KEY, 'xtra')
    expect(readArrivalSource()).toBeNull()
  })

  it('does not let an unrecognised tag overwrite a good stash', () => {
    // Strictly additive: a later arrival carrying junk must not silently kill
    // the notice the real arrival earned.
    sessionStorage.setItem(STASH_KEY, 'x')
    seed('/login#src=bogus')
    captureArrivalSource()
    expect(readArrivalSource()).toBe('x')
  })
})

describe('captureArrivalSource — tag shapes that must still be stripped', () => {
  it('is case-sensitive about the allowlist', () => {
    // Every link we post is lowercase. Folding case would stash the RAW value,
    // which has no SOURCE_LABEL — the empty-brand notice again.
    seed('/login#src=X')
    captureArrivalSource()
    expect(readArrivalSource()).toBeNull()
    expect(window.location.hash).toBe('')
  })

  it('splits a segment on its FIRST =, so a value containing = is still ours', () => {
    // On the last '=' the key parses as 'src=a', which is not TAG_KEY — so the
    // tag would be neither recognised nor stripped, and would ride through
    // Copy link forever. The right-hand side is 'x' on purpose: with 'b' the
    // case passes under lastIndexOf too, and pins only half of the split.
    seed('/login#src=a=x')
    captureArrivalSource()
    expect(readArrivalSource()).toBeNull()
    expect(window.location.hash).toBe('')
  })

  it('takes the first of duplicate tags', () => {
    seed('/login#src=x&src=bogus')
    captureArrivalSource()
    expect(readArrivalSource()).toBe('x')
    expect(window.location.hash).toBe('')
  })

  it('keeps a surviving query and a surviving fragment on their own sides', () => {
    // The only case where both parts outlive the strip, which is what pins the
    // order they are reassembled in.
    seed('/login?redirect=/chat/1#how-it-works&src=x')
    captureArrivalSource()
    expect(window.location.search).toBe('?redirect=/chat/1')
    expect(window.location.hash).toBe('#how-it-works')
  })
})

describe('captureArrivalSource — the query path, pinned like the fragment', () => {
  it('leaves no bare ? behind', () => {
    // location.search reads '' either way, so only href can see this — and
    // href is what CopyPageLinkButton hands the user.
    seed('/login?src=x')
    captureArrivalSource()
    expect(window.location.search).toBe('')
    expect(window.location.href.endsWith('?')).toBe(false)
  })

  it('takes the first of duplicate tags in the query too', () => {
    seed('/login?src=x&src=bogus')
    captureArrivalSource()
    expect(readArrivalSource()).toBe('x')
    expect(window.location.search).toBe('')
  })

  it('lets a valueless fragment tag win over a usable query tag', () => {
    // "Fragment wins" is about presence, not usability: a `#src` with no value
    // is present, so it answers for the address and the query is not consulted.
    seed('/login?src=x#src')
    captureArrivalSource()
    expect(readArrivalSource()).toBeNull()
  })

  it('is case-sensitive about the tag KEY, and so leaves a foreign one alone', () => {
    // `SRC` is not our parameter — we control every link we post and they are
    // lowercase — so it is neither read nor stripped, exactly as any other
    // fragment we do not own.
    seed('/login#SRC=x')
    captureArrivalSource()
    expect(readArrivalSource()).toBeNull()
    expect(window.location.hash).toBe('#SRC=x')
  })
})

describe('captureArrivalSource — idempotency', () => {
  it('no-ops on a second call and leaves the stash intact', () => {
    // HydrationGate remounts the outlet, and getRouter could in principle be
    // called twice; neither may lose the stash.
    seed('/login#src=x')
    captureArrivalSource()
    captureArrivalSource()
    expect(readArrivalSource()).toBe('x')
    expect(window.location.hash).toBe('')
  })

  it('does not clear an existing stash when the address carries no tag', () => {
    // Strictly additive — this is what keeps a soft navigation to /login from
    // wiping the tag captured on /.
    sessionStorage.setItem(STASH_KEY, 'x')
    seed('/login')
    captureArrivalSource()
    expect(readArrivalSource()).toBe('x')
  })

  it('does not resurrect a dismissed stash', () => {
    seed('/login#src=x')
    captureArrivalSource()
    clearArrivalSource()
    captureArrivalSource()
    expect(readArrivalSource()).toBeNull()
  })
})

describe('captureArrivalSource — storage that throws', () => {
  it('neither throws nor skips the strip', () => {
    seed('/login#src=x')
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError')
    })
    try {
      expect(() => captureArrivalSource()).not.toThrow()
      // The notice is lost, but the tag must still not ride through
      // "Open in browser" or Copy link.
      expect(window.location.hash).toBe('')
    } finally {
      setItem.mockRestore()
    }
  })

  it('reads as unstashed when getItem throws', () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError')
    })
    try {
      expect(readArrivalSource()).toBeNull()
    } finally {
      getItem.mockRestore()
    }
  })
})

describe('readArrivalSource / clearArrivalSource', () => {
  it('swallows a removeItem that throws', () => {
    // This is the path the notice's Dismiss button runs, in exactly the
    // WebView whose storage is most likely to be locked down — a throw here
    // escapes a React event handler.
    const removeItem = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError')
    })
    try {
      expect(() => clearArrivalSource()).not.toThrow()
    } finally {
      removeItem.mockRestore()
    }
  })

  it('rejects a stashed value that is not on the allowlist', () => {
    sessionStorage.setItem(STASH_KEY, 'bogus')
    expect(readArrivalSource()).toBeNull()
  })

  it('clears the stash', () => {
    sessionStorage.setItem(STASH_KEY, 'x')
    clearArrivalSource()
    expect(readArrivalSource()).toBeNull()
    expect(sessionStorage.getItem(STASH_KEY)).toBeNull()
  })
})
