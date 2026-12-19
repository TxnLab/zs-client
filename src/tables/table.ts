// The parsed, columnar form of an attached CSV/XLSX table (tabular route).
// Derived data: a pure function of
// the DocumentItem's persisted text, rebuilt on demand and cached in memory,
// never persisted — the encrypted text is the only at-rest copy.
//
// Typed columns keep only typed arrays; category columns are dictionary-coded;
// only text columns keep strings. Row-mode query output re-parses the handful
// of records it prints from `offsets` into the shared source text, so a large
// table doesn't hold every raw cell twice.

import { parseCsv, recordAt, type CsvRange, type Delimiter } from './csv.ts'
import {
  columnNames,
  detectHeader,
  inferColumn,
  isEmptyCell,
  parseDate,
  parseNumber,
  type DateOrder,
  type DecimalStyle,
} from './infer.ts'

/** Bump whenever parsing or inference changes what a table holds; part of the
 *  cache key so a stale parse is never reused across a code change. */
export const PARSER_VERSION = 1

/** Empty/unparsed marker in a date column's `days` (Int32 has no NaN). */
export const NO_DAY = -2147483648

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
export const CSV_MIME = 'text/csv'

/** Detection is by format only: delimited `.txt`/`.md` stays
 *  on the prose path. */
export function isTableMime(mime: string): boolean {
  return mime === CSV_MIME || mime === XLSX_MIME
}

interface ColumnBase {
  name: string
  /** Cells that were empty or a null placeholder (`N/A`, `null`, `-`…). */
  empty: number
  /** Non-empty cells that failed the column type's parser; excluded from
   *  aggregates and disclosed wherever they matter. */
  unparsed: number
}

export interface NumberColumn extends ColumnBase {
  kind: 'number'
  values: Float64Array // NaN = empty or unparsed
  style: DecimalStyle
  percent: boolean
}

export interface DateColumn extends ColumnBase {
  kind: 'date'
  days: Int32Array // NO_DAY = empty or unparsed
  minutes: Int32Array // -1 = no time part
  hasTime: boolean
  hasOffset: boolean
  order: DateOrder
  orderAssumed: boolean
}

export interface CategoryColumn extends ColumnBase {
  kind: 'category'
  codes: Int32Array // -1 = empty
  dict: string[]
}

export interface TextColumn extends ColumnBase {
  kind: 'text'
  texts: string[]
}

export type Column = NumberColumn | DateColumn | CategoryColumn | TextColumn

export interface ParsedTable {
  /** The id the model uses: the file name, `name [Sheet]` for a workbook
   *  sheet; suffixed ` (2)` when two queryable tables would share it. */
  id: string
  docId: string
  docName: string
  sheet: string | null
  /** The document text the offsets point into (shared, not copied). */
  source: string
  end: number
  delimiter: Delimiter
  header: boolean
  rowCount: number
  columns: Column[]
  /** Start offset in `source` of each data row. */
  offsets: Uint32Array
  /** Data rows whose field count differed from the column count. */
  ragged: number
}

export interface TableDocument {
  id: string
  name: string
  mime: string
  text: string
}

function buildColumn(name: string, cells: string[], delimiter: Delimiter): Column {
  const inf = inferColumn(cells, delimiter)
  let empty = 0
  let unparsed = 0
  const n = cells.length
  if (inf.kind === 'number') {
    const values = new Float64Array(n)
    for (let r = 0; r < n; r++) {
      const c = cells[r]
      if (isEmptyCell(c)) {
        values[r] = NaN
        empty++
        continue
      }
      const v = parseNumber(c, inf.style)
      if (v === null) {
        values[r] = NaN
        unparsed++
      } else {
        values[r] = v
      }
    }
    return { kind: 'number', name, values, style: inf.style, percent: inf.percent, empty, unparsed }
  }
  if (inf.kind === 'date') {
    const days = new Int32Array(n)
    const minutes = new Int32Array(n)
    let hasTime = false
    let hasOffset = false
    for (let r = 0; r < n; r++) {
      const c = cells[r]
      minutes[r] = -1
      if (isEmptyCell(c)) {
        days[r] = NO_DAY
        empty++
        continue
      }
      const d = parseDate(c, inf.order)
      if (d === null) {
        days[r] = NO_DAY
        unparsed++
        continue
      }
      days[r] = d.day
      minutes[r] = d.minute
      if (d.minute >= 0) hasTime = true
      if (d.offset) hasOffset = true
    }
    return {
      kind: 'date',
      name,
      days,
      minutes,
      hasTime,
      hasOffset,
      order: inf.order,
      orderAssumed: inf.orderAssumed,
      empty,
      unparsed,
    }
  }
  if (inf.kind === 'category') {
    const codes = new Int32Array(n)
    const dict: string[] = []
    const index = new Map<string, number>()
    for (let r = 0; r < n; r++) {
      const c = cells[r].trim()
      if (isEmptyCell(c)) {
        codes[r] = -1
        empty++
        continue
      }
      let code = index.get(c)
      if (code === undefined) {
        code = dict.length
        dict.push(c)
        index.set(c, code)
      }
      codes[r] = code
    }
    return { kind: 'category', name, codes, dict, empty, unparsed }
  }
  const texts = cells.map((c) => {
    if (isEmptyCell(c)) {
      empty++
      return ''
    }
    return c.trim()
  })
  return { kind: 'text', name, texts, empty, unparsed }
}

