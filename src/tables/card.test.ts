import { describe, expect, it } from 'vitest'

import {
  buildCards,
  CARD_MAX_DESCRIBED_COLUMNS,
  CARD_TABLE_BUDGET_CHARS,
  CARD_TOTAL_BUDGET_CHARS,
  TABLE_CARD_NOTE_PROFILE,
  TABLE_CARD_NOTE_TOOL,
  TABLE_CARD_NOTE_WHOLE,
  tableSection,
} from './card'
import { parseDocumentTables, XLSX_MIME, type ParsedTable } from './table'

const table = (text: string, name = 'sensors.csv', mime = 'text/csv'): ParsedTable[] =>
  parseDocumentTables({ id: name, name, mime, text })

const SENSORS = [
  'timestamp,sensor,energy_kwh,status',
  '2026-08-01 00:00,plug_1,1.5,ok',
  '2026-08-01 00:00,plug_2,,ok',
  '2026-08-02 00:00,plug_1,2.25,ok',
  '2026-08-02 00:00,plug_2,0,offline',
  '2026-08-03 00:00,plug_1,3,ok',
  '2026-08-03 00:00,plug_2,4.75,ok',
  '2026-08-04 00:00,plug_1,1,ok',
].join('\n')

describe('tableSection', () => {
  it('profiles every column and shows the first and last rows', () => {
    expect(tableSection(table(SENSORS)[0], 0)).toBe(
      [
        'table "sensors.csv": 7 rows × 4 columns (comma-delimited, header row)',
        'columns:',
        '- timestamp — datetime, wall-clock (no offset); 2026-08-01 00:00 → 2026-08-04 00:00',
        '- sensor — category, 2 values: plug_1 (4), plug_2 (3)',
        '- energy_kwh — number; min 0, max 4.75; 1 empty',
        '- status — category, 2 values: ok (6), offline (1)',
        'first 3 rows:',
        'timestamp,sensor,energy_kwh,status',
        '2026-08-01 00:00,plug_1,1.5,ok',
        '2026-08-01 00:00,plug_2,,ok',
        '2026-08-02 00:00,plug_1,2.25,ok',
        'last 3 rows:',
        '2026-08-03 00:00,plug_1,3,ok',
        '2026-08-03 00:00,plug_2,4.75,ok',
        '2026-08-04 00:00,plug_1,1,ok',
      ].join('\n'),
    )
  })

  it('never repeats a row between the first and last samples', () => {
    const s = tableSection(table('a,b\nx,1\ny,2\nz,3\nw,4')[0], 0)
    expect(s).toContain('first 3 rows:\na,b\nx,1\ny,2\nz,3\nlast 1 row:\nw,4')
  })

  it('states offsets, assumed date order, decimal comma, percent and missing header', () => {
    const offsets = tableSection(
      table('t,v\n2026-08-31T23:45-07:00,1\n2026-09-01T00:15+09:00,2')[0],
      0,
    )
    expect(offsets).toContain(
      'datetime with UTC offsets (not converted; bucketed by the date as written)',
    )
    expect(offsets).toContain('2026-08-31 23:45 → 2026-09-01 00:15')
    expect(tableSection(table('d,v\n08/09/2026,1\n09/10/2026,2')[0], 0)).toContain(
      '- d — date; month/day order assumed',
    )
    expect(tableSection(table('d;v\nx;1,5\ny;2,5')[0], 0)).toContain(
      '- v — number decimal comma; min 1.5, max 2.5',
    )
    expect(tableSection(table('k,p\na,12%\nb,8%')[0], 0)).toContain('- p — number (%)')
    expect(tableSection(table('1,2\n3,4')[0], 0)).toContain(
      'no header row; columns named col_1…col_2',
    )
  })

  it('reports ragged rows and unreadable cells', () => {
    const rows = ['d,v', ...Array.from({ length: 30 }, (_, i) => `x${i},${i}`)]
    rows[3] = 'x2,oops'
    rows.push('extra,1,2')
    const s = tableSection(table(rows.join('\n'))[0], 0)
    expect(s).toContain('1 row had a different number of fields (padded or trimmed)')
    expect(s).toContain('1 unreadable (ignored in queries)')
  })

  it('lists columns past the described limit by name only', () => {
    const n = CARD_MAX_DESCRIBED_COLUMNS + 3
    const head = Array.from({ length: n }, (_, i) => `c${i}`).join(',')
    const row = Array.from({ length: n }, (_, i) => String(i)).join(',')
    const s = tableSection(table(`${head}\n${row}`)[0], 0)
    expect(s).toContain(`- and 3 more: c${n - 3}, c${n - 2}, c${n - 1}`)
    expect(s).not.toContain(`- c${n - 1} —`)
  })

  it('sheds detail level by level', () => {
    const t = table(SENSORS)[0]
    expect(tableSection(t, 1)).toContain('first 2 rows:')
    expect(tableSection(t, 2)).toContain('first 1 row:')
    expect(tableSection(t, 3)).not.toContain('plug_1 (4)')
    const schema = tableSection(t, 4)
    expect(schema).not.toContain('first')
    expect(schema).toContain('- energy_kwh — number\n')
    expect(schema).not.toContain('min')
  })
})

