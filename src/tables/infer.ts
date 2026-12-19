// Cell parsers and per-column type inference for the tabular route.
//
// Dates are CIVIL values, never instants: a date parses to (y, m, d) and is
// stored as a day number from `Date.UTC`, which is pure arithmetic. Nothing
// here constructs a Date from a string or reads a local-time getter, so the
// user's timezone can't move a reading across a day or month boundary. A
// written UTC offset is recorded (the card says it wasn't converted) and
// otherwise ignored — the date as written is the date, so an Aug 31 23:45
// reading at -07:00 stays in August.

import type { Delimiter } from './csv.ts'

/** Share of a column's non-empty cells that must parse for a type to win. */
export const TYPE_MIN_SHARE = 0.95
/** A column with at most this many distinct values is a category... */
export const CATEGORY_MAX_DISTINCT = 20
/** ...as is one whose distinct count is at most this share of its rows. */
export const CATEGORY_MAX_SHARE = 0.05

// ---------------------------------------------------------------------------
// Empty cells

// Placeholders exports write for "no value". Treated exactly like an empty
// cell — otherwise one `N/A` in twenty turns a number column into text and
// every sum over it into an error. "None" is deliberately absent: it is a
// real category value too often.
const NULL_TOKENS = new Set(['', 'na', 'n/a', '#n/a', 'null', 'nan', '-', '–', '—'])

export function isEmptyCell(raw: string): boolean {
  return NULL_TOKENS.has(raw.trim().toLowerCase())
}

// ---------------------------------------------------------------------------
// Numbers

/** Which character separates the decimals: `1,234.5` (dot) or `1.234,5` (comma). */
export type DecimalStyle = 'dot' | 'comma'

const DOT_BODY = /^(?:\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+|\d{1,3}(?:,\d{3})+(?:\.\d+)?)$/
const COMMA_BODY = /^(?:\d+(?:,\d+)?|,\d+|\d{1,3}(?:\.\d{3})+(?:,\d+)?)$/
const CURRENCY = /^[$€£¥]/

/** Parse a display-formatted number. Accepts a sign, `(123)` negatives, a
 *  leading currency symbol, a trailing `%` (kept as displayed: `12%` → 12) and
 *  strict thousands grouping. Returns null for anything else. */
export function parseNumber(raw: string, style: DecimalStyle): number | null {
  let s = raw.trim()
  if (s === '') return null
  let negative = false
  if (s.startsWith('(') && s.endsWith(')')) {
    negative = true
    s = s.slice(1, -1).trim()
  }
  if (s.startsWith('-') || s.startsWith('+')) {
    negative = negative !== (s[0] === '-')
    s = s.slice(1).trim()
  }
  if (CURRENCY.test(s)) s = s.slice(1).trim()
  // `$-5` as well as `-$5`.
  if (s.startsWith('-')) {
    negative = !negative
    s = s.slice(1).trim()
  }
  if (s.endsWith('%')) s = s.slice(0, -1).trim()
  if (style === 'dot') {
    if (!DOT_BODY.test(s)) return null
    s = s.replace(/,/g, '')
  } else {
    if (!COMMA_BODY.test(s)) return null
    s = s.replace(/\./g, '').replace(',', '.')
  }
  const n = Number(s)
  if (!Number.isFinite(n)) return null
  return negative ? -n : n
}

// ---------------------------------------------------------------------------
// Dates

/** Order of the fields in an all-numeric date like 08/09/2026. */
export type DateOrder = 'ymd' | 'mdy' | 'dmy'

export interface CivilDateTime {
  /** Days since 1970-01-01 of the date AS WRITTEN. */
  day: number
  /** Minute of the day as written, or -1 when there is no time part. */
  minute: number
  /** A UTC offset (`Z`, `+09:00`) was written. Display only; never applied. */
  offset: boolean
}

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  sept: 9,
  oct: 10,
  nov: 11,
  dec: 12,
}

