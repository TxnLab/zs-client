import { afterEach, describe, expect, it } from 'vitest'

import { __resetSourceIconsForTests, putSourceIcons, sourceIconKey } from './favicon-store'

// The display-label normalization, restated here rather than imported:
// message-view.tsx's linkableSourceHost is module-private, and the point of
// the assertion below is that the two forms DIFFER.
function linkableSourceHostForComparison(url: string): string {
  return new URL(url).hostname.replace(/^www\./, '')
}

afterEach(() => {
  __resetSourceIconsForTests()
})

describe('sourceIconKey', () => {
  // The key the node writes and the key we look up must be the same string
  // for the same URL. "Both sides read it off the URL" is NOT enough on its
  // own — Go's url.Hostname() does no IDNA and strips IPv6 brackets, where
  // URL.hostname does the opposite — so the contract is pinned to WHATWG
  // URL.hostname and the node does the extra work to match.
  //
  // THIS TABLE IS DUPLICATED in proto/go/tools/tool_icon_test.go
  // (TestIconHostKey_MatchesWHATWG). Edit one, edit the other — there is no
  // shared vector file, because this package consumes proto as a published
  // npm dependency and cannot read proto/testdata.
  it.each([
    ['https://Algorand.CO/path', 'algorand.co'],
    ['https://www.example.com/x', 'www.example.com'],
    ['https://example.com:8443/x', 'example.com'],
    ['https://example.com:443/x', 'example.com'],
    ['http://example.com/', 'example.com'],
    ['https://example.com./x', 'example.com.'],
    ['https://my_host.example.com/x', 'my_host.example.com'],
    ['https://münchen.de/x', 'xn--mnchen-3ya.de'],
    ['https://例え.jp/x', 'xn--r8jz45g.jp'],
    ['https://xn--mnchen-3ya.de/x', 'xn--mnchen-3ya.de'],
    ['https://[2001:db8::1]:8443/x', '[2001:db8::1]'],
    ['https://[2001:db8:0:0:0:0:0:1]/x', '[2001:db8::1]'],
    ['https://[::1]/x', '[::1]'],
  ])('keys %s as %s', (url, want) => {
    expect(sourceIconKey(url)).toBe(want)
  })

  // The one normalization that is ours and not the URL parser's: the display
  // label trims www., the key must not. This is the assertion that fails if
  // sourceIconKey ever grows a .replace(/^www\./, '').
  it('keeps www., unlike the display label', () => {
    expect(sourceIconKey('https://www.example.com/x')).toBe('www.example.com')
    expect(linkableSourceHostForComparison('https://www.example.com/x')).toBe('example.com')
  })

  it('refuses anything that is not an http(s) URL with a host', () => {
    expect(sourceIconKey('javascript:alert(1)')).toBeNull()
    expect(sourceIconKey('data:image/png;base64,AAAA')).toBeNull()
    expect(sourceIconKey('not a url')).toBeNull()
    expect(sourceIconKey('')).toBeNull()
  })

  it('agrees for two URLs on the same host', () => {
    expect(sourceIconKey('https://a.example/one?x=1')).toBe(sourceIconKey('https://a.example/two'))
  })
})

describe('putSourceIcons', () => {
  // THE mechanism this store exists for. The node fetches icons under a
  // deadline, so a cold host resolves after its chip has already rendered —
  // an icon that only appears on the next mount is the same as no icon.
  // Nothing else covers this: every render test seats icons before mounting.
  it('re-renders a subscriber when an icon lands AFTER the chip mounted', async () => {
    const { renderHook, act } = await import('@testing-library/react')
    const { useSourceIcon } = await import('./favicon-store')

    let renders = 0
    const { result } = renderHook(() => {
      renders++
      return useSourceIcon('late.example')
    })
    expect(result.current).toBeUndefined()
    const before = renders

    // No rerender() — the store must drive this itself.
    act(() => {
      putSourceIcons({ 'late.example': 'data:image/png;base64,AAAA' })
    })

    expect(result.current).toBe('data:image/png;base64,AAAA')
    expect(renders).toBeGreaterThan(before)
  })

  it('does not re-render when the batch changes nothing', async () => {
    const { renderHook, act } = await import('@testing-library/react')
    const { useSourceIcon } = await import('./favicon-store')

    putSourceIcons({ 'a.example': 'data:image/png;base64,AAAA' })
    let renders = 0
    renderHook(() => {
      renders++
      return useSourceIcon('a.example')
    })
    const before = renders

    act(() => {
      putSourceIcons({ 'a.example': 'data:image/png;base64,AAAA' })
    })
    expect(renders).toBe(before)
  })

  it('stops notifying after unmount', async () => {
    const { renderHook, act } = await import('@testing-library/react')
    const { useSourceIcon } = await import('./favicon-store')

    const { unmount } = renderHook(() => useSourceIcon('gone.example'))
    unmount()
    // A leaked listener would call setState on an unmounted component here.
    act(() => {
      putSourceIcons({ 'gone.example': 'data:image/png;base64,AAAA' })
    })
  })

  it('notifies subscribers only when something actually changed', async () => {
    const { renderHook } = await import('@testing-library/react')
    const { useSourceIcon } = await import('./favicon-store.ts')

    const { result, rerender } = renderHook(() => useSourceIcon('a.example'))
    expect(result.current).toBeUndefined()

    putSourceIcons({ 'a.example': 'data:image/png;base64,AAAA' })
    rerender()
    expect(result.current).toBe('data:image/png;base64,AAAA')
  })

  it('is bounded, evicting the oldest entries', async () => {
    const { renderHook } = await import('@testing-library/react')
    const { useSourceIcon } = await import('./favicon-store.ts')

    // MAX_CACHED_ICONS is 256; overshoot it and the first host must be gone.
    for (let i = 0; i < 300; i++) {
      putSourceIcons({ [`h${i}.example`]: `data:image/png;base64,AAA${i}` })
    }
    const first = renderHook(() => useSourceIcon('h0.example'))
    expect(first.result.current).toBeUndefined()

    const last = renderHook(() => useSourceIcon('h299.example'))
    expect(last.result.current).toBe('data:image/png;base64,AAA299')
  })
})
