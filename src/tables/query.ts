// `query_table`: the client-executed aggregate query over an attached table.
// A small JSON spec
// — filter, group-by with date buckets, sum/avg/min/max/count — run in plain
// JS on the user's device; only the result enters the sealed request.
//
// Never throws. A bad spec comes back as an `Error: …` tool output naming the
// fix, so the model can correct itself in the next round; a throw would end
// the turn (client-tools.ts). Grouped results over the group cap are refused
// outright rather than truncated — a partial list of groups invites a model to
// add them up into a wrong total — unless the model itself asked for the top N
// with `limit`, in which case the output says how many groups were left out.
// Every output, errors included, is at most QUERY_OUTPUT_CHARS (runQueryTable).
//
// Raw cell values print in full (String); only computed sums and averages go
// through formatNumber's 12-digit rounding — rounding a raw value would merge
// 13-digit ids and epoch-ms timestamps into one group.

import { toCsvLine } from './csv.ts'
import { civilParts, formatDay, formatMinute, parseDate, parseNumber } from './infer.ts'
import { formatNumber } from './format.ts'
import { NO_DAY, rowFields, type Column, type DateColumn, type ParsedTable } from './table.ts'

export const QUERY_TABLE_TOOL_NAME = 'query_table'
/** Row mode: most rows one call may return, and the default. */
export const QUERY_ROW_LIMIT = 20
export const QUERY_ROW_DEFAULT = 10
/** Grouped mode: most groups one call may return. */
export const QUERY_GROUP_LIMIT = 100
/** Output size cap per call. Saved outputs replay on every later turn, so this
 *  also bounds what each call adds to the conversation for good. */
export const QUERY_OUTPUT_CHARS = 6000
/** Row mode with no `select`: columns returned by default. */
export const QUERY_DEFAULT_COLUMNS = 12
const OUTPUT_CELL_CHARS = 60

const OPS = [
  '=',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  'between',
  'in',
  'contains',
  'is_empty',
  'not_empty',
] as const
type Op = (typeof OPS)[number]
const BUCKETS = ['day', 'month', 'quarter', 'year'] as const
type Bucket = (typeof BUCKETS)[number]
const FNS = ['sum', 'avg', 'min', 'max', 'count', 'count_distinct'] as const
type Fn = (typeof FNS)[number]
const FIELDS = ['table', 'where', 'group_by', 'aggregates', 'select', 'order_by', 'limit']
// Spellings models reach for from SQL / pandas / other tool schemas.
const FIELD_SYNONYMS: Record<string, string> = {
  filter: 'where',
  filters: 'where',
  conditions: 'where',
  groupby: 'group_by',
  group: 'group_by',
  aggregations: 'aggregates',
  aggregate: 'aggregates',
  metrics: 'aggregates',
  columns: 'select',
  sort: 'order_by',
  orderby: 'order_by',
  sort_by: 'order_by',
}

export const queryTableToolDefinition = {
  type: 'function' as const,
  name: QUERY_TABLE_TOOL_NAME,
  description:
    "Run an exact aggregate or row query over a table attached to this conversation, computed on the user's device. Use it for any total, average, count, min/max, grouping or ranking instead of estimating from the table card. Dates compare and bucket as calendar dates as written; a date-only bound on a datetime column covers that whole day, and YYYY-MM or YYYY cover the whole month or year. A row whose value is empty never matches a condition on that column except is_empty. Queries are limited per turn, so issue every query you need at once, as parallel calls in the same response, rather than one after another; then answer.",
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['table'],
    properties: {
      table: {
        type: 'string',
        description:
          "Table id exactly as shown on the table card or in a table's query_table note.",
      },
      where: {
        type: 'array',
        description: 'Conditions; all must hold.',
        items: {
          type: 'object',
          required: ['column', 'op'],
          properties: {
            column: { type: 'string' },
            op: { type: 'string', enum: [...OPS] },
            value: {
              anyOf: [
                { type: 'string' },
                { type: 'number' },
                { type: 'boolean' },
                { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
              ],
              description: 'A scalar; [lo, hi] (inclusive) for between; an array for in.',
            },
          },
        },
      },
      group_by: {
        type: 'array',
        items: {
          type: 'object',
          required: ['column'],
          additionalProperties: false,
          properties: {
            column: { type: 'string' },
            bucket: { type: 'string', enum: [...BUCKETS] },
          },
        },
      },
      aggregates: {
        type: 'array',
        items: {
          type: 'object',
          required: ['fn'],
          additionalProperties: false,
          properties: { fn: { type: 'string', enum: [...FNS] }, column: { type: 'string' } },
        },
      },
      select: {
        type: 'array',
        items: { type: 'string' },
        description: 'Row mode only (no aggregates or group_by): the columns to return.',
      },
      order_by: {
        type: 'array',
        items: {
          type: 'object',
          required: ['by'],
          properties: {
            by: {
              type: 'string',
              description: 'A column, or an aggregate label such as sum(energy_kwh).',
            },
            dir: { type: 'string', enum: ['asc', 'desc'] },
          },
        },
      },
      limit: {
        type: 'integer',
        minimum: 1,
        description: `Row mode: at most ${QUERY_ROW_LIMIT} rows (default ${QUERY_ROW_DEFAULT}). Grouped: the top N groups after order_by.`,
      },
    },
  },
}