function monthFromName(name: string): number | null {
  const key = name.toLowerCase().replace(/\.$/, '')
  if (key in MONTHS) return MONTHS[key]
  // Full names: "August", "September".
  const short = key.slice(0, 3)
  if (key.length > 3 && short in MONTHS) {
    const full = [
      'january',
      'february',
      'march',
      'april',
      'may',
      'june',
      'july',
      'august',
      'september',
      'october',
      'november',
      'december',
    ][MONTHS[short] - 1]
    if (full === key) return MONTHS[short]
  }
  return null
}

/** Excel's two-digit-year window: 00–29 → 20xx, 30–99 → 19xx. */
export function expandTwoDigitYear(yy: number): number {
  return yy <= 29 ? 2000 + yy : 1900 + yy
}

function isLeap(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

/** Day number for a valid civil date, or null. */
export function civilDay(y: number, m: number, d: number): number | null {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null
  // Below 1000 Date.UTC would also remap years 0–99 onto 1900–1999.
  if (y < 1000 || y > 9999 || m < 1 || m > 12 || d < 1) return null
  const dim = m === 2 && isLeap(y) ? 29 : DAYS_IN_MONTH[m - 1]
  if (d > dim) return null
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000)
}

/** (y, m, d) for a day number — Hinnant's civil-from-days, integer arithmetic
 *  only. Runs per row when bucketing, where a Date per row would be slow, and
 *  can't consult a timezone by construction. */
export function civilParts(day: number): { y: number; m: number; d: number } {
  const z = day + 719468
  const era = Math.floor(z / 146097)
  const doe = z - era * 146097
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  )
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100))
  const mp = Math.floor((5 * doy + 2) / 153)
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1
  const m = mp < 10 ? mp + 3 : mp - 9
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0)
  return { y, m, d }
}

