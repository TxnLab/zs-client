import { describe, expect, it } from 'vitest'
import {
  buildCitationIndex,
  composeAssistantText,
  composeAssistantTextItem,
  decorateInlineCitations,
  isCitationLinkText,
  superscript,
  supersToAscii,
} from './citation-render'
import type { Annotation, ResponseItem, TextItem } from '../state/conversation/response-item'

function ann(url: string, startIndex: number, endIndex: number, title = 'T'): Annotation {
  return { url, title, startIndex, endIndex }
}

function textItem(id: string, text: string, annotations: Annotation[] = []): TextItem {
  return { type: 'text', id, text, annotations }
}

describe('superscript', () => {
  it('maps single digits', () => {
    expect(superscript(0)).toBe('⁰')
    expect(superscript(1)).toBe('¹')
    expect(superscript(9)).toBe('⁹')
  })

  it('maps multi-digit numbers', () => {
    expect(superscript(12)).toBe('¹²')
    expect(superscript(105)).toBe('¹⁰⁵')
  })
})

describe('isCitationLinkText', () => {
  it('accepts pure superscript-digit strings', () => {
    expect(isCitationLinkText('¹')).toBe(true)
    expect(isCitationLinkText('¹²')).toBe(true)
    expect(isCitationLinkText('⁰⁹⁵')).toBe(true)
  })

  it('rejects empty, ASCII, and mixed strings', () => {
    expect(isCitationLinkText('')).toBe(false)
    expect(isCitationLinkText('1')).toBe(false)
    expect(isCitationLinkText('[¹]')).toBe(false)
    expect(isCitationLinkText('¹a')).toBe(false)
  })
})

describe('supersToAscii', () => {
  it('inverts superscript() output back to ASCII digits', () => {
    expect(supersToAscii('¹')).toBe('1')
    expect(supersToAscii('¹²')).toBe('12')
    expect(supersToAscii('⁰⁹⁵')).toBe('095')
  })

  it('passes non-superscript characters through unchanged', () => {
    expect(supersToAscii('')).toBe('')
    expect(supersToAscii('a¹b')).toBe('a1b')
  })
})

describe('buildCitationIndex', () => {
  it('returns empty for items without text annotations', () => {
    const items: ResponseItem[] = [
      { type: 'reasoning', id: 'r1', text: 'thinking' },
      textItem('t1', 'hello', []),
    ]
    const { urlToN, ordered } = buildCitationIndex(items)
    expect(ordered).toEqual([])
    expect(urlToN.size).toBe(0)
  })

  it('dedupes by URL preserving first-seen order across items', () => {
    const items: ResponseItem[] = [
      textItem('t1', 'a', [ann('https://a', 0, 0, 'A')]),
      textItem('t2', 'b', [ann('https://b', 0, 0, 'B'), ann('https://a', 0, 0, 'A-dup')]),
      textItem('t3', 'c', [ann('https://c', 0, 0, 'C')]),
    ]
    const { urlToN, ordered } = buildCitationIndex(items)
    expect(ordered.map((o) => o.url)).toEqual(['https://a', 'https://b', 'https://c'])
    expect(urlToN.get('https://a')).toBe(1)
    expect(urlToN.get('https://b')).toBe(2)
    expect(urlToN.get('https://c')).toBe(3)
  })

  it('first-seen title wins when URL repeats with different titles', () => {
    const items: ResponseItem[] = [
      textItem('t1', 'x', [ann('https://a', 0, 0, 'First'), ann('https://a', 0, 0, 'Second')]),
    ]
    const { ordered } = buildCitationIndex(items)
    expect(ordered).toEqual([{ url: 'https://a', title: 'First' }])
  })

  it('byNumber records every annotation in arrival order while ordered stays deduped', () => {
    // `byNumber` is the model's own (un-deduped) numbering: duplicates and
    // cross-item order are preserved so prose [N] can resolve against the
    // count the model used. `ordered`/`urlToN` stay dedup-by-URL.
    const items: ResponseItem[] = [
      textItem('t1', 'a', [ann('https://a', 0, 0, 'A'), ann('https://b', 0, 0, 'B')]),
      textItem('t2', 'b', [ann('https://a', 0, 0, 'A-dup'), ann('https://c', 0, 0, 'C')]),
    ]
    const { ordered, urlToN, byNumber } = buildCitationIndex(items)
    expect(byNumber).toEqual(['https://a', 'https://b', 'https://a', 'https://c'])
    expect(ordered.map((o) => o.url)).toEqual(['https://a', 'https://b', 'https://c'])
    // The 3rd arrival is a dup of #1, so its dedup number is 1, not 3.
    expect(urlToN.get(byNumber[2])).toBe(1)
  })
})

