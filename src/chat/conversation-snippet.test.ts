import { describe, expect, it } from 'vitest'
import {
  buildSnippet,
  highlightRanges,
  stripMarkdown,
  type Segment,
} from './conversation-snippet.ts'

// Reassemble a segment list into its plain string (drops the isMatch metadata)
// so we can assert on rendered text.
function joined(segs: Segment[]): string {
  return segs.map((s) => s.text).join('')
}

// The substrings the modal would wrap in <mark>.
function matches(segs: Segment[]): string[] {
  return segs.filter((s) => s.isMatch).map((s) => s.text)
}

describe('buildSnippet', () => {
  it('marks whole-word matches in original casing', () => {
    const segs = buildSnippet('The Quaternion rotation avoids gimbal lock.', 'quaternion')
    // Match preserves the source casing (offset fidelity), not the lowercased
    // query token.
    expect(matches(segs)).toEqual(['Quaternion'])
    expect(joined(segs)).toContain('Quaternion rotation')
  })

  it('does not mark substrings inside a larger word', () => {
    // "cat" must not highlight inside "category" — whole-token semantics.
    const segs = buildSnippet('The category of adjoint functors.', 'cat')
    expect(matches(segs)).toEqual([])
  })

  it('preserves punctuation and spacing of the source window', () => {
    const segs = buildSnippet('Send $5.00 to alice@example.com now, please.', 'alice')
    expect(matches(segs)).toEqual(['alice'])
    // The surrounding punctuation survives untouched in the non-match segments.
    expect(joined(segs)).toContain('alice@example.com')
    expect(joined(segs)).toContain('$5.00')
  })

  it('centers on the densest cluster of matches in a long text', () => {
    const filler = 'lorem ipsum dolor sit amet '.repeat(40) // ~1000 chars, no match
    const cluster = 'the widget config and widget schema and widget cache'
    const text = `widget appears once here. ${filler}${cluster}. ${filler}`
    const segs = buildSnippet(text, 'widget', 120)
    // The window should land on the 3-match cluster, not the lone early mention.
    expect(matches(segs).length).toBeGreaterThanOrEqual(3)
    expect(joined(segs)).toContain('config')
  })

  it('adds leading/trailing ellipses when the window is interior', () => {
    const filler = 'padding word here '.repeat(30)
    const text = `${filler} needle in a haystack ${filler}`
    const segs = buildSnippet(text, 'needle', 80)
    expect(segs[0].text).toBe('…')
    expect(segs[segs.length - 1].text).toBe('…')
    expect(matches(segs)).toEqual(['needle'])
  })

  it('returns a non-match head slice when nothing matches (title-only hit)', () => {
    const text = 'A conversation about medieval cartography and old maps.'
    const segs = buildSnippet(text, 'quantumchromodynamics')
    expect(matches(segs)).toEqual([])
    expect(segs).toHaveLength(1)
    expect(segs[0].isMatch).toBe(false)
    expect(segs[0].text.startsWith('A conversation about')).toBe(true)
  })

  it('appends an ellipsis to a truncated head slice', () => {
    const long = 'word '.repeat(100).trim()
    const segs = buildSnippet(long, 'zzznomatch')
    expect(segs[0].text.endsWith('…')).toBe(true)
  })

  it('returns nothing for empty text', () => {
    expect(buildSnippet('', 'anything')).toEqual([])
  })

  it('strips markdown from the snippet but still highlights the match', () => {
    const segs = buildSnippet('The **quaternion** rotation avoids `gimbal` lock.', 'quaternion')
    expect(joined(segs)).not.toContain('*')
    expect(joined(segs)).not.toContain('`')
    expect(matches(segs)).toEqual(['quaternion'])
  })
})

describe('stripMarkdown', () => {
  it('removes emphasis, code, headings, links and list markers', () => {
    expect(stripMarkdown('**bold** and *italic* and `code`')).toBe('bold and italic and code')
    expect(stripMarkdown('# Heading\n\nbody text')).toBe('Heading body text')
    expect(stripMarkdown('See [the docs](https://example.com) now')).toBe('See the docs now')
    expect(stripMarkdown('- one\n- two')).toBe('one two')
  })

  it('preserves intra-word underscores (identifiers)', () => {
    expect(stripMarkdown('call some_variable_name here')).toBe('call some_variable_name here')
  })
})

describe('highlightRanges', () => {
  it('marks whole-word matches across the full title', () => {
    const segs = highlightRanges('First U.S. Capital Debate', 'capital')
    expect(matches(segs)).toEqual(['Capital'])
    expect(joined(segs)).toBe('First U.S. Capital Debate')
  })

  it('returns a single non-match segment when nothing matches', () => {
    const segs = highlightRanges('Weather chat', 'quaternion')
    expect(segs).toEqual([{ text: 'Weather chat', isMatch: false }])
  })
})