export interface QueryResult {
  output: string
  ok: boolean
}

class QueryError extends Error {}

function fail(message: string): never {
  throw new QueryError(message)
}

function count(n: number): string {
  return n.toLocaleString('en-US')
}

function quote(s: string): string {
  return JSON.stringify(s)
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Accept a single entry where an array is expected — models often drop the
 *  brackets for a one-item list. */
function asList(v: unknown): unknown[] {
  if (v === undefined || v === null) return []
  return Array.isArray(v) ? v : [v]
}

function levenshtein(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]
    prev[0] = i
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1))
      diag = tmp
    }
  }
  return prev[b.length]
}

function closest(name: string, options: readonly string[]): string | null {
  const n = name.toLowerCase()
  const contains = options.find((o) => o.toLowerCase().includes(n) || n.includes(o.toLowerCase()))
  if (contains) return contains
  let best: string | null = null
  let bestD = 4
  for (const o of options) {
    const d = levenshtein(n, o.toLowerCase())
    if (d < bestD) [best, bestD] = [o, d]
  }
  return best
}

function resolveTable(arg: unknown, tables: readonly ParsedTable[]): ParsedTable {
  if (tables.length === 0) {
    fail('no queryable table is attached to this conversation any more.')
  }
  const list = tables.map((t) => quote(t.id)).join(', ')
  if (arg === undefined || arg === null || arg === '') {
    if (tables.length === 1) return tables[0]
    fail(`"table" is required. Tables: ${list}.`)
  }
  if (typeof arg !== 'string') fail(`"table" must be a string. Tables: ${list}.`)
  const want = arg.trim()
  const exact = tables.find((t) => t.id === want)
  if (exact) return exact
  const loose = tables.filter((t) => t.id.toLowerCase() === want.toLowerCase())
  if (loose.length === 1) return loose[0]
  // A workbook's file name alone, when only one of its sheets is queryable.
  const byFile = tables.filter((t) => t.docName.toLowerCase() === want.toLowerCase())
  if (byFile.length === 1) return byFile[0]
  fail(`unknown table ${quote(want)}. Tables: ${list}.`)
}

function resolveColumn(t: ParsedTable, name: unknown, where: string): Column {
  const names = t.columns.map((c) => c.name)
  if (typeof name !== 'string' || name.trim() === '') {
    fail(`${where} needs a "column". Columns: ${names.join(', ')}.`)
  }
  const want = name.trim()
  const exact = t.columns.find((c) => c.name === want)
  if (exact) return exact
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, '')
  const loose = t.columns.find((c) => norm(c.name) === norm(want))
  if (loose) return loose
  const hint = closest(want, names)
  fail(
    `unknown column ${quote(want)} in ${quote(t.id)}. Columns: ${names.join(', ')}.${hint ? ` Did you mean ${quote(hint)}?` : ''}`,
  )
}

// ---------------------------------------------------------------------------
// Row values

/** Sortable minute key of a date cell (a date-only value sits at 00:00). */
function dateKey(c: DateColumn, r: number): number | null {
  return c.days[r] === NO_DAY ? null : c.days[r] * 1440 + Math.max(0, c.minutes[r])
}

function hasValue(c: Column, r: number): boolean {
  switch (c.kind) {
    case 'number':
      return !Number.isNaN(c.values[r])
    case 'date':
      return c.days[r] !== NO_DAY
    case 'category':
      return c.codes[r] >= 0
    case 'text':
      return c.texts[r] !== ''
  }
}

function stringValue(c: Column, r: number): string {
  if (c.kind === 'category') return c.codes[r] >= 0 ? c.dict[c.codes[r]] : ''
  if (c.kind === 'text') return c.texts[r]
  return ''
}

function formatDateKey(key: number, withTime: boolean): string {
  // Floor, not `%`: before 1970 the key is negative and `%` would be too.
  const day = Math.floor(key / 1440)
  return withTime ? `${formatDay(day)} ${formatMinute(key - day * 1440)}` : formatDay(day)
}

