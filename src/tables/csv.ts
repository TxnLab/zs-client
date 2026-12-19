// RFC-4180-style delimited-text parser for the tabular route.
// Hand-written rather than a
// dependency: the input is already-extracted text (CSV passthrough, or the
// `sheet_to_csv` output XLSX extraction stores), and the parser must hand back
// record START OFFSETS so row-mode query output can re-parse the few rows it
// prints instead of the table keeping every raw cell in memory.

export type Delimiter = ',' | ';' | '\t' | '|'

// Tie order when two candidates split the sample equally well. `;` beats `,`
// because a `;`-delimited European file whose numbers carry one decimal comma
// per row splits consistently on `,` too; the reverse (a `,` file with exactly
// one `;` per row in the same column) is far rarer.
const CANDIDATES: readonly Delimiter[] = ['\t', ';', ',', '|']

/** Records the sniffer inspects. Enough to see past a short preamble without
 *  scanning a multi-MB file twice. */
const SNIFF_RECORDS = 50

export interface CsvRange {
  start: number
  end: number
}

interface RecordRead {
  fields: string[]
  next: number
}

function isNewline(c: string): boolean {
  return c === '\n' || c === '\r'
}

function skipNewline(text: string, i: number, end: number): number {
  if (text[i] === '\r' && i + 1 < end && text[i + 1] === '\n') return i + 2
  return i + 1
}

/**
 * Read one record starting at `i`. Quoted fields may contain the delimiter,
 * newlines and `""` escapes. Lenient on malformed input the way spreadsheet
 * apps are: text after a closing quote is appended to the field, and an
 * unterminated quote runs to `end`.
 */
function readRecord(text: string, i: number, end: number, delim: string): RecordRead {
  const fields: string[] = []
  for (;;) {
    let field: string
    // `a, "Smith, J"`: spaces before an opening quote still open a quoted field
    // (spreadsheet exports write them); otherwise the comma inside splits it.
    let q0 = i
    while (q0 < end && text[q0] === ' ') q0++
    if (q0 < end && text[q0] === '"') i = q0
    if (i < end && text[i] === '"') {
      const parts: string[] = []
      i += 1
      let segStart = i
      for (;;) {
        const q = text.indexOf('"', i)
        if (q === -1 || q >= end) {
          parts.push(text.slice(segStart, end))
          i = end
          break
        }
        if (q + 1 < end && text[q + 1] === '"') {
          parts.push(text.slice(segStart, q + 1))
          i = q + 2
          segStart = i
          continue
        }
        parts.push(text.slice(segStart, q))
        i = q + 1
        break
      }
      // Stray characters between the closing quote and the next delimiter.
      let tail = i
      while (tail < end && text[tail] !== delim && !isNewline(text[tail])) tail++
      if (tail > i) parts.push(text.slice(i, tail))
      i = tail
      field = parts.join('')
    } else {
      let j = i
      while (j < end && text[j] !== delim && !isNewline(text[j])) j++
      field = text.slice(i, j)
      i = j
    }
    fields.push(field)
    if (i >= end) return { fields, next: end }
    if (text[i] === delim) {
      i += 1
      // A trailing delimiter at end of input still closes an (empty) field.
      if (i >= end) {
        fields.push('')
        return { fields, next: end }
      }
      continue
    }
    return { fields, next: skipNewline(text, i, end) }
  }
}

function isBlankRecord(fields: string[]): boolean {
  return fields.length === 1 && fields[0].trim() === ''
}

/** Where the data starts: after a BOM, an Excel `sep=X` directive and any
 *  blank lines. Returns the directive's delimiter if present. Leading `#`
 *  comment lines are decided later, once the delimiter is known (parseCsv). */
export function dataStart(
  text: string,
  range: CsvRange = { start: 0, end: text.length },
): { start: number; sep: Delimiter | null } {
  let i = range.start
  if (text.charCodeAt(i) === 0xfeff) i += 1
  let sep: Delimiter | null = null
  const lineEnd = (from: number) => {
    let j = from
    while (j < range.end && !isNewline(text[j])) j++
    return j
  }
  const first = lineEnd(i)
  const m = /^sep=(.)$/i.exec(text.slice(i, first).trim())
  if (m && (CANDIDATES as readonly string[]).includes(m[1])) {
    sep = m[1] as Delimiter
    i = first < range.end ? skipNewline(text, first, range.end) : range.end
  }
  for (;;) {
    let j = i
    while (j < range.end && (text[j] === ' ' || text[j] === '\t')) j++
    if (j < range.end && isNewline(text[j])) {
      i = skipNewline(text, j, range.end)
      continue
    }
    break
  }
  return { start: i, sep }
}