describe('buildCards', () => {
  it('leads with the mode note', () => {
    const groups = [{ docId: 'd', tables: table(SENSORS) }]
    expect(buildCards(groups, 'tool')[0].text.startsWith(`${TABLE_CARD_NOTE_TOOL}\ntable "`)).toBe(
      true,
    )
    expect(buildCards(groups, 'whole')[0].text.startsWith(TABLE_CARD_NOTE_WHOLE)).toBe(true)
    expect(buildCards(groups, 'profile')[0].text.startsWith(TABLE_CARD_NOTE_PROFILE)).toBe(true)
  })

  it('puts a workbook’s sheets in one card', () => {
    const tables = table('# Sheet: A\nx,y\n1,2\n\n# Sheet: B\nx,y\n3,4', 'book.xlsx', XLSX_MIME)
    const [card] = buildCards([{ docId: 'b', tables }], 'tool')
    expect(card.docId).toBe('b')
    expect(card.text).toContain('table "book.xlsx [A]"')
    expect(card.text).toContain('table "book.xlsx [B]"')
  })

  it('degrades a table to its own budget', () => {
    const wide = 'x'.repeat(39)
    const head = Array.from({ length: 30 }, (_, i) => `column_name_${i}`).join(',')
    const rows = Array.from({ length: 10 }, (_, r) =>
      Array.from({ length: 30 }, (_, i) => `${wide}${r}${i}`).join(','),
    )
    const tables = table([head, ...rows].join('\n'))
    expect(tableSection(tables[0], 0).length).toBeGreaterThan(CARD_TABLE_BUDGET_CHARS)
    const [card] = buildCards([{ docId: 'w', tables }], 'tool')
    expect(card.text.length).toBeLessThanOrEqual(
      CARD_TABLE_BUDGET_CHARS + TABLE_CARD_NOTE_TOOL.length + 1,
    )
  })

  it('steps every table down together until the total fits', () => {
    const cols = Array.from({ length: 12 }, (_, i) => `measurement_${i}`)
    const rows = Array.from({ length: 50 }, (_, r) =>
      cols.map((_, i) => `category_value_${(r * 7 + i) % 15}_padding_text`).join(','),
    )
    const text = [cols.join(','), ...rows].join('\n')
    const groups = Array.from({ length: 6 }, (_, i) => ({
      docId: `d${i}`,
      tables: table(text, `t${i}.csv`),
    }))
    const oneAlone = buildCards([groups[0]], 'tool')[0].text
    const cards = buildCards(groups, 'tool')
    const total = cards.reduce((s, c) => s + c.text.length, 0)
    expect(oneAlone.length * 6).toBeGreaterThan(CARD_TOTAL_BUDGET_CHARS)
    expect(total).toBeLessThanOrEqual(CARD_TOTAL_BUDGET_CHARS)
    // Uniform: every card degraded to the same size.
    expect(new Set(cards.map((c) => c.text.length)).size).toBe(1)
  })
})

describe('review fixes: card', () => {
  it('prints 13-digit min/max exactly', () => {
    expect(tableSection(table('ts,v\n1724371200001,1\n1724371200003,2')[0], 0)).toContain(
      '- ts — number; min 1724371200001, max 1724371200003',
    )
  })

  it('holds the total budget even when every table is at schema-only', () => {
    const head = Array.from({ length: 40 }, (_, i) => `a_rather_long_column_name_${i}`).join(',')
    const text = `${head}\n${Array.from({ length: 40 }, (_, i) => i).join(',')}`
    const groups = Array.from({ length: 12 }, (_, i) => ({
      docId: `d${i}`,
      tables: table(text, `t${i}.csv`),
    }))
    const cards = buildCards(groups, 'tool')
    expect(cards.reduce((s, c) => s + c.text.length, 0)).toBeLessThanOrEqual(
      CARD_TOTAL_BUDGET_CHARS,
    )
    expect(cards[0].text).toMatch(
      /\[card shortened to fit; some columns or sheets are not listed\]$/,
    )
  })
})