// ---------------------------------------------------------------------------
// Conditions

interface Condition {
  column: Column
  test: (r: number) => boolean
  text: string
  /** is_empty / not_empty: the empty rows are what it tests, not rows it can't reach. */
  testsEmptiness?: true
}

type Scalar = string | number | boolean

function isScalar(v: unknown): v is Scalar {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
}

/** The span of minutes a date literal denotes: a year, a month, a whole day,
 *  or one minute. */
function dateInterval(v: unknown, c: DateColumn): { lo: number; hi: number; text: string } {
  const s = typeof v === 'number' && Number.isInteger(v) ? String(v) : v
  if (typeof s !== 'string') {
    fail(`${quote(c.name)} is a date column; compare it with a date string like "2026-08-31".`)
  }
  const raw = s.trim()
  let m = /^(\d{4})$/.exec(raw)
  if (m) {
    const y = Number(m[1])
    const lo = Date.UTC(y, 0, 1) / 86_400_000
    const hi = Date.UTC(y + 1, 0, 1) / 86_400_000 - 1
    if (y >= 1000) return { lo: lo * 1440, hi: hi * 1440 + 1439, text: raw }
  }
  m = /^(\d{4})-(\d{1,2})$/.exec(raw)
  if (m) {
    const y = Number(m[1])
    const mo = Number(m[2])
    if (y >= 1000 && mo >= 1 && mo <= 12) {
      const lo = Date.UTC(y, mo - 1, 1) / 86_400_000
      const hi = Date.UTC(y, mo, 1) / 86_400_000 - 1
      return { lo: lo * 1440, hi: hi * 1440 + 1439, text: `${m[1]}-${String(mo).padStart(2, '0')}` }
    }
  }
  const d = parseDate(raw, c.order)
  if (!d) {
    fail(
      `${quote(raw)} is not a date this tool understands. Use YYYY-MM-DD (or YYYY-MM, YYYY, or YYYY-MM-DD HH:MM).`,
    )
  }
  if (d.minute < 0) return { lo: d.day * 1440, hi: d.day * 1440 + 1439, text: formatDay(d.day) }
  const k = d.day * 1440 + d.minute
  return { lo: k, hi: k, text: formatDateKey(k, true) }
}

function numberLiteral(v: unknown, c: Column & { kind: 'number' }): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string') {
    const n = parseNumber(v, c.style) ?? parseNumber(v, c.style === 'dot' ? 'comma' : 'dot') ?? null
    if (n !== null) return n
  }
  fail(`${quote(c.name)} is a number column; ${JSON.stringify(v)} is not a number.`)
}

function textLiteral(v: unknown, c: Column): string {
  if (!isScalar(v)) fail(`the value for ${quote(c.name)} must be a string, number or boolean.`)
  return String(v).trim().toLowerCase()
}