describe('composeAssistantText', () => {
  it('returns empty when no items', () => {
    const index = buildCitationIndex([])
    expect(composeAssistantText([], index)).toBe('')
  })

  it('joins per-TextItem text with a blank-line separator when no markers fire', () => {
    // Suppressed annotations (start=end=0) contribute nothing, so this
    // exercises the per-TextItem join itself: two TextItems → two blocks
    // joined with `\n\n`. The blank line is the paragraph break a renderer
    // (or clipboard consumer) needs to keep adjacent segments distinct
    // — a bare `''` join would glue them word-to-word.
    const items: ResponseItem[] = [
      textItem('t1', 'hello', [ann('https://a', 0, 0)]),
      textItem('t2', 'world', [ann('https://b', 0, 0)]),
    ]
    const index = buildCitationIndex(items)
    expect(composeAssistantText(items, index)).toBe('hello\n\nworld')
  })

  it('inserts a marker at endIndex when endIndex > startIndex', () => {
    const items: ResponseItem[] = [textItem('t1', 'the sky is blue', [ann('https://a', 4, 7)])]
    const index = buildCitationIndex(items)
    expect(composeAssistantText(items, index)).toBe('the sky[¹](<https://a>) is blue')
  })

  it('orders multiple insertions on one item from right to left', () => {
    const items: ResponseItem[] = [
      textItem('t1', 'one two three', [
        ann('https://a', 0, 3),
        ann('https://b', 4, 7),
        ann('https://c', 8, 13),
      ]),
    ]
    const index = buildCitationIndex(items)
    expect(composeAssistantText(items, index)).toBe(
      'one[¹](<https://a>) two[²](<https://b>) three[³](<https://c>)',
    )
  })

  it('reuses N for repeated URLs across items', () => {
    const items: ResponseItem[] = [
      textItem('t1', 'first', [ann('https://a', 0, 5)]),
      textItem('t2', 'second', [ann('https://a', 0, 6)]),
    ]
    const index = buildCitationIndex(items)
    expect(composeAssistantText(items, index)).toBe(
      'first[¹](<https://a>)\n\nsecond[¹](<https://a>)',
    )
  })

  it('clamps endIndex within text bounds', () => {
    const items: ResponseItem[] = [textItem('t1', 'short', [ann('https://a', 0, 999)])]
    const index = buildCitationIndex(items)
    expect(composeAssistantText(items, index)).toBe('short[¹](<https://a>)')
  })

  it('mixes inline and suppressed annotations on the same item', () => {
    const items: ResponseItem[] = [
      textItem('t1', 'hello world', [ann('https://a', 0, 0), ann('https://b', 6, 11)]),
    ]
    const index = buildCitationIndex(items)
    expect(composeAssistantText(items, index)).toBe('hello world[²](<https://b>)')
  })

  it('separates pre-tool and post-tool TextItems across an in-loop tool round with a blank line', () => {
    // Models that emit text → in-loop tool (e.g. zs_image_generation)
    // → text produce two TextItems in items[]. Non-text items contribute
    // nothing to the joined string, but the per-item join must still
    // insert `\n\n` between the two TextItems so a clipboard / wire
    // consumer doesn't read `…badassLook…` as one word.
    const items: ResponseItem[] = [
      textItem('t1', 'pre-tool text ending in badass'),
      {
        type: 'zs_tool_call',
        id: 'h1',
        callId: 'c1',
        tool: 'zs_image_generation',
        status: 'completed',
      },
      {
        type: 'image',
        id: 'img1',
        mime: 'image/png',
        dataUrl: 'data:image/png;base64,AAAA',
        source: 'generated',
      },
      textItem('t2', 'Look at that little shit.'),
    ]
    const index = buildCitationIndex(items)
    expect(composeAssistantText(items, index)).toBe(
      'pre-tool text ending in badass\n\nLook at that little shit.',
    )
  })

  it('strips inline `<thought>` leaks from the composed text (Gemma double-emit hygiene)', () => {
    // Captured against belt/gemma-4-26b-a4b-uncensored: the model emits
    // its scratchpad both via the reasoning channel AND inline as a
    // `<thought>…</thought>` block in the text channel. The reasoning
    // disclosure renders correctly; this strip removes the duplicate
    // inline copy from the visible reply so the user doesn't see
    // raw-XML reasoning bleed into the response.
    const items: ResponseItem[] = [
      textItem('t1', '<thought>\nplan: call zs_image_generation\n</thought>Hold your horses.'),
    ]
    const index = buildCitationIndex(items)
    expect(composeAssistantText(items, index)).toBe('Hold your horses.')
  })

  it('hides text from an unclosed open `<thought>` (streaming partial)', () => {
    // Mid-stream the closing tag hasn't arrived yet; the strip must hide
    // the open tag's body so partial scratchpad doesn't flash on screen
    // before `</thought>` closes the block.
    const items: ResponseItem[] = [textItem('t1', 'intro <thought>scratch in progress')]
    const index = buildCitationIndex(items)
    expect(composeAssistantText(items, index)).toBe('intro ')
  })

  it('composeAssistantTextItem composes a single TextItem in isolation', () => {
    // Per-item composition is what the unified items[]-ordered render walk
    // uses to emit one ProgressiveMarkdown block per TextItem. The result
    // for an item with an inline-anchored annotation must match what
    // composeAssistantText would have emitted for that item alone.
    const item = textItem('t1', 'the sky is blue', [ann('https://a', 4, 7)])
    const index = buildCitationIndex([item])
    expect(composeAssistantTextItem(item, index)).toBe('the sky[¹](<https://a>) is blue')
  })

  it('decorates prose [N] references using the same dedup map', () => {
    const items: ResponseItem[] = [
      textItem('t1', 'See Bloomberg [1] and CNBC [2].', [
        ann('https://bloomberg.com', 0, 0, 'Bloomberg'),
        ann('https://cnbc.com', 0, 0, 'CNBC'),
      ]),
    ]
    const index = buildCitationIndex(items)
    expect(composeAssistantText(items, index)).toBe(
      'See Bloomberg [¹](<https://bloomberg.com>) and CNBC [²](<https://cnbc.com>).',
    )
  })
})

