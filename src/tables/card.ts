// The table card: a compact profile of a routed table that rides the latest
// user turn as a `view="table-card"` document. It doesn't depend on the
// question, so it is
// built once per request, not per turn. Budgeted: each table targets
// CARD_TABLE_BUDGET_CHARS and all cards in a request share
// CARD_TOTAL_BUDGET_CHARS; over budget, cards shed detail in fixed steps
// (fewer sample rows, then no top values, then schema only).

import { toCsvLine } from './csv.ts'
import { formatDay, formatMinute } from './infer.ts'
import { NO_DAY, rowFields, type Column, type ParsedTable } from './table.ts'

/** ~1.5K tokens per table. */
export const CARD_TABLE_BUDGET_CHARS = 6000
/** ~4K tokens across every card in one request. */
export const CARD_TOTAL_BUDGET_CHARS = 16000
/** Columns described in full; the rest are listed by name only. */
export const CARD_MAX_DESCRIBED_COLUMNS = 40
const CARD_CELL_CHARS = 40
const CARD_ROW_CHARS = 300
const TOP_VALUES = 10

/** How the model can reach the table, which decides what the card tells it. */
export type CardMode = 'tool' | 'whole' | 'profile'

export const TABLE_CARD_NOTE_TOOL =
  '[Table card: a profile of this attached table, not its contents; only the first and last rows are shown. For totals, averages, counts, rankings or anything else that needs more rows, call query_table — do not estimate from the sample rows.]'

export const TABLE_CARD_NOTE_WHOLE =
  '[Table card for the table attached above in full. Totals or averages worked out by reading many rows can be off — say so when you give one.]'

export const TABLE_CARD_NOTE_PROFILE =
  "[Table card: a profile of this attached table. The rows have not been shown and this model has no query tool, so totals, averages and counts beyond this profile can't be computed. Say you are answering from a data profile.]"

const NOTES: Record<CardMode, string> = {
  tool: TABLE_CARD_NOTE_TOOL,
  whole: TABLE_CARD_NOTE_WHOLE,
  profile: TABLE_CARD_NOTE_PROFILE,
}

/** Detail steps, most to least. */
const LEVELS = [
  { sample: 3, topValues: true, stats: true },
  { sample: 2, topValues: true, stats: true },
  { sample: 1, topValues: true, stats: true },
  { sample: 1, topValues: false, stats: true },
  { sample: 0, topValues: false, stats: false },
] as const

const DELIMITER_NAMES: Record<string, string> = {
  ',': 'comma',
  ';': 'semicolon',
  '\t': 'tab',
  '|': 'pipe',
}

function count(n: number): string {
  return n.toLocaleString('en-US')
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

function dateValue(day: number, minute: number, withTime: boolean): string {
  const d = formatDay(day)
  return withTime ? `${d} ${formatMinute(minute < 0 ? 0 : minute)}` : d
}

function missing(c: Column): string {
  const parts: string[] = []
  if (c.empty > 0) parts.push(`${count(c.empty)} empty`)
  if (c.unparsed > 0) parts.push(`${count(c.unparsed)} unreadable (ignored in queries)`)
  return parts.length > 0 ? `; ${parts.join(', ')}` : ''
}

function describeColumn(c: Column, level: (typeof LEVELS)[number]): string {
  const head = `- ${c.name} — `
  if (c.kind === 'number') {
    const flags = [c.percent ? '(%)' : '', c.style === 'comma' ? 'decimal comma' : '']
      .filter(Boolean)
      .join(', ')
    let type = `number${flags ? ` ${flags}` : ''}`
    if (!level.stats) return head + type
    let min = Infinity
    let max = -Infinity
    for (const v of c.values) {
      if (Number.isNaN(v)) continue
      if (v < min) min = v
      if (v > max) max = v
    }
    if (min !== Infinity) type += `; min ${min}, max ${max}`
    return head + type + missing(c)
  }
  if (c.kind === 'date') {
    let type = c.hasTime
      ? c.hasOffset
        ? 'datetime with UTC offsets (not converted; bucketed by the date as written)'
        : 'datetime, wall-clock (no offset)'
      : 'date'
    if (c.orderAssumed) type += `; ${c.order === 'dmy' ? 'day/month' : 'month/day'} order assumed`
    if (!level.stats) return head + type
    let lo = Infinity
    let hi = -Infinity
    for (let r = 0; r < c.days.length; r++) {
      if (c.days[r] === NO_DAY) continue
      const key = c.days[r] * 1440 + Math.max(0, c.minutes[r])
      if (key < lo) lo = key
      if (key > hi) hi = key
    }
    if (lo !== Infinity) {
      // Floor, not `%`: before 1970 the key is negative and `%` would be too.
      const fmt = (k: number) => {
        const day = Math.floor(k / 1440)
        return dateValue(day, k - day * 1440, c.hasTime)
      }
      type += `; ${fmt(lo)} → ${fmt(hi)}`
    }
    return head + type + missing(c)
  }
  if (c.kind === 'category') {
    let type = `category, ${count(c.dict.length)} value${c.dict.length === 1 ? '' : 's'}`
    if (level.topValues && c.dict.length > 0) {
      const tally = new Array<number>(c.dict.length).fill(0)
      for (const code of c.codes) if (code >= 0) tally[code]++
      const order = tally.map((n, i) => [n, i] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1])
      const shown = order
        .slice(0, TOP_VALUES)
        .map(([n, i]) => `${clip(c.dict[i], CARD_CELL_CHARS)} (${count(n)})`)
      const more = c.dict.length - shown.length
      type += `: ${shown.join(', ')}${more > 0 ? `, +${count(more)} more` : ''}`
    }
    return head + type + (level.stats ? missing(c) : '')
  }
  if (c.texts.length === c.empty) return `${head}empty`
  const distinct = new Set(c.texts.filter((t) => t !== ''))
  let type = `text, ${count(distinct.size)} distinct`
  if (level.topValues) {
    const examples = [...distinct].slice(0, 2).map((t) => `"${clip(t, CARD_CELL_CHARS)}"`)
    type += `; e.g. ${examples.join(', ')}`
  }
  return head + type + (level.stats ? missing(c) : '')
}