function buildCondition(t: ParsedTable, raw: unknown, index: number): Condition {
  const where = `where[${index}]`
  if (!isRecord(raw)) fail(`${where} must be an object like {"column": …, "op": …, "value": …}.`)
  for (const k of Object.keys(raw)) {
    if (!['column', 'op', 'value'].includes(k)) {
      fail(`${where} has an unknown field ${quote(k)}; use column, op and value.`)
    }
  }
  const c = resolveColumn(t, raw.column, where)
  const op = raw.op as Op
  if (typeof raw.op !== 'string' || !OPS.includes(op)) {
    fail(`${where} has op ${JSON.stringify(raw.op)}; use one of ${OPS.join(', ')}.`)
  }
  const v = raw.value
  const name = c.name

  if (op === 'is_empty' || op === 'not_empty') {
    const want = op === 'not_empty'
    return {
      column: c,
      test: (r) => hasValue(c, r) === want,
      text: `${name} ${op.replace('_', ' ')}`,
      testsEmptiness: true,
    }
  }
  if (v === undefined) fail(`${where} (${op}) needs a "value".`)

  if (op === 'between' && (!Array.isArray(v) || v.length !== 2)) {
    fail(`${where}: between needs "value": [low, high] (both inclusive).`)
  }
  if (op === 'in' && (!Array.isArray(v) || v.length === 0)) {
    fail(`${where}: in needs "value": an array of one or more values.`)
  }
  if (op !== 'between' && op !== 'in' && !isScalar(v)) {
    fail(`${where}: "value" for ${op} must be a single value, not a list.`)
  }

  if (c.kind === 'date') {
    if (op === 'contains')
      fail(`contains needs a text or category column; ${quote(name)} holds dates.`)
    const key = (r: number) => dateKey(c, r)
    if (op === 'between') {
      const [a, b] = (v as unknown[]).map((x) => dateInterval(x, c))
      if (a.lo > b.hi)
        fail(`${where}: between's low bound ${a.text} is after its high bound ${b.text}.`)
      return {
        column: c,
        test: (r) => {
          const k = key(r)
          return k !== null && k >= a.lo && k <= b.hi
        },
        text: `${name} between ${a.text} and ${b.text}`,
      }
    }
    if (op === 'in') {
      const spans = (v as unknown[]).map((x) => dateInterval(x, c))
      return {
        column: c,
        test: (r) => {
          const k = key(r)
          return k !== null && spans.some((s) => k >= s.lo && k <= s.hi)
        },
        text: `${name} in (${spans.map((s) => s.text).join(', ')})`,
      }
    }
    const s = dateInterval(v, c)
    const cmp: Record<string, (k: number) => boolean> = {
      '=': (k) => k >= s.lo && k <= s.hi,
      '!=': (k) => k < s.lo || k > s.hi,
      '<': (k) => k < s.lo,
      '<=': (k) => k <= s.hi,
      '>': (k) => k > s.hi,
      '>=': (k) => k >= s.lo,
    }
    const f = cmp[op]
    return {
      column: c,
      test: (r) => {
        const k = key(r)
        return k !== null && f(k)
      },
      text: `${name} ${op} ${s.text}`,
    }
  }

  if (c.kind === 'number') {
    if (op === 'contains')
      fail(`contains needs a text or category column; ${quote(name)} holds numbers.`)
    const val = (r: number) => c.values[r]
    if (op === 'between') {
      const [lo, hi] = (v as unknown[]).map((x) => numberLiteral(x, c))
      if (lo > hi) fail(`${where}: between's low bound ${lo} is above its high bound ${hi}.`)
      return {
        column: c,
        test: (r) => val(r) >= lo && val(r) <= hi,
        text: `${name} between ${lo} and ${hi}`,
      }
    }
    if (op === 'in') {
      const set = new Set((v as unknown[]).map((x) => numberLiteral(x, c)))
      return {
        column: c,
        test: (r) => set.has(val(r)),
        text: `${name} in (${[...set].join(', ')})`,
      }
    }
    const x = numberLiteral(v, c)
    // NaN (empty/unreadable) fails every comparison, including !=.
    const cmp: Record<string, (n: number) => boolean> = {
      '=': (n) => n === x,
      '!=': (n) => !Number.isNaN(n) && n !== x,
      '<': (n) => n < x,
      '<=': (n) => n <= x,
      '>': (n) => n > x,
      '>=': (n) => n >= x,
    }
    const f = cmp[op]
    return { column: c, test: (r) => f(val(r)), text: `${name} ${op} ${x}` }
  }

  // Category / text: case-insensitive string matching.
  if (['<', '<=', '>', '>=', 'between'].includes(op)) {
    fail(
      `${op} needs a number or date column; ${quote(name)} is a ${c.kind} column. Use = , in or contains.`,
    )
  }
  const lower = (r: number) => stringValue(c, r).toLowerCase()
  const present = (r: number) => hasValue(c, r)
  if (op === 'in') {
    const set = new Set((v as unknown[]).map((x) => textLiteral(x, c)))
    return {
      column: c,
      test: (r) => present(r) && set.has(lower(r)),
      text: `${name} in (${[...set].map(quote).join(', ')})`,
    }
  }
  const x = textLiteral(v, c)
  const cmp: Record<string, (s: string) => boolean> = {
    '=': (s) => s === x,
    '!=': (s) => s !== x,
    contains: (s) => s.includes(x),
  }
  const f = cmp[op]
  return { column: c, test: (r) => present(r) && f(lower(r)), text: `${name} ${op} ${quote(x)}` }
}

// ---------------------------------------------------------------------------
// Grouping

interface GroupPart {
  column: Column
  label: (r: number) => string
  sortKey: (r: number) => number | string
  text: string
}

const EMPTY_LABEL = '(empty)'