export function formatDay(day: number): string {
  const { y, m, d } = civilParts(day)
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

export function formatMinute(minute: number): string {
  const h = Math.floor(minute / 60)
  const mm = minute % 60
  return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
}

function timeMinute(h: string, mi: string, ampm: string | undefined): number | null {
  let hour = Number(h)
  const minute = Number(mi)
  if (minute > 59) return null
  if (ampm) {
    if (hour < 1 || hour > 12) return null
    const pm = ampm.toLowerCase() === 'pm'
    hour = (hour % 12) + (pm ? 12 : 0)
  } else if (hour > 23) {
    return null
  }
  return hour * 60 + minute
}

// Optional time tail shared by the non-ISO forms: `23:45`, `23:45:10`, `11:45 PM`.
const TIME_TAIL = String.raw`(?:[ T,]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*([AaPp][Mm])?)?`
const OFFSET = String.raw`\s*(Z|[+-]\d{2}:?\d{2})?`

const ISO_RE = new RegExp(
  String.raw`^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?${OFFSET}$`,
)
const NUMERIC_RE = new RegExp(
  String.raw`^(\d{1,2})([/.-])(\d{1,2})\2(\d{4}|\d{2})${TIME_TAIL}${OFFSET}$`,
)
const DMONY_RE = new RegExp(
  String.raw`^(\d{1,2})[- ]([A-Za-z]{3,9}\.?)[- ,]+(\d{4}|\d{2})${TIME_TAIL}$`,
)
const MONDY_RE = new RegExp(String.raw`^([A-Za-z]{3,9}\.?) (\d{1,2}),? (\d{4})${TIME_TAIL}$`)

function yearOf(s: string): number {
  return s.length === 2 ? expandTwoDigitYear(Number(s)) : Number(s)
}

function build(
  y: number,
  m: number,
  d: number,
  h: string | undefined,
  mi: string | undefined,
  ampm: string | undefined,
  offset: string | undefined,
): CivilDateTime | null {
  const day = civilDay(y, m, d)
  if (day === null) return null
  let minute = -1
  if (h !== undefined && mi !== undefined) {
    const t = timeMinute(h, mi, ampm)
    if (t === null) return null
    minute = t
  }
  return { day, minute, offset: offset !== undefined }
}

/** The two leading fields of an all-numeric date (`a/b/yyyy`), or null. Used
 *  to decide a column's day/month order before parsing it. */
export function numericDateFields(raw: string): { a: number; b: number; sep: string } | null {
  const m = NUMERIC_RE.exec(raw.trim())
  return m ? { a: Number(m[1]), b: Number(m[3]), sep: m[2] } : null
}

/** Parse a date or datetime as written. `order` resolves all-numeric forms
 *  (ISO year-first forms are unambiguous and ignore it). */
export function parseDate(raw: string, order: DateOrder): CivilDateTime | null {
  const s = raw.trim()
  if (s === '') return null
  let m = ISO_RE.exec(s)
  if (m) return build(Number(m[1]), Number(m[2]), Number(m[3]), m[4], m[5], undefined, m[7])
  m = NUMERIC_RE.exec(s)
  if (m) {
    const a = Number(m[1])
    const b = Number(m[3])
    const y = yearOf(m[4])
    const [mo, d] = order === 'dmy' ? [b, a] : [a, b]
    return build(y, mo, d, m[5], m[6], m[8], m[9])
  }
  m = DMONY_RE.exec(s)
  if (m) {
    const mo = monthFromName(m[2])
    return mo === null ? null : build(yearOf(m[3]), mo, Number(m[1]), m[4], m[5], m[7], undefined)
  }
  m = MONDY_RE.exec(s)
  if (m) {
    const mo = monthFromName(m[1])
    return mo === null ? null : build(Number(m[3]), mo, Number(m[2]), m[4], m[5], m[7], undefined)
  }
  return null
}

/**
 * Decide a column's day/month order from its all-numeric dates: a first field
 * over 12 can only be a day (D/M), a second field over 12 only a day (M/D).
 * With neither — or, contradictorily, both — the order is ASSUMED: `.`-dotted
 * dates default to D.M (the convention wherever they're used), everything
 * else to M/D (SheetJS's default `m/d/yy` rendering of an XLSX date cell).
 */
export function decideDateOrder(values: readonly string[]): { order: DateOrder; assumed: boolean } {
  let dayFirst = false
  let daySecond = false
  let dotted = 0
  let numeric = 0
  for (const v of values) {
    const f = numericDateFields(v)
    if (!f) continue
    numeric++
    if (f.sep === '.') dotted++
    if (f.a > 12) dayFirst = true
    if (f.b > 12) daySecond = true
  }
  if (dayFirst && !daySecond) return { order: 'dmy', assumed: false }
  if (daySecond && !dayFirst) return { order: 'mdy', assumed: false }
  return { order: numeric > 0 && dotted * 2 > numeric ? 'dmy' : 'mdy', assumed: numeric > 0 }
}

// ---------------------------------------------------------------------------
// Column inference

export type ColumnInference =
  | { kind: 'number'; style: DecimalStyle; percent: boolean }
  | { kind: 'date'; order: DateOrder; orderAssumed: boolean }
  | { kind: 'category' }
  | { kind: 'text' }

function share(ok: number, total: number): number {
  return total === 0 ? 0 : ok / total
}

/**
 * Infer a column's type from its cells. When a number column reads both ways,
 * a value that reads only ONE way decides it (`7.5` is dot, `7,5` comma). Only
 * when every value is ambiguous (`23.450`, `1,234`) does the delimiter decide:
 * decimal comma for `;` — the European convention that delimiter exists for —
 * and dot (grouped thousands) for everything else, `,` (where an unquoted
 * decimal comma can't occur), tab and `|` alike.
 */
export function inferColumn(values: readonly string[], delimiter: Delimiter): ColumnInference {
  const cells = values.map((v) => v.trim()).filter((v) => !isEmptyCell(v))
  if (cells.length === 0) return { kind: 'text' }

  let dotOk = 0
  let commaOk = 0
  let differ = 0
  let dotOnly = 0
  let commaOnly = 0
  let percent = 0
  for (const c of cells) {
    const d = parseNumber(c, 'dot')
    const k = parseNumber(c, 'comma')
    if (d !== null) dotOk++
    if (k !== null) commaOk++
    if (d !== null && k !== null && d !== k) differ++
    if (d !== null && k === null) dotOnly++
    if (k !== null && d === null) commaOnly++
    if (c.endsWith('%')) percent++
  }
  const dotFits = share(dotOk, cells.length) >= TYPE_MIN_SHARE
  const commaFits = share(commaOk, cells.length) >= TYPE_MIN_SHARE
  if (dotFits || commaFits) {
    let style: DecimalStyle
    if (dotFits && commaFits) {
      if (differ === 0) style = 'dot'
      else if (dotOnly > 0 && commaOnly === 0) style = 'dot'
      else if (commaOnly > 0 && dotOnly === 0) style = 'comma'
      else style = delimiter === ';' ? 'comma' : 'dot'
    } else {
      style = dotFits ? 'dot' : 'comma'
    }
    return { kind: 'number', style, percent: percent * 2 >= cells.length }
  }

  const { order, assumed } = decideDateOrder(cells)
  let dateOk = 0
  for (const c of cells) if (parseDate(c, order) !== null) dateOk++
  if (share(dateOk, cells.length) >= TYPE_MIN_SHARE) {
    return { kind: 'date', order, orderAssumed: assumed }
  }

  const distinct = new Set(cells).size
  if (distinct <= CATEGORY_MAX_DISTINCT || distinct <= CATEGORY_MAX_SHARE * values.length) {
    return { kind: 'category' }
  }
  return { kind: 'text' }
}

function looksTyped(cell: string): boolean {
  const c = cell.trim()
  if (isEmptyCell(c)) return false
  return (
    parseNumber(c, 'dot') !== null ||
    parseNumber(c, 'comma') !== null ||
    parseDate(c, 'mdy') !== null ||
    parseDate(c, 'dmy') !== null
  )
}

const YEAR = /^(19|20)\d\d$|^2100$/

/**
 * Is the first record a header row? It must hold at least one name and no
 * number or date — except a year (`item,2024,2025`, the common finance
 * layout) heading a numeric column that isn't itself a column of years. When
 * the body has a number/date column, that contrast is the evidence; when the
 * body is all text there is no contrast to read, so a fully-populated first
 * row is taken as a header (the common case).
 */
export function detectHeader(
  first: readonly string[],
  body: readonly (readonly string[])[],
): boolean {
  if (!first.some((c) => c.trim() !== '')) return false
  const sample = body.slice(0, 200)
  const column = (j: number) => sample.map((r) => r[j] ?? '').filter((c) => !isEmptyCell(c))
  const hasName = first.some((c) => c.trim() !== '' && !looksTyped(c))
  for (let j = 0; j < first.length; j++) {
    if (!looksTyped(first[j])) continue
    if (!hasName || !YEAR.test(first[j].trim())) return false
    const cells = column(j)
    const numeric = cells.filter((c) => parseNumber(c, 'dot') !== null).length
    const years = cells.filter((c) => YEAR.test(c.trim())).length
    if (cells.length === 0 || share(numeric, cells.length) < TYPE_MIN_SHARE) return false
    if (years === cells.length) return false
  }
  for (let j = 0; j < first.length; j++) {
    const cells = column(j)
    if (cells.length === 0) continue
    const typed = cells.filter(looksTyped).length
    if (share(typed, cells.length) >= TYPE_MIN_SHARE) return true
  }
  return first.every((c) => c.trim() !== '')
}

/** Header cells → unique column names: blanks become `col_N`, repeats `name_2`. */
export function columnNames(header: readonly string[] | null, width: number): string[] {
  const names: string[] = []
  // Every name handed out, generated ones included, so `a, a, a_2` can't end
  // up with two `a_2` columns.
  const taken = new Set<string>()
  for (let j = 0; j < width; j++) {
    const raw = header?.[j]?.trim() ?? ''
    const base = raw === '' ? `col_${j + 1}` : raw
    let name = base
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base}_${n}`
    taken.add(name.toLowerCase())
    names.push(name)
  }
  return names
}
