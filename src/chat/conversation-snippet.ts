// Matched-span snippet extraction for body-level conversation search.
// Given a message
// body and the search query, return a short window of the ORIGINAL text
// (casing/punctuation intact) sliced into alternating match / non-match
// segments so the search modal can wrap matches in <mark>.
//
// Why a bespoke matcher and not `tokenize`: the BM25 tokenizer
// (src/rag/bm25.ts) is lossy — it lowercases, strips non-alphanumerics, and
// drops short/stopword tokens, discarding all byte offsets. We can't recover
// where a match sits in the source string from its output. So we re-scan the
// original text word-by-word here, testing each word against the query's token
// set, and record spans in original coordinates. Whole-token semantics
// (word-boundary matches, not substring) mirror what BM25 actually scored, so
// the highlighted words are the ones that earned the hit.

import { tokenize } from '../rag/bm25.ts'

export interface Segment {
  text: string
  isMatch: boolean
}

// Default snippet window in characters. ~200 chars ≈ two lines at the modal's
// width; the caller clamps the render height.
const DEFAULT_WINDOW = 200
// Head-slice length for a title-only hit (no body match to center on).
const HEAD_SLICE = 160
const ELLIPSIS = '…'

// Strip Markdown syntax to plain text for snippet display. Message bodies are
// stored raw (so BM25 indexes their real words), but a snippet must not surface
// literal `**bold**` / `# heading` / `[text](url)` clutter. Applied at the top
// of buildSnippet so match offsets are computed against the stripped text and
// stay aligned. Not exhaustive CommonMark — just the inline/line constructs that
// show up in chat prose. Underscore emphasis is only removed at word boundaries
// so identifiers like `some_variable_name` survive intact.
export function stripMarkdown(text: string): string {
  return (
    text
      // Fenced code block delimiters (keep the inner code lines as text).
      .replace(/^ {0,3}```[^\n]*$/gm, '')
      // Images ![alt](url) → alt, then links [text](url) → text.
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      // Inline code `code` → code.
      .replace(/`([^`]+)`/g, '$1')
      // Bold / italic / strikethrough with asterisks or tildes.
      .replace(/\*\*(.+?)\*\*/g, '$1')
      .replace(/\*(.+?)\*/g, '$1')
      .replace(/~~(.+?)~~/g, '$1')
      // Underscore emphasis, boundary-guarded so intra-word underscores survive.
      .replace(/(^|[^\w])__(.+?)__(?=[^\w]|$)/g, '$1$2')
      .replace(/(^|[^\w])_(.+?)_(?=[^\w]|$)/g, '$1$2')
      // Leading line markers: headings, blockquotes, list bullets/numbers.
      .replace(/^ {0,3}#{1,6}\s+/gm, '')
      .replace(/^ {0,3}>\s?/gm, '')
      .replace(/^ {0,3}(?:[-*+]|\d+\.)\s+/gm, '')
      // Horizontal rules.
      .replace(/^ {0,3}(?:[-*_] ?){3,}$/gm, '')
      // Collapse runs of whitespace (incl. newlines) to single spaces.
      .replace(/\s+/g, ' ')
      .trim()
  )
}

interface Span {
  start: number
  end: number
}

// Find every whole-word occurrence (in original coordinates) of a query token.
// A "word" is a maximal run of [a-z0-9] (case-insensitive), matching the
// tokenizer's own alphabet so word boundaries line up with what BM25 scored.
function matchSpans(text: string, terms: Set<string>): Span[] {
  if (terms.size === 0) return []
  const spans: Span[] = []
  const re = /[a-z0-9]+/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (terms.has(m[0].toLowerCase())) {
      spans.push({ start: m.index, end: m.index + m[0].length })
    }
  }
  return spans
}

// Pick the window [start, start+window) covering the most match spans. Anchor
// candidates are the match starts (a densest window always begins at a match).
// Ties resolve to the earliest anchor. Returns the winning anchor's index into
// `spans`.
function densestAnchor(spans: Span[], window: number): number {
  let bestAnchor = 0
  let bestCount = 0
  for (let i = 0; i < spans.length; i++) {
    const limit = spans[i].start + window
    let count = 0
    for (let j = i; j < spans.length && spans[j].start < limit; j++) count++
    if (count > bestCount) {
      bestCount = count
      bestAnchor = i
    }
  }
  return bestAnchor
}

// Back up to the previous word boundary at/after `from` scanning left, so the
// window doesn't start mid-word. Returns the boundary index.
function wordStartBefore(text: string, from: number): number {
  let i = Math.max(0, from)
  while (i > 0 && /[a-z0-9]/i.test(text[i - 1])) i--
  return i
}

// Advance to the next word boundary at/before `from` scanning right.
function wordEndAfter(text: string, from: number): number {
  let i = Math.min(text.length, from)
  while (i < text.length && /[a-z0-9]/i.test(text[i])) i++
  return i
}

// Slice `text[winStart, winEnd)` into alternating match / non-match segments
// using the (original-coordinate) spans that fall inside the window. Empty
// segments are skipped.
function sliceSegments(text: string, spans: Span[], winStart: number, winEnd: number): Segment[] {
  const segments: Segment[] = []
  let cursor = winStart
  for (const span of spans) {
    if (span.end <= winStart || span.start >= winEnd) continue
    const s = Math.max(span.start, winStart)
    const e = Math.min(span.end, winEnd)
    if (s > cursor) segments.push({ text: text.slice(cursor, s), isMatch: false })
    if (e > s) segments.push({ text: text.slice(s, e), isMatch: true })
    cursor = e
  }
  if (cursor < winEnd) segments.push({ text: text.slice(cursor, winEnd), isMatch: false })
  return segments
}

// Build a snippet from `text` for `query`. When the query's tokens match words
// in the text, center a `window`-char window on the densest cluster and mark
// the matched words. When there is no body match (a title-only hit), return a
// single non-match head slice so the row still shows conversation context.
export function buildSnippet(text: string, query: string, window = DEFAULT_WINDOW): Segment[] {
  const trimmed = stripMarkdown(text)
  const terms = new Set(tokenize(query))
  const spans = matchSpans(trimmed, terms)

  if (spans.length === 0) {
    const head = trimmed.slice(0, HEAD_SLICE)
    const seg = head + (trimmed.length > HEAD_SLICE ? ELLIPSIS : '')
    return seg.length > 0 ? [{ text: seg, isMatch: false }] : []
  }

  const anchor = spans[densestAnchor(spans, window)]
  // Center-ish the window on the anchor: give a little lead-in context but keep
  // the anchor visible. Bias slightly before the match so its lead-in shows.
  const rawStart = Math.max(0, anchor.start - Math.floor(window / 4))
  const winStart = wordStartBefore(trimmed, rawStart)
  const winEnd = wordEndAfter(trimmed, winStart + window)

  const segments = sliceSegments(trimmed, spans, winStart, winEnd)
  if (winStart > 0) segments.unshift({ text: ELLIPSIS, isMatch: false })
  if (winEnd < trimmed.length) segments.push({ text: ELLIPSIS, isMatch: false })
  return segments
}

// Split a short string (a conversation title) into alternating match / non-match
// segments over its full length — no windowing or ellipses. Same whole-word
// match semantics as buildSnippet so highlighted terms match what BM25 scored.
// Returns a single non-match segment when nothing matches.
export function highlightRanges(text: string, query: string): Segment[] {
  const terms = new Set(tokenize(query))
  const spans = matchSpans(text, terms)
  if (spans.length === 0) return text.length > 0 ? [{ text, isMatch: false }] : []
  return sliceSegments(text, spans, 0, text.length)
}