function buildGroupPart(t: ParsedTable, raw: unknown, index: number): GroupPart {
  const where = `group_by[${index}]`
  const spec = typeof raw === 'string' ? { column: raw } : raw
  if (!isRecord(spec)) fail(`${where} must be a column name or {"column": …, "bucket": …}.`)
  for (const k of Object.keys(spec)) {
    if (k !== 'column' && k !== 'bucket') {
      fail(`${where} has an unknown field ${quote(k)}; use column and bucket.`)
    }
  }
  const c = resolveColumn(t, spec.column, where)
  const bucketRaw = spec.bucket
  if (bucketRaw !== undefined && c.kind !== 'date') {
    fail(`${where}: bucket applies to date columns only; ${quote(c.name)} is a ${c.kind} column.`)
  }
  if (c.kind === 'date') {
    const bucket = (bucketRaw ?? 'day') as Bucket
    if (typeof bucketRaw !== 'undefined' && !BUCKETS.includes(bucket)) {
      fail(`${where} has bucket ${JSON.stringify(bucketRaw)}; use one of ${BUCKETS.join(', ')}.`)
    }
    const ordinal = (day: number): number => {
      if (bucket === 'day') return day
      const { y, m } = civilParts(day)
      if (bucket === 'month') return y * 12 + (m - 1)
      if (bucket === 'quarter') return y * 4 + Math.floor((m - 1) / 3)
      return y
    }
    const labelOf = (day: number): string => {
      if (bucket === 'day') return formatDay(day)
      const { y, m } = civilParts(day)
      if (bucket === 'month') return `${y}-${String(m).padStart(2, '0')}`
      if (bucket === 'quarter') return `${y}-Q${Math.floor((m - 1) / 3) + 1}`
      return String(y)
    }
    return {
      column: c,
      label: (r) => (c.days[r] === NO_DAY ? EMPTY_LABEL : labelOf(c.days[r])),
      sortKey: (r) => (c.days[r] === NO_DAY ? Infinity : ordinal(c.days[r])),
      text: `${c.name} by ${bucket}`,
    }
  }
  if (c.kind === 'number') {
    return {
      column: c,
      label: (r) => (Number.isNaN(c.values[r]) ? EMPTY_LABEL : String(c.values[r])),
      sortKey: (r) => (Number.isNaN(c.values[r]) ? Infinity : c.values[r]),
      text: c.name,
    }
  }
  return {
    column: c,
    label: (r) => (hasValue(c, r) ? stringValue(c, r) : EMPTY_LABEL),
    sortKey: (r) => (hasValue(c, r) ? stringValue(c, r) : '￿'),
    text: c.name,
  }
}

// ---------------------------------------------------------------------------
// Aggregates

interface Aggregate {
  fn: Fn
  column: Column | null
  label: string
}

interface Acc {
  add(r: number): void
  /** Sortable result (null = no value). */
  value(): number | null
  text(): string
}

function buildAggregate(t: ParsedTable, raw: unknown, index: number): Aggregate {
  const where = `aggregates[${index}]`
  let spec: unknown = raw
  // "sum(energy_kwh)" / "count" shorthand.
  if (typeof raw === 'string') {
    const m = /^\s*([a-z_]+)\s*(?:\((.*)\))?\s*$/i.exec(raw)
    spec = m ? { fn: m[1].toLowerCase(), ...(m[2]?.trim() ? { column: m[2].trim() } : {}) } : raw
  }
  if (!isRecord(spec)) fail(`${where} must be an object like {"fn": "sum", "column": …}.`)
  for (const k of Object.keys(spec)) {
    if (k !== 'fn' && k !== 'column')
      fail(`${where} has an unknown field ${quote(k)}; use fn and column.`)
  }
  const fn = spec.fn as Fn
  if (typeof spec.fn !== 'string' || !FNS.includes(fn)) {
    fail(`${where} has fn ${JSON.stringify(spec.fn)}; use one of ${FNS.join(', ')}.`)
  }
  // `count(*)` is how models spell a row count.
  if (fn === 'count' && (spec.column === undefined || spec.column === '' || spec.column === '*')) {
    return { fn, column: null, label: 'count' }
  }
  const c = resolveColumn(t, spec.column, `${where} (${fn})`)
  if ((fn === 'sum' || fn === 'avg') && c.kind !== 'number') {
    fail(
      `${fn} needs a number column; ${quote(c.name)} is a ${c.kind} column${c.kind === 'category' || c.kind === 'text' ? ' — use count or count_distinct?' : '.'}`,
    )
  }
  if ((fn === 'min' || fn === 'max') && c.kind !== 'number' && c.kind !== 'date') {
    fail(`${fn} needs a number or date column; ${quote(c.name)} is a ${c.kind} column.`)
  }
  return { fn, column: c, label: `${fn}(${c.name})` }
}

/** Kahan-compensated sum, so a long column of cents doesn't drift. */
function kahan() {
  let s = 0
  let comp = 0
  return {
    add(x: number) {
      const y = x - comp
      const t = s + y
      comp = t - s - y
      s = t
    },
    get sum() {
      return s
    },
  }
}

