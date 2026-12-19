// Inline citation rendering helpers: superscript
// markdown links injected into the assistant text at each annotation's
// endIndex when endIndex > startIndex. Trailing-list dedup-by-URL is
// preserved, and inline numbers track the same dedup map so [N] inline
// always resolves to entry N in the trailing list.

import {
  stripInlineReasoningTags,
  stripToolCallDelimiters,
  truncateAtImitatedToolResult,
  type Annotation,
  type ResponseItem,
  type TextItem,
} from '../state/conversation/response-item'

export interface OrderedCitation {
  url: string
  title: string
}

export interface CitationIndex {
  urlToN: Map<string, number>
  ordered: OrderedCitation[]
  // Every annotation URL in message-wide arrival order, NOT deduped:
  // `byNumber[k]` is the URL of the (k+1)-th annotation the model emitted.
  // Prose `[N]` references number against this arrival list (the model's
  // own count), so inline decoration resolves `n` through `byNumber[n-1]`
  // then remaps the URL through `urlToN` for the displayed dedup number.
  byNumber: string[]
}

// Walks items in order, collecting unique-by-URL annotations from text
// items. First-seen order; subsequent annotations to the same URL reuse
// the first-seen N. The first annotation seen for a URL also wins on the
// trailing-list `title` (matches the prior inline dedup walk in
// MessageSources, which kept the first Annotation it encountered).
// `byNumber` additionally records every annotation URL in arrival order
// (duplicates included) so prose `[N]` can resolve against the model's own
// (un-deduped) numbering — see CitationIndex.byNumber.
export function buildCitationIndex(items: ResponseItem[]): CitationIndex {
  const urlToN = new Map<string, number>()
  const ordered: OrderedCitation[] = []
  const byNumber: string[] = []
  for (const it of items) {
    if (it.type !== 'text') continue
    for (const a of it.annotations ?? []) {
      byNumber.push(a.url)
      if (urlToN.has(a.url)) continue
      urlToN.set(a.url, ordered.length + 1)
      ordered.push({ url: a.url, title: a.title })
    }
  }
  return { urlToN, ordered, byNumber }
}

const SUPERSCRIPT_DIGITS = ['⁰', '¹', '²', '³', '⁴', '⁵', '⁶', '⁷', '⁸', '⁹']

export function superscript(n: number): string {
  const s = Math.trunc(Math.abs(n)).toString()
  let out = ''
  for (const ch of s) out += SUPERSCRIPT_DIGITS[ch.charCodeAt(0) - 48] ?? ch
  return out
}

// True iff `s` is non-empty and contains only Unicode superscript digits.
// Used by ProgressiveMarkdown's <a> handler to detect citation links and
// apply superscript styling.
export function isCitationLinkText(s: string): boolean {
  if (s.length === 0) return false
  for (const ch of s) {
    if (!SUPERSCRIPT_DIGITS.includes(ch)) return false
  }
  return true
}

// Inverse of `superscript`: maps a superscript-only string back to ASCII
// digits. The renderer uses Unicode supers in the markdown source as a
// citation-link signal, then renders ASCII digits with CSS superscript
// styling (matches Venice's visual: full-size legible digit, raised by
// `vertical-align: super`).
export function supersToAscii(s: string): string {
  let out = ''
  for (const ch of s) {
    const idx = SUPERSCRIPT_DIGITS.indexOf(ch)
    out += idx >= 0 ? String(idx) : ch
  }
  return out
}

// Markdown source for a single inline marker. Angle-bracket URL form
// allows parens in URLs without breaking the parser.
function markerSource(n: number, url: string): string {
  return `[${superscript(n)}](<${url}>)`
}