/** Start offsets of the consecutive `#`-led lines at `start` (blank lines
 *  between them skipped), and where the text after them begins. */
function leadingHashLines(text: string, range: CsvRange): { lines: number[]; after: number } {
  const lines: number[] = []
  let i = range.start
  for (;;) {
    let j = i
    while (j < range.end && (text[j] === ' ' || text[j] === '\t')) j++
    if (j < range.end && isNewline(text[j])) {
      i = skipNewline(text, j, range.end)
      continue
    }
    if (j >= range.end || text[j] !== '#') break
    lines.push(i)
    let e = j
    while (e < range.end && !isNewline(text[e])) e++
    i = e < range.end ? skipNewline(text, e, range.end) : range.end
  }
  return { lines, after: i }
}

/**
 * Pick the delimiter that splits the first records into the most consistent
 * field count greater than one. Score = share of sampled records with the modal
 * count; ties go to the larger modal count, then to CANDIDATES order. A text
 * with no delimiter at all comes back as `,` (a single-column table).
 */
export function sniffDelimiter(
  text: string,
  range: CsvRange = { start: 0, end: text.length },
): Delimiter {
  let best: { delim: Delimiter; score: number; width: number } | null = null
  for (const delim of CANDIDATES) {
    const counts = new Map<number, number>()
    let i = range.start
    let n = 0
    while (i < range.end && n < SNIFF_RECORDS) {
      const { fields, next } = readRecord(text, i, range.end, delim)
      i = next
      if (isBlankRecord(fields)) continue
      counts.set(fields.length, (counts.get(fields.length) ?? 0) + 1)
      n++
    }
    if (n === 0) continue
    let width = 0
    let modal = 0
    for (const [w, c] of counts) {
      if (c > modal || (c === modal && w > width)) {
        width = w
        modal = c
      }
    }
    if (width < 2) continue
    const score = modal / n
    if (!best || score > best.score || (score === best.score && width > best.width)) {
      best = { delim, score, width }
    }
  }
  return best?.delim ?? ','
}

export interface CsvParse {
  delimiter: Delimiter
  records: string[][]
  /** Start offset of each record in the source text, parallel to `records`. */
  offsets: number[]
}

/** Parse the delimited text in `range` into records, skipping blank lines. */
export function parseCsv(
  text: string,
  range: CsvRange = { start: 0, end: text.length },
  delimiter?: Delimiter,
): CsvParse {
  const head = dataStart(text, range)
  // A `#`-led first line is a comment only if it doesn't have the shape of the
  // records below it: `# exported 2026-09-01` is a comment, but `#,Name,Qty`
  // or `# of units,Region` is the header row, and skipping it would demote
  // the header to data.
  const hashes = leadingHashLines(text, { start: head.start, end: range.end })
  const delim =
    delimiter ?? head.sep ?? sniffDelimiter(text, { start: hashes.after, end: range.end })
  let start = head.start
  if (hashes.lines.length > 0) {
    const width = modalWidth(text, { start: hashes.after, end: range.end }, delim)
    start = hashes.after
    for (const at of hashes.lines) {
      if (readRecord(text, at, range.end, delim).fields.length === width) {
        start = at
        break
      }
    }
  }
  const records: string[][] = []
  const offsets: number[] = []
  let i = start
  while (i < range.end) {
    const at = i
    const { fields, next } = readRecord(text, i, range.end, delim)
    i = next
    if (isBlankRecord(fields)) continue
    records.push(fields)
    offsets.push(at)
  }
  return { delimiter: delim, records, offsets }
}

/** The most common field count of the first records in `range`. */
function modalWidth(text: string, range: CsvRange, delim: Delimiter): number {
  const counts = new Map<number, number>()
  let i = range.start
  for (let n = 0; i < range.end && n < SNIFF_RECORDS; ) {
    const { fields, next } = readRecord(text, i, range.end, delim)
    i = next
    if (isBlankRecord(fields)) continue
    counts.set(fields.length, (counts.get(fields.length) ?? 0) + 1)
    n++
  }
  let width = 0
  let best = 0
  for (const [w, c] of counts) if (c > best || (c === best && w > width)) [width, best] = [w, c]
  return width
}

/** Re-parse the single record starting at `offset` (row-mode output). */
export function recordAt(text: string, offset: number, end: number, delim: Delimiter): string[] {
  return readRecord(text, offset, end, delim).fields
}

/** Serialize fields as one comma-delimited CSV line, quoting where needed. */
export function toCsvLine(fields: readonly string[]): string {
  return fields.map((f) => (/[",\r\n]/.test(f) ? `"${f.replace(/"/g, '""')}"` : f)).join(',')
}
