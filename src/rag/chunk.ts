// Semantic-boundary-aware chunker. Splits on markdown headings and paragraph
// breaks; sentence-splits sections too large to fit a chunk alongside the
// carried overlap;
// carries a fixed overlap between adjacent chunks. Chunk size and overlap are
// config knobs (`ChunkParams`) — chunk granularity is a retrieval variable, and
// it matters because the bundled embedder (all-MiniLM-L6-v2) truncates input to
// ~256 tokens, so oversized chunks are only partially embedded.
//
// Pure JS — no Node or DOM deps.

import type { ChunkParams } from './config.ts'

/** Bump whenever `chunkText` would cut the same text + params differently. It
 *  is part of both index cache keys, so an index built under old boundaries
 *  misses and rebuilds rather than being served from the persisted store. */
export const CHUNKER_VERSION = 2

/** One chunk of an extracted document. */
export interface Chunk {
  chunkIndex: number
  /** Nearest preceding heading, best-effort — metadata only, not scored. */
  title: string
  text: string
  charCount: number
  estTokens: number
}

const HEADING_RE = /^#{1,6}\s+\S/

function isHeading(block: string): boolean {
  return HEADING_RE.test(block)
}

function headingText(block: string): string {
  return block.replace(/^#{1,6}\s+/, '').trim()
}

/** Split into paragraph-level blocks on blank lines; trim and drop empties. */
function splitBlocks(text: string): string[] {
  return text
    .split(/\n\s*\n+/)
    .map((b) => b.trim())
    .filter((b) => b.length > 0)
}

/** Split a paragraph into sentences. Treats `.`/`!`/`?` (optionally followed by
 *  a closing quote/paren) + whitespace as a boundary. */
function splitSentences(paragraph: string): string[] {
  const parts = paragraph.split(/(?<=[.!?][)"'\]]?)\s+/)
  return parts.map((s) => s.trim()).filter((s) => s.length > 0)
}

/** Hard char-split for a single sentence longer than the piece cap (e.g. a
 *  whole CSV, which has no sentence ends). */
function hardSplit(s: string, maxChars: number): string[] {
  const out: string[] = []
  for (let i = 0; i < s.length; i += maxChars) out.push(s.slice(i, i + maxChars))
  return out
}

/** The trailing `overlapChars` of a chunk, trimmed to a word boundary so the
 *  overlap doesn't begin mid-token. */
function overlapTail(text: string, overlapChars: number): string {
  if (overlapChars <= 0) return ''
  if (text.length <= overlapChars) return text
  const tail = text.slice(text.length - overlapChars)
  const sp = tail.indexOf(' ')
  return (sp > 0 ? tail.slice(sp + 1) : tail).trim()
}

export function chunkText(text: string, params: ChunkParams): Chunk[] {
  const maxChars = Math.max(1, Math.round(params.chunkTokens * params.charsPerToken))
  // Clamped to half a chunk: an overlap at or above the chunk size would leave
  // no room for new text, and the piece cap below would shred the document into
  // single characters (reachable from the eval harness's CLI, not production).
  const overlapChars = Math.min(
    Math.max(0, Math.round(params.overlapTokens * params.charsPerToken)),
    Math.floor(maxChars / 2),
  )
  // A piece that starts a chunk lands on the previous chunk's overlap tail
  // (≤ overlapChars, joined by 2 chars), so cap pieces to leave room for it —
  // otherwise tail + a full-size piece overruns the chunk budget by the whole
  // overlap (~850 tokens instead of 750 on CSV), and fewer chunks fit the
  // injection budget.
  const pieceChars = Math.max(1, maxChars - overlapChars - 2)

  // Flatten the document into atomic "pieces": each piece is a heading, a
  // paragraph, or a sentence (when a paragraph alone exceeds the budget) — and
  // each carries the heading in effect at that point, for chunk titling.
  const pieces: { text: string; heading: string }[] = []
  let currentHeading = ''
  for (const raw of splitBlocks(text)) {
    let block = raw
    if (isHeading(raw)) {
      // Only the first line is the heading. A block is split on blank lines
      // alone, so "## Title\nbody…" — or a CSV whose first line is a "# "
      // comment — would otherwise become one unsplittable piece of any size.
      const nl = raw.indexOf('\n')
      const line = nl < 0 ? raw : raw.slice(0, nl)
      currentHeading = headingText(line)
      for (const part of line.length > pieceChars ? hardSplit(line, pieceChars) : [line]) {
        pieces.push({ text: part, heading: currentHeading })
      }
      block = nl < 0 ? '' : raw.slice(nl + 1).trim()
      if (!block) continue
    }
    if (block.length <= pieceChars) {
      pieces.push({ text: block, heading: currentHeading })
      continue
    }
    // Oversize paragraph → pack sentences, hard-splitting any single sentence
    // that still overflows.
    let buf = ''
    const flushBuf = () => {
      if (buf) pieces.push({ text: buf, heading: currentHeading })
      buf = ''
    }
    for (const sentence of splitSentences(block)) {
      const sParts = sentence.length > pieceChars ? hardSplit(sentence, pieceChars) : [sentence]
      for (const part of sParts) {
        if (buf && buf.length + 1 + part.length > pieceChars) flushBuf()
        buf = buf ? `${buf} ${part}` : part
      }
    }
    flushBuf()
  }

  // Greedily pack pieces into chunks, carrying an overlap tail across breaks.
  const chunks: Chunk[] = []
  let bufParts: string[] = []
  let bufChars = 0
  let bufHeading = ''

  const flush = () => {
    if (bufParts.length === 0) return
    const body = bufParts.join('\n\n')
    chunks.push({
      chunkIndex: chunks.length,
      title: bufHeading || `(untitled chunk ${chunks.length})`,
      text: body,
      charCount: body.length,
      estTokens: Math.round(body.length / params.charsPerToken),
    })
    const tail = overlapTail(body, overlapChars)
    bufParts = tail ? [tail] : []
    bufChars = tail.length
    // Overlap inherits the prior chunk's heading until a new one appears.
  }

  for (const piece of pieces) {
    if (isHeading(piece.text)) bufHeading = piece.heading
    if (bufChars > 0 && bufChars + 2 + piece.text.length > maxChars) {
      const carryHeading = bufHeading
      flush()
      bufHeading = carryHeading
    }
    if (bufParts.length === 0 && !isHeading(piece.text)) bufHeading = piece.heading
    bufParts.push(piece.text)
    bufChars += piece.text.length + 2
  }
  flush()

  // `flush` leaves a trailing overlap-only buffer; discard it (its content is
  // already wholly contained in the final emitted chunk).
  return chunks.map((c, i) => ({ ...c, chunkIndex: i }))
}