function sampleRow(t: ParsedTable, r: number): string {
  return clip(toCsvLine(rowFields(t, r).map((f) => clip(f, CARD_CELL_CHARS))), CARD_ROW_CHARS)
}

/** One table's section of a card at a detail level. */
export function tableSection(t: ParsedTable, levelIndex: number): string {
  const level = LEVELS[Math.min(levelIndex, LEVELS.length - 1)]
  const shape = [
    `${DELIMITER_NAMES[t.delimiter] ?? 'comma'}-delimited`,
    t.header ? 'header row' : `no header row; columns named col_1…col_${t.columns.length}`,
  ]
  const lines = [
    `table "${t.id}": ${count(t.rowCount)} rows × ${count(t.columns.length)} columns (${shape.join(', ')})`,
  ]
  if (t.ragged > 0) {
    lines.push(
      `${count(t.ragged)} row${t.ragged === 1 ? '' : 's'} had a different number of fields (padded or trimmed)`,
    )
  }
  lines.push('columns:')
  const described = t.columns.slice(0, CARD_MAX_DESCRIBED_COLUMNS)
  for (const c of described) lines.push(describeColumn(c, level))
  const rest = t.columns.slice(CARD_MAX_DESCRIBED_COLUMNS)
  if (rest.length > 0) {
    lines.push(`- and ${count(rest.length)} more: ${rest.map((c) => c.name).join(', ')}`)
  }
  const n = Math.min(level.sample, t.rowCount)
  if (n > 0) {
    const head = toCsvLine(t.columns.map((c) => clip(c.name, CARD_CELL_CHARS)))
    const firstN = Math.min(n, t.rowCount)
    const lastStart = Math.max(firstN, t.rowCount - n)
    lines.push(`first ${firstN} row${firstN === 1 ? '' : 's'}:`, clip(head, CARD_ROW_CHARS))
    for (let r = 0; r < firstN; r++) lines.push(sampleRow(t, r))
    if (lastStart < t.rowCount) {
      const k = t.rowCount - lastStart
      lines.push(`last ${k} row${k === 1 ? '' : 's'}:`)
      for (let r = lastStart; r < t.rowCount; r++) lines.push(sampleRow(t, r))
    }
  }
  return lines.join('\n')
}

/** The least-degraded level at which a table's section fits the per-table
 *  budget (the last level if none does). */
function fittingLevel(t: ParsedTable): number {
  for (let i = 0; i < LEVELS.length; i++) {
    if (tableSection(t, i).length <= CARD_TABLE_BUDGET_CHARS) return i
  }
  return LEVELS.length - 1
}

/**
 * Card texts for a request, one per document (a workbook's sheets share one
 * card), in the order given. Each table starts at the level that fits its own
 * budget; while the total is over CARD_TOTAL_BUDGET_CHARS, every table steps
 * down one level together, so no single table is starved.
 */
export function buildCards(
  groups: readonly { docId: string; tables: readonly ParsedTable[] }[],
  mode: CardMode,
): { docId: string; text: string }[] {
  const levels = new Map<ParsedTable, number>()
  for (const g of groups) for (const t of g.tables) levels.set(t, fittingLevel(t))
  const render = () =>
    groups.map((g) => ({
      docId: g.docId,
      text: [NOTES[mode], ...g.tables.map((t) => tableSection(t, levels.get(t)!))].join('\n'),
    }))
  let cards = render()
  const total = () => cards.reduce((sum, c) => sum + c.text.length, 0)
  while (total() > CARD_TOTAL_BUDGET_CHARS) {
    let stepped = false
    for (const [t, l] of levels) {
      if (l < LEVELS.length - 1) {
        levels.set(t, l + 1)
        stepped = true
      }
    }
    if (!stepped) break
    cards = render()
  }
  // Still over at schema-only (many wide sheets): cut each card to an equal
  // share, so the budget holds whatever the workbook. The model can still ask
  // query_table about any column the card no longer names — an unknown column
  // comes back with the full column list.
  if (total() > CARD_TOTAL_BUDGET_CHARS) {
    const share = Math.floor(CARD_TOTAL_BUDGET_CHARS / cards.length) - CARD_CUT_NOTE.length - 1
    cards = cards.map((c) =>
      c.text.length > share + CARD_CUT_NOTE.length + 1
        ? { ...c, text: `${c.text.slice(0, share)}\n${CARD_CUT_NOTE}` }
        : c,
    )
  }
  return cards
}

const CARD_CUT_NOTE = '[card shortened to fit; some columns or sheets are not listed]'