// Replace prose `[N]` and `[N, M, ...]` references with superscript
// markdown links to the matching citation URLs. Skips fenced code blocks
// and inline code so we don't rewrite array literals inside snippets; the negative
// lookahead `(?![(:])` avoids clobbering markdown link text `[2](url)`
// and reference definitions `[2]: url`. Unmatched Ns are left intact.
// In a comma list, partial matches replace the matched entries and
// preserve the unmatched ones; if none match, the entire `[...]`
// group is left as-is.
//
// `n` indexes the model's own arrival-ordered annotation count
// (`index.byNumber`), NOT the dedup-by-URL list — those diverge whenever
// a URL repeats, which dropped/mis-linked `[N]` before this resolution.
// The matched URL is remapped through `index.urlToN` so the *displayed*
// superscript is the dedup number, keeping inline `[N]` aligned with
// entry N in the trailing "N Citations" list (the documented design
// intent — see module header).
const CITATION_RE = /\[(\d+(?:\s*,\s*\d+)*)\](?![(:])/g
const CODE_SPLIT_RE = /(```[\s\S]*?```|`[^`\n]*`)/g

// Whole-span citation grammar: one or more bracketed number groups, each a
// single number or comma list, and NOTHING else. Matches `[3]`, `[4][14]`,
// `[3, 4]` but not `arr[1]`, `[1] + foo`, etc. Used to detect inline-code
// spans that are *entirely* a fenced citation (some models, e.g. glm-5.2,
// wrap their inline `[N]` markers in single backticks) so they can be
// unwrapped and decorated as links instead of rendering as `<code>`.
const PURE_CITATION_RE = /^(?:\[\d+(?:\s*,\s*\d+)*\])+$/

function transformProseSegment(seg: string, index: CitationIndex): string {
  return seg.replace(CITATION_RE, (match, inner: string) => {
    const nums = inner
      .split(',')
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n))
    if (nums.length === 0) return match
    let anyMatched = false
    const out: string[] = []
    for (const n of nums) {
      const url = index.byNumber[n - 1]
      if (url === undefined) {
        out.push(`[${n}]`)
        continue
      }
      const displayN = index.urlToN.get(url)!
      anyMatched = true
      out.push(markerSource(displayN, url))
    }
    return anyMatched ? out.join('') : match
  })
}

// Handles an inline-code segment (an odd split index from CODE_SPLIT_RE).
// Repairs backtick-fenced citations: when a *single-backtick* span's entire
// inner content is pure citation grammar AND every number resolves against
// the arrival list, the backticks are stripped and the inner runs through
// the same prose transform (emitting superscript links). Anything else —
// triple-backtick fences, spans with extra content (`arr[1]`), or spans with
// any out-of-range number (a genuine `[2]` code reference) — is returned
// untouched so legit code keeps rendering as code.
function unwrapCodeCitation(seg: string, index: CitationIndex): string {
  // Never touch triple-backtick fenced blocks.
  if (seg.startsWith('```') || !seg.startsWith('`') || !seg.endsWith('`')) return seg
  const inner = seg.slice(1, -1)
  if (!PURE_CITATION_RE.test(inner)) return seg
  // Every number must resolve, else this is a real code reference, not a
  // citation — leave it as a code span.
  const nums = inner.match(/\d+/g) ?? []
  if (nums.some((s) => index.byNumber[parseInt(s, 10) - 1] === undefined)) return seg
  return transformProseSegment(inner, index)
}

export function decorateInlineCitations(text: string, index: CitationIndex): string {
  if (text.length === 0 || index.byNumber.length === 0) return text
  const segments = text.split(CODE_SPLIT_RE)
  return segments
    .map((seg, i) =>
      i % 2 === 1 ? unwrapCodeCitation(seg, index) : transformProseSegment(seg, index),
    )
    .join('')
}

// Splices a single TextItem's text with inline markers at each
// annotation's endIndex where endIndex > startIndex. Insertions are
// applied right-to-left so earlier indices stay valid. endIndex is
// clamped to [0, text.length] defensively.
function composeTextItem(
  text: string,
  annotations: Annotation[],
  urlToN: Map<string, number>,
): string {
  const insertable = annotations
    .filter((a) => a.endIndex > a.startIndex)
    .map((a) => ({
      at: Math.max(0, Math.min(text.length, a.endIndex)),
      n: urlToN.get(a.url),
      url: a.url,
    }))
    .filter((x): x is { at: number; n: number; url: string } => typeof x.n === 'number')
    .sort((x, y) => y.at - x.at)

  let out = text
  for (const ins of insertable) {
    out = out.slice(0, ins.at) + markerSource(ins.n, ins.url) + out.slice(ins.at)
  }
  return out
}

// Composes one TextItem's text with inline citation markers and prose
// `[N]` decoration. Order matters: structured-marker splice first (uses
// exact endIndex offsets into the raw text), prose decoration second
// (matches ASCII `[N]` patterns and won't match the already-spliced
// superscript markers). Exposed so the renderer can compose per-TextItem
// blocks — the unified items[]-ordered walk emits one ProgressiveMarkdown
// per TextItem so an in-loop tool round renders between its two text
// segments instead of glued into one block.
export function composeAssistantTextItem(item: TextItem, index: CitationIndex): string {
  // Splice / decorate run on raw text first so structured-marker offsets
  // line up with the bytes annotations indexed against. The inline
  // reasoning-leak strip and the tool-call-delimiter strip are applied LAST —
  // annotations pointing inside a `<thought>` block (or the tail tool-call
  // span) get removed along with the block, which is the correct outcome
  // (those markers had no visible anchor anyway).
  // An imitated tool result cuts the answer there (the renderer adds the
  // notice); citation markers after the cut go with it.
  const spliced = composeTextItem(item.text, item.annotations ?? [], index.urlToN)
  const decorated = decorateInlineCitations(spliced, index)
  return truncateAtImitatedToolResult(stripToolCallDelimiters(stripInlineReasoningTags(decorated)))
    .text
}

// Joins per-TextItem composed strings with a `\n\n` paragraph break.
// Non-text items contribute nothing — they're rendered separately by
// the assistant walk. The blank-line separator matters across an
// in-loop tool round (text → tool → text): the old bare-`''` join glued
// the last word of the pre-tool segment to the first word of the
// post-tool segment. This helper still feeds clipboard copy and the
// MessageFooter richText prop; the per-item version above feeds the
// per-block ProgressiveMarkdown render.
export function composeAssistantText(items: ResponseItem[], index: CitationIndex): string {
  const parts: string[] = []
  for (const it of items) {
    if (it.type !== 'text') continue
    parts.push(composeAssistantTextItem(it, index))
  }
  return parts.join('\n\n')
}