/** Parse one delimited range into a table (id left as the base name). */
export function parseTable(
  doc: TableDocument,
  range: CsvRange,
  sheet: string | null,
): ParsedTable | null {
  const { delimiter, records, offsets } = parseCsv(doc.text, range)
  if (records.length === 0) return null
  const header = detectHeader(records[0], records.slice(1))
  const body = header ? records.slice(1) : records
  const bodyOffsets = header ? offsets.slice(1) : offsets
  // Width: the header's, or the most common field count when there's none.
  let width = records[0].length
  if (!header) {
    const counts = new Map<number, number>()
    for (const r of body) counts.set(r.length, (counts.get(r.length) ?? 0) + 1)
    let best = 0
    for (const [w, c] of counts) if (c > best || (c === best && w > width)) [width, best] = [w, c]
  }
  const names = columnNames(header ? records[0] : null, width)
  let ragged = 0
  const cols: string[][] = names.map(() => new Array<string>(body.length))
  body.forEach((rec, r) => {
    if (rec.length !== width) ragged++
    for (let j = 0; j < width; j++) cols[j][r] = rec[j] ?? ''
  })
  return {
    id: sheet ? `${doc.name} [${sheet}]` : doc.name,
    docId: doc.id,
    docName: doc.name,
    sheet,
    source: doc.text,
    end: range.end,
    delimiter,
    header,
    rowCount: body.length,
    columns: names.map((name, j) => buildColumn(name, cols[j], delimiter)),
    offsets: Uint32Array.from(bodyOffsets),
    ragged,
  }
}

// `serializeSheetsCsv` (src/chat/extract-sheets.ts) writes each non-empty sheet
// as `# Sheet: <name>` + CSV, joined by a blank line, at the start of the text.
const SHEET_HEADING = /^# Sheet: (.*)$/gm

/** A workbook's sheets as ranges of its extracted text. A heading only counts
 *  at the very start or after a blank line, which is where the serializer
 *  puts it. */
export function sheetRanges(text: string): { sheet: string; range: CsvRange }[] {
  const heads: { sheet: string; at: number; bodyStart: number }[] = []
  SHEET_HEADING.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = SHEET_HEADING.exec(text)) !== null) {
    const at = m.index
    if (at !== 0 && !text.startsWith('\n\n', at - 2)) continue
    const lineEnd = at + m[0].length
    heads.push({ sheet: m[1].trim(), at, bodyStart: Math.min(text.length, lineEnd + 1) })
  }
  return heads.map((h, i) => ({
    sheet: h.sheet,
    range: { start: h.bodyStart, end: i + 1 < heads.length ? heads[i + 1].at : text.length },
  }))
}

/** All tables in a document: one per workbook sheet, or the whole CSV. */
export function parseDocumentTables(doc: TableDocument): ParsedTable[] {
  if (doc.mime === XLSX_MIME) {
    const sheets = sheetRanges(doc.text)
    if (sheets.length > 0) {
      return sheets
        .map(({ sheet, range }) => parseTable(doc, range, sheet))
        .filter((t): t is ParsedTable => t !== null)
    }
  }
  const t = parseTable(doc, { start: 0, end: doc.text.length }, null)
  return t ? [t] : []
}

/** Make ids unique across the queryable tables (routed, or whole at or above
 *  the row threshold), in order: a repeat of an id already taken gets ` (2)`,
 *  ` (3)`… */
export function assignTableIds(tables: readonly ParsedTable[]): ParsedTable[] {
  const taken = new Set<string>()
  return tables.map((t) => {
    let id = t.id
    for (let n = 2; taken.has(id.toLowerCase()); n++) id = `${t.id} (${n})`
    taken.add(id.toLowerCase())
    return id === t.id ? t : { ...t, id }
  })
}

/** The raw fields of data row `r`, padded to the column count. */
export function rowFields(t: ParsedTable, r: number): string[] {
  const fields = recordAt(t.source, t.offsets[r], t.end, t.delimiter)
  const out = new Array<string>(t.columns.length)
  for (let j = 0; j < t.columns.length; j++) out[j] = (fields[j] ?? '').trim()
  return out
}

// ---------------------------------------------------------------------------
// In-memory cache. Parsing is a pure function of the text, and every turn of a
// conversation re-assembles the request, so without this each turn would
// re-parse every queryable table.

const MAX_CACHED_DOCS = 8
const cache = new Map<string, ParsedTable[]>()

/** FNV-1a, as in rag/index-cache.ts: a collision only reuses a stale parse
 *  for one lookup, and the doc id is part of the key as well. */
function hashText(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}

/** Cached `parseDocumentTables`. */
export function getDocumentTables(doc: TableDocument): ParsedTable[] {
  const key = `${doc.id}:${hashText(doc.text)}:${doc.text.length}:${doc.mime}:p${PARSER_VERSION}`
  const hit = cache.get(key)
  if (hit) {
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }
  const tables = parseDocumentTables(doc)
  cache.set(key, tables)
  while (cache.size > MAX_CACHED_DOCS) cache.delete(cache.keys().next().value!)
  return tables
}

export function __clearTableCache(): void {
  cache.clear()
}