describe('decorateInlineCitations', () => {
  // Three distinct URLs, no dedup collapse → byNumber and ordered align
  // 1:1, so prose [N] resolves to the same number it displays. The
  // divergence cases (drop / mis-link) live in their own describe block.
  const index = buildCitationIndex([
    textItem('t1', 'x', [
      ann('https://a', 0, 0, 'A'),
      ann('https://b', 0, 0, 'B'),
      ann('https://c', 0, 0, 'C'),
    ]),
  ])

  it('rewrites a single [N]', () => {
    expect(decorateInlineCitations('see [1] for details', index)).toBe(
      'see [¹](<https://a>) for details',
    )
  })

  it('rewrites comma-separated [N, M]', () => {
    expect(decorateInlineCitations('also [1, 2] confirm', index)).toBe(
      'also [¹](<https://a>)[²](<https://b>) confirm',
    )
  })

  it('leaves unmatched N intact', () => {
    expect(decorateInlineCitations('see [99] here', index)).toBe('see [99] here')
  })

  it('partial-matches in a comma list keep unmatched entries as [N]', () => {
    expect(decorateInlineCitations('see [1, 99]', index)).toBe('see [¹](<https://a>)[99]')
  })

  it('skips fenced code blocks', () => {
    const text = 'before [1]\n```ts\narr[1] = 2\n```\nafter [2]'
    expect(decorateInlineCitations(text, index)).toBe(
      'before [¹](<https://a>)\n```ts\narr[1] = 2\n```\nafter [²](<https://b>)',
    )
  })

  it('skips inline code spans', () => {
    expect(decorateInlineCitations('use `arr[1]` then [1]', index)).toBe(
      'use `arr[1]` then [¹](<https://a>)',
    )
  })

  it('does not clobber existing markdown links [N](url)', () => {
    expect(decorateInlineCitations('[1](https://other.com) and [2]', index)).toBe(
      '[1](https://other.com) and [²](<https://b>)',
    )
  })

  it('does not clobber reference definitions [N]: url', () => {
    expect(decorateInlineCitations('[1]: https://x.com', index)).toBe('[1]: https://x.com')
  })

  it('returns input unchanged when the index is empty', () => {
    expect(decorateInlineCitations('see [1] [2]', buildCitationIndex([]))).toBe('see [1] [2]')
  })

  it('resolves [N] beyond the dedup count but within the arrival list (drop fix)', () => {
    // Canonical-repro shape: more annotations arrive than there are unique
    // URLs, so the model's [N] can exceed `ordered.length`. Old code did
    // `ordered[n-1]` → undefined → left `[N]` as plaintext. Now it resolves
    // through the arrival list and displays the URL's dedup number.
    const dropIndex = buildCitationIndex([
      textItem('t1', 'x', [
        ann('https://a', 0, 0, 'A'), // arrival 1, dedup 1
        ann('https://a', 0, 0, 'A'), // arrival 2, dup → dedup stays 1
        ann('https://b', 0, 0, 'B'), // arrival 3, dedup 2
      ]),
    ])
    // dedup count is 2, so [3] would be plaintext under the old logic.
    expect(decorateInlineCitations('see [3] here', dropIndex)).toBe('see [²](<https://b>) here')
  })

  describe('backtick-fenced citations (whole-span unwrap)', () => {
    // Some models (observed on glm-5.2) wrap their inline `[N]` markers in
    // single backticks, so they render as <code> instead of links. When the
    // entire span is pure citation grammar AND every number resolves, unwrap
    // and decorate; otherwise leave the code span exactly as-is.
    it('unwraps a single in-range `[N]` into a superscript link', () => {
      expect(decorateInlineCitations('see `[3]` here', index)).toBe('see [³](<https://c>) here')
    })

    it('unwraps adjacent in-range `[N][M]`, linking both', () => {
      // Three-source index only resolves up to 3; use a wider index here.
      const wide = buildCitationIndex([
        textItem('t1', 'x', [
          ann('https://a', 0, 0, 'A'),
          ann('https://b', 0, 0, 'B'),
          ann('https://c', 0, 0, 'C'),
          ann('https://d', 0, 0, 'D'),
        ]),
      ])
      expect(decorateInlineCitations('per `[3][4]`', wide)).toBe(
        'per [³](<https://c>)[⁴](<https://d>)',
      )
    })

    it('unwraps a comma-list `[N, M]`', () => {
      expect(decorateInlineCitations('also `[1, 2]`', index)).toBe(
        'also [¹](<https://a>)[²](<https://b>)',
      )
    })

    it('leaves `arr[1]` as a code span (extra content fails whole-span grammar)', () => {
      expect(decorateInlineCitations('use `arr[1]` then [1]', index)).toBe(
        'use `arr[1]` then [¹](<https://a>)',
      )
    })

    it('leaves an out-of-range `[99]` as a code span (does not resolve)', () => {
      expect(decorateInlineCitations('flag `[99]` set', index)).toBe('flag `[99]` set')
    })

    it('never touches a triple-backtick fenced block containing [1]', () => {
      const text = 'before [1]\n```ts\nconst x = arr[1]\n```\nafter `[2]`'
      expect(decorateInlineCitations(text, index)).toBe(
        'before [¹](<https://a>)\n```ts\nconst x = arr[1]\n```\nafter [²](<https://b>)',
      )
    })
  })

  it('links to the correct URL when arrival and dedup indices diverge (mis-link fix)', () => {
    // A dedup collapse before position n shifts ordered[n-1] to the wrong
    // source. Arrival list: a, a, b, c → [4] is c. Old `ordered[3]` was
    // undefined (only 3 unique); even within range, ordered[n-1] would pick
    // the wrong URL. Now [4] → arrival url c → dedup number 3.
    const divergeIndex = buildCitationIndex([
      textItem('t1', 'x', [
        ann('https://a', 0, 0, 'A'), // arrival 1, dedup 1
        ann('https://a', 0, 0, 'A'), // arrival 2, dup
        ann('https://b', 0, 0, 'B'), // arrival 3, dedup 2
        ann('https://c', 0, 0, 'C'), // arrival 4, dedup 3
      ]),
    ])
    expect(decorateInlineCitations('per [4]', divergeIndex)).toBe('per [³](<https://c>)')
    // The earlier reference still resolves and the adjacent pair too.
    expect(decorateInlineCitations('[3][4]', divergeIndex)).toBe('[²](<https://b>)[³](<https://c>)')
  })
})