function makeAcc(a: Aggregate): Acc {
  const c = a.column
  if (a.fn === 'count') {
    let n = 0
    return {
      add: (r) => {
        if (!c || hasValue(c, r)) n++
      },
      value: () => n,
      text: () => String(n),
    }
  }
  if (!c) throw new Error('aggregate without a column')
  if (a.fn === 'count_distinct') {
    const seen = new Set<string | number>()
    return {
      add: (r) => {
        if (!hasValue(c, r)) return
        if (c.kind === 'number') seen.add(c.values[r])
        else if (c.kind === 'date') seen.add(dateKey(c, r)!)
        else seen.add(stringValue(c, r))
      },
      value: () => seen.size,
      text: () => String(seen.size),
    }
  }
  if (a.fn === 'sum' || a.fn === 'avg') {
    const k = kahan()
    let n = 0
    const col = c as Column & { kind: 'number' }
    const result = () => (a.fn === 'sum' ? k.sum : n === 0 ? null : k.sum / n)
    return {
      add: (r) => {
        const v = col.values[r]
        if (Number.isNaN(v)) return
        k.add(v)
        n++
      },
      value: result,
      text: () => {
        const v = result()
        return v === null ? '' : formatNumber(v)
      },
    }
  }
  // min / max over numbers or date keys.
  const isMin = a.fn === 'min'
  let best: number | null = null
  const read = (r: number): number | null =>
    c.kind === 'number'
      ? Number.isNaN(c.values[r])
        ? null
        : c.values[r]
      : dateKey(c as DateColumn, r)
  return {
    add: (r) => {
      const v = read(r)
      if (v === null) return
      if (best === null || (isMin ? v < best : v > best)) best = v
    },
    value: () => best,
    text: () => {
      if (best === null) return ''
      return c.kind === 'date' ? formatDateKey(best, (c as DateColumn).hasTime) : String(best)
    },
  }
}

// ---------------------------------------------------------------------------
// Ordering

interface OrderSpec {
  by: string
  desc: boolean
}

function parseOrder(raw: unknown): OrderSpec[] {
  return asList(raw).map((o, i) => {
    const spec = typeof o === 'string' ? { by: o } : o
    if (!isRecord(spec)) fail(`order_by[${i}] must be {"by": …, "dir": "asc" | "desc"}.`)
    for (const k of Object.keys(spec)) {
      if (k !== 'by' && k !== 'dir')
        fail(`order_by[${i}] has an unknown field ${quote(k)}; use by and dir.`)
    }
    if (typeof spec.by !== 'string' || spec.by.trim() === '') fail(`order_by[${i}] needs "by".`)
    if (spec.dir !== undefined && spec.dir !== 'asc' && spec.dir !== 'desc') {
      fail(`order_by[${i}] has dir ${JSON.stringify(spec.dir)}; use "asc" or "desc".`)
    }
    return { by: spec.by.trim(), desc: spec.dir === 'desc' }
  })
}

function compareKeys(a: number | string | null, b: number | string | null, desc: boolean): number {
  // Empty values sort last whichever the direction.
  if (a === null || a === Infinity || a === '￿')
    return b === null || b === Infinity || b === '￿' ? 0 : 1
  if (b === null || b === Infinity || b === '￿') return -1
  const d = a < b ? -1 : a > b ? 1 : 0
  return desc ? -d : d
}

function rowSortKey(c: Column, r: number): number | string | null {
  if (!hasValue(c, r)) return null
  if (c.kind === 'number') return c.values[r]
  if (c.kind === 'date') return dateKey(c, r)
  return stringValue(c, r).toLowerCase()
}

// ---------------------------------------------------------------------------

function parseLimit(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) {
    fail(`"limit" must be a whole number of at least 1.`)
  }
  return n
}

function run(argsJson: string, tables: readonly ParsedTable[]): string {
  if (!argsJson || argsJson.trim() === '') {
    fail(`the arguments are empty; pass at least {"table": …}.`)
  }
  let args: unknown
  try {
    args = JSON.parse(argsJson)
  } catch {
    fail('the arguments are not valid JSON.')
  }
  if (!isRecord(args)) fail('the arguments must be a JSON object.')
  for (const k of Object.keys(args)) {
    if (!FIELDS.includes(k)) {
      const hint = FIELD_SYNONYMS[k.toLowerCase()] ?? closest(k, FIELDS)
      fail(
        `unknown field ${quote(k)}. Fields: ${FIELDS.join(', ')}.${hint ? ` Did you mean ${quote(hint)}?` : ''}`,
      )
    }
  }

  const t = resolveTable(args.table, tables)
  const conditions = asList(args.where).map((c, i) => buildCondition(t, c, i))
  const groups = asList(args.group_by).map((g, i) => buildGroupPart(t, g, i))
  const aggregates = asList(args.aggregates).map((a, i) => buildAggregate(t, a, i))
  const order = parseOrder(args.order_by)
  const limit = parseLimit(args.limit)
  const rowMode = groups.length === 0 && aggregates.length === 0
  if (!rowMode && args.select !== undefined) {
    fail(
      'select is for row mode; with aggregates or group_by the output columns are the group_by columns and the aggregates.',
    )
  }

  const matched: number[] = []
  for (let r = 0; r < t.rowCount; r++) {
    let ok = true
    for (const c of conditions) {
      if (!c.test(r)) {
        ok = false
        break
      }
    }
    if (ok) matched.push(r)
  }

  const lines = [
    `table ${quote(t.id)} — ${count(matched.length)} of ${count(t.rowCount)} rows matched`,
  ]
  if (conditions.length > 0) lines.push(`where: ${conditions.map((c) => c.text).join(' and ')}`)
  const notes: string[] = []
  // Rows with no readable value can't satisfy a condition on that column —
  // except is_empty / not_empty, which test exactly that.
  const conditioned = [...new Set(conditions.filter((c) => !c.testsEmptiness).map((c) => c.column))]
  for (const col of conditioned) {
    const missing = col.empty + col.unparsed
    if (missing > 0 && (col.kind === 'date' || col.kind === 'number')) {
      notes.push(
        `${col.name}: ${count(missing)} row${missing === 1 ? '' : 's'} with no readable ${col.kind} can't match a condition on it`,
      )
    }
  }

  if (rowMode) {
    return rowModeOutput(t, args.select, order, limit, matched, lines, notes)
  }

  // Grouped / aggregate mode. No aggregates with a group_by = distinct groups
  // with their row counts.
  const aggs =
    aggregates.length > 0 ? aggregates : [{ fn: 'count' as Fn, column: null, label: 'count' }]
  const buckets = new Map<string, { labels: string[]; keys: (number | string)[]; accs: Acc[] }>()
  for (const r of matched) {
    const labels = groups.map((g) => g.label(r))
    const key = labels.join('\u0000')
    let b = buckets.get(key)
    if (!b) {
      b = { labels, keys: groups.map((g) => g.sortKey(r)), accs: aggs.map(makeAcc) }
      buckets.set(key, b)
    }
    for (const acc of b.accs) acc.add(r)
  }
  // An ungrouped aggregate over zero rows still answers (count 0, sum 0).
  if (groups.length === 0 && buckets.size === 0) {
    buckets.set('', { labels: [], keys: [], accs: aggs.map(makeAcc) })
  }

  let rows = [...buckets.values()]
  const byLabel = new Map<string, (b: (typeof rows)[number]) => number | string | null>()
  const orderKey = (s: string) => s.toLowerCase().replace(/\s+/g, '')
  groups.forEach((g, i) => byLabel.set(orderKey(g.column.name), (b) => b.keys[i]))
  aggs.forEach((a, i) => byLabel.set(orderKey(a.label), (b) => b.accs[i].value()))
  const sorters = order.map((o) => {
    const get = byLabel.get(orderKey(o.by))
    if (!get) {
      fail(
        `order_by ${quote(o.by)} is not in the output. Use one of: ${[...groups.map((g) => g.column.name), ...aggs.map((a) => a.label)].join(', ')}.`,
      )
    }
    return { get, desc: o.desc }
  })
  rows.sort((a, b) => {
    for (const s of sorters) {
      const d = compareKeys(s.get(a), s.get(b), s.desc)
      if (d !== 0) return d
    }
    for (let i = 0; i < groups.length; i++) {
      const d = compareKeys(a.keys[i], b.keys[i], false)
      if (d !== 0) return d
    }
    return 0
  })
  const totalGroups = rows.length
  if (limit !== null) rows = rows.slice(0, limit)
  if (rows.length > QUERY_GROUP_LIMIT) {
    fail(
      `${count(rows.length)} groups exceed the ${QUERY_GROUP_LIMIT}-group limit — use a coarser bucket, add a filter, or order_by with a limit.`,
    )
  }
  if (groups.length > 0) {
    lines.push(`group_by: ${groups.map((g) => g.text).join(', ')}`)
    if (rows.length < totalGroups)
      lines.push(`showing ${count(rows.length)} of ${count(totalGroups)} groups`)
  }
  lines.push(toCsvLine([...groups.map((g) => g.column.name), ...aggs.map((a) => a.label)]))
  for (const b of rows) {
    lines.push(
      toCsvLine([
        ...b.labels.map((l) => clip(l, OUTPUT_CELL_CHARS)),
        ...b.accs.map((a) => a.text()),
      ]),
    )
  }
  for (const a of aggs) {
    if (!a.column || a.fn === 'count') continue
    let skipped = 0
    for (const r of matched) if (!hasValue(a.column, r)) skipped++
    if (skipped > 0) {
      notes.push(
        `${a.column.name}: ${count(skipped)} matched row${skipped === 1 ? '' : 's'} had no readable value and ${skipped === 1 ? 'was' : 'were'} skipped by ${a.label}`,
      )
    }
  }
  const out = [...lines, ...notes].join('\n')
  if (out.length > QUERY_OUTPUT_CHARS) {
    fail(
      `the result is ${count(out.length)} characters, over the ${count(QUERY_OUTPUT_CHARS)}-character limit — request fewer groups or aggregates.`,
    )
  }
  return out
}

function rowModeOutput(
  t: ParsedTable,
  selectRaw: unknown,
  order: OrderSpec[],
  limit: number | null,
  matched: number[],
  lines: string[],
  notes: string[],
): string {
  const selected =
    selectRaw === undefined
      ? t.columns.slice(0, QUERY_DEFAULT_COLUMNS)
      : asList(selectRaw).map((s, i) => resolveColumn(t, s, `select[${i}]`))
  if (selected.length === 0) fail('select names no columns.')
  if (selectRaw === undefined && t.columns.length > QUERY_DEFAULT_COLUMNS) {
    notes.push(
      `showing the first ${QUERY_DEFAULT_COLUMNS} of ${t.columns.length} columns; name the ones you need in select`,
    )
  }
  const sorters = order.map((o) => ({ column: resolveColumn(t, o.by, 'order_by'), desc: o.desc }))
  const rows = [...matched]
  if (sorters.length > 0) {
    rows.sort((a, b) => {
      for (const s of sorters) {
        const d = compareKeys(rowSortKey(s.column, a), rowSortKey(s.column, b), s.desc)
        if (d !== 0) return d
      }
      return a - b
    })
  }
  let n = limit ?? QUERY_ROW_DEFAULT
  if (n > QUERY_ROW_LIMIT) {
    notes.push(`limit ${n} was lowered to the ${QUERY_ROW_LIMIT}-row maximum`)
    n = QUERY_ROW_LIMIT
  }
  const shown = rows.slice(0, n)
  const index = selected.map((c) => t.columns.indexOf(c))
  const header = toCsvLine(selected.map((c) => c.name))
  let body = shown.map((r) => {
    const f = rowFields(t, r)
    return toCsvLine(index.map((j) => clip(f[j], OUTPUT_CELL_CHARS)))
  })
  if (shown.length < matched.length) {
    lines.push(`showing ${count(shown.length)} of ${count(matched.length)} matched rows`)
  }
  const assemble = (extra: string[]) => [...lines, header, ...body, ...notes, ...extra].join('\n')
  let out = assemble([])
  if (out.length > QUERY_OUTPUT_CHARS) {
    // A sorted listing cut at the tail is still a correct top-N, so drop rows
    // (and say so) rather than refusing.
    const full = body.length
    while (body.length > 0 && out.length > QUERY_OUTPUT_CHARS) {
      body = body.slice(0, -1)
      out = assemble([`[showing ${body.length} of ${full} rows — output size limit]`])
    }
  }
  return out
}

function clipOutput(s: string): string {
  return s.length > QUERY_OUTPUT_CHARS ? `${s.slice(0, QUERY_OUTPUT_CHARS - 1)}…` : s
}

/** Run one query_table call against the queryable tables. */
export function runQueryTable(argsJson: string, tables: readonly ParsedTable[]): QueryResult {
  try {
    const output = run(argsJson, tables)
    // Backstop for the per-mode caps (a long where-echo survives row trimming):
    // every saved output replays on each later turn, so the cap is a promise.
    if (output.length > QUERY_OUTPUT_CHARS) {
      return {
        output: `Error: the result is ${count(output.length)} characters, over the ${count(QUERY_OUTPUT_CHARS)}-character limit — shorten the conditions or request fewer rows or columns.`,
        ok: false,
      }
    }
    return { output, ok: true }
  } catch (err) {
    if (err instanceof QueryError) return { output: clipOutput(`Error: ${err.message}`), ok: false }
    const name = err instanceof Error ? err.name : 'unknown error'
    return { output: `Error: the query failed on this device (${name}).`, ok: false }
  }
}
