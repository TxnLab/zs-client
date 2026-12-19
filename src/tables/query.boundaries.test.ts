// Boundaries, caps and empty-value rules of query_table, pinned value by value.
// Each fixture puts a row exactly on the edge a comparison decides, so moving
// an edge (`<` for `<=`, a span one minute short) changes a count.

import { describe, expect, it } from 'vitest'

import {
  QUERY_DEFAULT_COLUMNS,
  QUERY_GROUP_LIMIT,
  QUERY_OUTPUT_CHARS,
  QUERY_ROW_DEFAULT,
  QUERY_ROW_LIMIT,
  queryTableToolDefinition,
  runQueryTable,
} from './query'
import { parseDocumentTables, XLSX_MIME, type ParsedTable } from './table'

const table = (text: string, name = 't.csv'): ParsedTable[] =>
  parseDocumentTables({ id: name, name, mime: 'text/csv', text })
const run = (args: unknown, ts: readonly ParsedTable[]) => runQueryTable(JSON.stringify(args), ts)
const lines = (args: unknown, ts: readonly ParsedTable[]) => run(args, ts).output.split('\n')

// r0 2026-08-01 00:00 · r1 2026-08-01 10:00 · r2 2026-08-31 23:59 (last minute
// of August) · r3 2026-12-15 · r4 2027-01-01 00:00 (first minute after 2026) ·
// r5 no date · r6 2026-12-31 23:59 (last minute of 2026). `s` is empty on r2.
const EDGES = table(
  [
    'd,kwh,s',
    '2026-08-01 00:00,4,a',
    '2026-08-01 10:00,1,b',
    '2026-08-31 23:59,5,',
    '2026-12-15 00:00,2,a',
    '2027-01-01 00:00,3,b',
    ',6,a',
    '2026-12-31 23:59,7,b',
  ].join('\n'),
)
const count = (where: unknown) => {
  const r = run({ where, aggregates: ['count'] }, EDGES)
  expect(r.ok, r.output).toBe(true)
  return r.output.split('\n')[3]
}
const d = (op: string, value: unknown) => count([{ column: 'd', op, value }])
const k = (op: string, value: unknown) => count([{ column: 'kwh', op, value }])

describe('date literal spans', () => {
  it('a year covers its last minute and not the next year’s first', () => {
    expect(d('=', '2026')).toBe('5')
    expect(d('=', 2026)).toBe('5')
    expect(d('<=', '2026')).toBe('5')
    expect(d('<', '2027')).toBe('5')
  })

  it('a month covers its last minute; January and December parse as months', () => {
    expect(d('=', '2026-12')).toBe('2')
    expect(d('=', '2026-01')).toBe('0')
    expect(d('>', '2026-08')).toBe('3')
    expect(d('!=', '2026-08')).toBe('3')
    expect(d('>=', '2026-08-31')).toBe('4')
    expect(run({ where: [{ column: 'd', op: '=', value: '2026-13' }] }, EDGES).ok).toBe(false)
  })

  it('a day covers its last minute; a midnight literal is one minute, not the day', () => {
    expect(d('between', ['2026-08-01', '2026-08-31'])).toBe('3')
    expect(d('=', '2026-08-01')).toBe('2')
    expect(d('=', '2026-08-01 00:00')).toBe('1')
  })

  it('between accepts equal and mixed-precision bounds', () => {
    expect(d('between', ['2026-08-01 10:00', '2026-08-01 10:00'])).toBe('1')
    expect(d('between', ['2026-08', '2026-08-15'])).toBe('2')
  })

  it('a row with no date never matches, even a bound below 1970', () => {
    expect(d('between', ['1960', '2030'])).toBe('6')
    expect(d('<', '2027')).toBe('5')
    expect(d('!=', '1999')).toBe('6')
  })
})

describe('number comparisons at the edge value', () => {
  it('each operator includes or excludes the equal value', () => {
    expect(k('>=', 4)).toBe('4')
    expect(k('>', 4)).toBe('3')
    expect(k('<', 4)).toBe('3')
    expect(k('<=', 4)).toBe('4')
    expect(k('between', [4, 4])).toBe('1')
  })
})

describe('empty values', () => {
  it('text != never matches an empty cell', () => {
    expect(count([{ column: 's', op: '!=', value: 'b' }])).toBe('3')
    expect(count([{ column: 's', op: 'in', value: ['a', ''] }])).toBe('3')
  })

  it('count_distinct skips empties in every column kind', () => {
    const l = lines(
      {
        aggregates: [
          { fn: 'count_distinct', column: 'kwh' },
          { fn: 'count_distinct', column: 'd' },
          { fn: 'count_distinct', column: 's' },
        ],
      },
      EDGES,
    )
    expect(l[2]).toBe('7,6,2')
  })

  it('empty groups sort last, whichever the direction', () => {
    expect(lines({ group_by: ['s'], aggregates: ['count'] }, EDGES).slice(3)).toEqual([
      'a,3',
      'b,3',
      '(empty),1',
    ])
    expect(
      lines({ group_by: [{ column: 'd', bucket: 'month' }], aggregates: ['count'] }, EDGES).slice(
        3,
      ),
    ).toEqual(['2026-08,3', '2026-12,2', '2027-01,1', '(empty),1'])
    const nums = table('k,v\n1,a\n,b\n3,c')
    expect(
      lines(
        { group_by: ['k'], aggregates: ['count'], order_by: [{ by: 'k', dir: 'desc' }] },
        nums,
      ).slice(3),
    ).toEqual(['3,1', '1,1', '(empty),1'])
    expect(lines({ select: ['k'], order_by: [{ by: 'k', dir: 'desc' }] }, nums).slice(2)).toEqual([
      '3',
      '1',
      '',
    ])
  })

  it('min/max over all-empty values print nothing', () => {
    const t = table('k,v\n,1\n,2\n1,3')
    expect(
      lines(
        { where: [{ column: 'v', op: '<', value: 3 }], aggregates: ['min(k)', 'max(k)'] },
        t,
      )[3],
    ).toBe(',')
  })

  it('an unreadable number is disclosed as unmatchable, and count(col) notes nothing', () => {
    const t = table(['v', ...Array.from({ length: 20 }, (_, i) => String(i)), 'oops'].join('\n'))
    expect(
      run({ where: [{ column: 'v', op: '>', value: 0 }], aggregates: ['count'] }, t).output,
    ).toContain("v: 1 row with no readable number can't match a condition on it")
    expect(run({ aggregates: ['count(v)'] }, t).output.split('\n')).toHaveLength(3)
  })
})

describe('min/max over dates', () => {
  it('prints times only for a datetime column, with the real minute', () => {
    expect(lines({ aggregates: ['min(d)', 'max(d)'] }, EDGES)[2]).toBe(
      '2026-08-01 00:00,2027-01-01 00:00',
    )
    expect(
      lines(
        { where: [{ column: 'd', op: '<=', value: '2026' }], aggregates: ['max(d)'] },
        EDGES,
      )[3],
    ).toBe('2026-12-31 23:59')
    expect(lines({ aggregates: ['min(d)'] }, table('d\n2026-08-02\n2026-08-01'))[2]).toBe(
      '2026-08-01',
    )
  })
})

describe('group order follows the calendar, not insertion', () => {
  it('months and quarters sort by date', () => {
    const t = table('d,v\n2026-09-01,1\n2026-07-01,2\n2025-08-01,3\n2026-08-01,4')
    expect(
      lines({ group_by: [{ column: 'd', bucket: 'month' }], aggregates: ['sum(v)'] }, t).slice(3),
    ).toEqual(['2025-08,3', '2026-07,2', '2026-08,4', '2026-09,1'])
    const q = table('d,v\n2026-04-10,1\n2026-03-10,2\n2025-12-01,3')
    expect(
      lines({ group_by: [{ column: 'd', bucket: 'quarter' }], aggregates: ['sum(v)'] }, q).slice(3),
    ).toEqual(['2025-Q4,3', '2026-Q1,2', '2026-Q2,1'])
  })
})

describe('sums', () => {
  it('Kahan compensation keeps small addends a plain sum would lose', () => {
    const text = [
      'v',
      '68719476736',
      ...Array.from({ length: 5000 }, () => '0.00002288818359375'),
    ].join('\n')
    expect(lines({ aggregates: ['sum(v)'] }, table(text))[2]).toBe('68719476736.1')
  })
})

describe('caps are the documented values', () => {
  it('pins the constants the tool description promises', () => {
    expect(QUERY_ROW_LIMIT).toBe(20)
    expect(QUERY_ROW_DEFAULT).toBe(10)
    expect(QUERY_GROUP_LIMIT).toBe(100)
    expect(QUERY_OUTPUT_CHARS).toBe(6000)
    expect(QUERY_DEFAULT_COLUMNS).toBe(12)
    expect(queryTableToolDefinition.parameters.properties.limit.description).toBe(
      'Row mode: at most 20 rows (default 10). Grouped: the top N groups after order_by.',
    )
  })

  it('row mode: 10 rows by default with a "showing" line, 20 with no lowered note, none on a small result', () => {
    const t = table(['v', ...Array.from({ length: 30 }, (_, i) => String(i))].join('\n'))
    const def = lines({}, t)
    expect(def[1]).toBe('showing 10 of 30 matched rows')
    expect(def.filter((l) => /^\d+$/.test(l))).toHaveLength(10)
    const twenty = lines({ limit: 20 }, t)
    expect(twenty.filter((l) => /^\d+$/.test(l))).toHaveLength(20)
    expect(twenty.some((l) => l.includes('lowered'))).toBe(false)
    const small = lines({}, table('v\n1\n2'))
    expect(small.some((l) => l.startsWith('showing'))).toBe(false)
    expect(lines({ limit: '3' }, t).filter((l) => /^\d+$/.test(l))).toHaveLength(3)
  })

  it('trims row mode to the largest listing that fits, one row at a time', () => {
    const head = Array.from({ length: 12 }, (_, i) => `c${i}`).join(',')
    const row = (r: number) =>
      Array.from({ length: 12 }, (_, i) => `${'x'.repeat(70)}${r}${i}`).join(',')
    const t = table([head, ...Array.from({ length: 20 }, (_, r) => row(r))].join('\n'), 'w.csv')
    const out = run({ limit: 20 }, t).output
    const kept = out.split('\n').filter((l) => l.startsWith('x')).length
    expect(out.endsWith(`[showing ${kept} of 20 rows — output size limit]`)).toBe(true)
    const rowLine = out.split('\n').find((l) => l.startsWith('x'))!
    expect(out.length).toBeLessThanOrEqual(QUERY_OUTPUT_CHARS)
    // One more row would not have fitted.
    expect(out.length + rowLine.length + 1).toBeGreaterThan(QUERY_OUTPUT_CHARS)
  })

  it('refuses an oversized grouped result with the grouped-mode advice', () => {
    const long = 'x'.repeat(59)
    const t = table(['k,v', ...Array.from({ length: 99 }, (_, i) => `${long}${i},1`)].join('\n'))
    const r = run(
      { group_by: ['k'], aggregates: ['sum(v)', 'avg(v)', 'min(v)', 'max(v)', 'count'] },
      t,
    )
    expect(r.output.endsWith('— request fewer groups or aggregates.')).toBe(true)
  })
})

describe('cell clipping', () => {
  it('clips a 70-char cell to 59 chars and an ellipsis, and leaves a 60-char cell whole', () => {
    const c70 = 'a'.repeat(70)
    const c60 = 'b'.repeat(60)
    const t = table(`k\n${c70}\n${c60}`)
    expect(lines({}, t).slice(2)).toEqual([`${'a'.repeat(59)}…`, c60])
    expect(lines({ group_by: ['k'], aggregates: ['count'] }, t).slice(3)).toEqual([
      `${'a'.repeat(59)}…,1`,
      `${c60},1`,
    ])
  })
})

describe('leniency', () => {
  const S = table('Sensor ID,kwh,name\nx,2,B\ny,1,a\nz,3,c')

  it('order_by defaults to ascending; text sorts case-insensitively', () => {
    expect(lines({ select: ['kwh'], order_by: ['kwh'] }, S).slice(2)).toEqual(['1', '2', '3'])
    expect(lines({ select: ['name'], order_by: ['name'] }, S).slice(2)).toEqual(['a', 'B', 'c'])
  })

  it('matches column and aggregate names ignoring case and spaces', () => {
    expect(
      run({ aggregates: ['sum(kwh)'], where: [{ column: 'sensorid', op: '=', value: 'x' }] }, S).ok,
    ).toBe(true)
    expect(
      lines(
        {
          group_by: ['Sensor ID'],
          aggregates: ['sum(kwh)'],
          order_by: [{ by: 'SUM( kwh )', dir: 'desc' }],
        },
        S,
      )[3],
    ).toBe('z,3')
  })

  it('suggests the closest column by edit distance', () => {
    expect(run({ aggregates: ['sum(kwg)'] }, S).output).toContain('Did you mean "kwh"?')
  })

  it('refuses an ambiguous loose table match; takes a workbook by file name when one sheet is routed', () => {
    // Ids differing only in case (assignTableIds would suffix one; a caller
    // that didn't must still get an error, not an arbitrary pick).
    const two = [...table('v\n1', 'A.csv'), ...table('v\n2', 'a.csv')]
    expect(run({ table: 'A.CSV', aggregates: ['count'] }, two).ok).toBe(false)
    const wb = parseDocumentTables({
      id: 'w',
      name: 'b.xlsx',
      mime: XLSX_MIME,
      text: '# Sheet: Only\nv\n5',
    })
    expect(lines({ table: 'b.xlsx', aggregates: ['sum(v)'] }, wb)[2]).toBe('5')
  })

  it('rejects an empty select and a non-object order_by entry', () => {
    expect(run({ select: [] }, S).output).toBe('Error: select names no columns.')
    expect(run({ order_by: [5] }, S).output).toBe(
      'Error: order_by[0] must be {"by": …, "dir": "asc" | "desc"}.',
    )
  })

  it('rejects a non-scalar text value', () => {
    expect(run({ where: [{ column: 'name', op: 'in', value: [{}] }] }, S).output).toBe(
      'Error: the value for "name" must be a string, number or boolean.',
    )
  })
})

describe('round-2 gaps', () => {
  it('prints pre-1970 datetimes with a real time (floor, not %), in values and the echo', () => {
    const pre = table('ts,v\n1969-12-30 23:30,1\n1969-12-31 10:00,2')
    const l = lines(
      {
        where: [{ column: 'ts', op: '<=', value: '1969-12-31 10:00' }],
        aggregates: ['min(ts)', 'max(ts)'],
      },
      pre,
    )
    expect(l[1]).toBe('where: ts <= 1969-12-31 10:00')
    expect(l[3]).toBe('1969-12-30 23:30,1969-12-31 10:00')
  })

  it('an exact-minute literal covers that minute only', () => {
    const t = table('d,v\n2026-08-01 00:00,1\n2026-08-01 00:01,2')
    expect(
      lines(
        { where: [{ column: 'd', op: '=', value: '2026-08-01 00:00' }], aggregates: ['count'] },
        t,
      )[3],
    ).toBe('1')
  })

  it('orders groups by a min/max aggregate', () => {
    expect(
      lines(
        { group_by: ['s'], aggregates: ['max(kwh)'], order_by: [{ by: 'max(kwh)', dir: 'desc' }] },
        EDGES,
      ).slice(3),
    ).toEqual(['b,7', 'a,6', '(empty),5'])
  })

  it('breaks an order_by tie by group label, ascending', () => {
    const tie = table('s,v\nb,1\na,1\nc,2\nb,3')
    expect(
      lines(
        { group_by: ['s'], aggregates: ['count'], order_by: [{ by: 'count', dir: 'desc' }] },
        tie,
      ).slice(3),
    ).toEqual(['b,2', 'a,1', 'c,1'])
    // Row mode keeps tied rows in source order.
    expect(lines({ select: ['s', 'v'], order_by: ['s'] }, tie).slice(2)).toEqual([
      'a,1',
      'b,1',
      'b,3',
      'c,2',
    ])
  })

  it('keeps multi-column groups apart even when a value holds a comma', () => {
    const g = table('a,b,v\n"x,y",z,1\nx,"y,z",2')
    expect(lines({ group_by: ['a', 'b'], aggregates: ['sum(v)'] }, g).slice(3)).toEqual([
      'x,"y,z",2',
      '"x,y",z,1',
    ])
  })

  it('a grouped query matching nothing prints the header and no rows', () => {
    const l = lines(
      { group_by: ['s'], aggregates: ['count'], where: [{ column: 's', op: '=', value: 'zz' }] },
      EDGES,
    )
    expect(l.at(-1)).toBe('s,count')
  })

  it('empty free-text cells count as empty', () => {
    const rows = ['note,v', ...Array.from({ length: 40 }, (_, i) => `note ${i},${i}`), ',99']
    const t = table(rows.join('\n'))
    expect(t[0].columns[0].kind).toBe('text')
    expect(
      lines({ where: [{ column: 'note', op: 'is_empty' }], aggregates: ['count'] }, t)[3],
    ).toBe('1')
    expect(lines({ aggregates: ['count(note)'] }, t)[2]).toBe('40')
  })

  it('notes an unmatchable column once, and never for a category column', () => {
    const t = table(
      ['v,c', ...Array.from({ length: 20 }, (_, i) => `${i},${i % 2 ? 'a' : ''}`), 'oops,a'].join(
        '\n',
      ),
    )
    const out = run(
      {
        where: [
          { column: 'v', op: '>=', value: 0 },
          { column: 'v', op: '<=', value: 100 },
          { column: 'c', op: '=', value: 'a' },
        ],
        aggregates: ['count'],
      },
      t,
    ).output
    expect(out.split('\n').filter((l) => l.startsWith('v:'))).toHaveLength(1)
    expect(out).not.toContain('c:')
  })

  it('the trim note counts the rows asked for, and a lone over-wide row still returns ok', () => {
    const head = Array.from({ length: 12 }, (_, i) => `c${i}`).join(',')
    const row = (r: number) =>
      Array.from({ length: 12 }, (_, i) => `${'x'.repeat(70)}${r}${i}`).join(',')
    const t = table([head, ...Array.from({ length: 30 }, (_, r) => row(r))].join('\n'))
    expect(run({ limit: 20 }, t).output).toMatch(/\[showing \d+ of 20 rows — output size limit\]$/)
    const cols = 120
    const wideHead = Array.from({ length: cols }, (_, i) => `c${i}`).join(',')
    const wideRow = Array.from({ length: cols }, () => 'z'.repeat(60)).join(',')
    const w = table(`${wideHead}\n${wideRow}`)
    const r = run({ select: Array.from({ length: cols }, (_, i) => `c${i}`) }, w)
    expect(r.ok).toBe(true)
    expect(r.output.endsWith('[showing 0 of 1 rows — output size limit]')).toBe(true)
  })

  it('an output of exactly the cap is kept whole, and so is an error of exactly the cap', () => {
    const t = table('s,v\na,1')
    const base = run(
      { where: [{ column: 's', op: '=', value: '' }], aggregates: ['count'] },
      t,
    ).output
    const pad = 'p'.repeat(QUERY_OUTPUT_CHARS - base.length)
    const exact = run({ where: [{ column: 's', op: '=', value: pad }], aggregates: ['count'] }, t)
    expect(exact.output.length).toBe(QUERY_OUTPUT_CHARS)
    expect(exact.ok).toBe(true)
    const errBase = run(
      { table: '', aggregates: ['count'], where: [{ column: 'nope', op: '=', value: 1 }] },
      t,
    ).output
    const name = 'n'.repeat(QUERY_OUTPUT_CHARS - errBase.length + 'nope'.length)
    const err = run(
      { aggregates: ['count'], where: [{ column: name, op: '=', value: 1 }] },
      t,
    ).output
    expect(err.length).toBe(QUERY_OUTPUT_CHARS)
    expect(err.endsWith('…')).toBe(false)
  })

  it('literal normalisation: other decimal style, trimmed text, SUM shorthand, trimmed table id', () => {
    const comma = table('k;v\na;1,5\nb;2,5')
    expect(
      lines({ where: [{ column: 'v', op: '=', value: '1.5' }], aggregates: ['count'] }, comma)[3],
    ).toBe('1')
    expect(count([{ column: 's', op: '=', value: ' a ' }])).toBe('3')
    expect(run({ aggregates: ['SUM(kwh)'] }, EDGES).output.split('\n')[1]).toBe('sum(kwh)')
    expect(run({ table: ' t.csv ', aggregates: ['count'] }, EDGES).ok).toBe(true)
  })

  it('between takes exactly two bounds', () => {
    expect(
      run({ where: [{ column: 'kwh', op: 'between', value: [1, 2, 3] }] }, EDGES).output,
    ).toContain('between needs')
  })

  it('year 1000 is a year literal', () => {
    const t = table('d,v\n1000-06-01,1\n2026-01-01,2')
    const l = lines({ where: [{ column: 'd', op: '=', value: '1000' }], aggregates: ['count'] }, t)
    expect(l[1]).toBe('where: d = 1000')
    expect(l[3]).toBe('1')
  })

  it('count_distinct treats a date and its midnight as one value', () => {
    const t = table('d\n2026-08-01\n2026-08-01 00:00\n2026-08-02')
    expect(lines({ aggregates: [{ fn: 'count_distinct', column: 'd' }] }, t)[2]).toBe('2')
  })

  it('hints: a close name is suggested, a distant one is not; synonyms ignore case', () => {
    expect(run({ aggregates: ['sum(kwhh)'] }, EDGES).output).toContain('Did you mean "kwh"?')
    expect(run({ aggregates: ['sum(wxyz)'] }, EDGES).output).not.toContain('Did you mean')
    expect(run({ Filter: [] }, EDGES).output).toContain('Did you mean "where"?')
  })

  it('message-specific validation', () => {
    expect(run({ where: [{ column: '  ', op: '=', value: 1 }] }, EDGES).output).toContain(
      'needs a "column"',
    )
    expect(runQueryTable('  ', EDGES).output).toBe(
      'Error: the arguments are empty; pass at least {"table": …}.',
    )
    expect(
      run({ where: [{ column: 's', op: 'between', value: ['a', 'b'] }] }, EDGES).output,
    ).toContain('needs a number or date column')
    expect(run({ where: [{ column: 'd', op: '=', value: 2026.5 }] }, EDGES).output).toContain(
      'is a date column',
    )
  })

  it('a table of exactly the default column count has no "first N columns" note', () => {
    const head = Array.from({ length: QUERY_DEFAULT_COLUMNS }, (_, i) => `c${i}`).join(',')
    const row = Array.from({ length: QUERY_DEFAULT_COLUMNS }, (_, i) => String(i)).join(',')
    expect(run({}, table(`${head}\n${row}`)).output).not.toContain('showing the first')
  })
})

describe('round-3 gaps', () => {
  it('hints by substring and by edit distance up to 3', () => {
    const t = table('amount,energy_kwh\n1,2')
    expect(run({ aggregates: ['sum(amt)'] }, t).output).toContain('Did you mean "amount"?')
    expect(run({ aggregates: ['sum(kwh)'] }, t).output).toContain('Did you mean "energy_kwh"?')
  })

  it('every field synonym hints its own target', () => {
    const want: Record<string, string> = {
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
    for (const [k, v] of Object.entries(want)) {
      expect(run({ [k]: [] }, EDGES).output).toContain(`Did you mean "${v}"?`)
    }
  })

  it('rejects an infinite number literal', () => {
    const r = runQueryTable(
      '{"where":[{"column":"kwh","op":"<","value":1e999}],"aggregates":["count"]}',
      EDGES,
    )
    expect(r.ok).toBe(false)
    expect(r.output).toMatch(/is not a number/)
  })

  it('row trimming keeps the most rows that fit, one at a time, and keeps an exact-cap output', () => {
    const head = Array.from({ length: 12 }, (_, i) => `c${i}`).join(',')
    const row = (r: number) =>
      Array.from({ length: 12 }, (_, i) => `${'x'.repeat(70)}${r}${i}`).join(',')
    const t = table([head, ...Array.from({ length: 30 }, (_, r) => row(r))].join('\n'))
    const kept = (out: string) => out.split('\n').filter((l) => l.startsWith('x')).length
    // Trimming from 19 or from 20 must land on the same count: a step of two
    // would land on different parities.
    const k20 = kept(run({ limit: 20 }, t).output)
    const k19 = kept(run({ limit: 19 }, t).output)
    expect(k19).toBe(k20)
    // Pad the where-echo until the trimmed listing is exactly the cap.
    const probe = run({ limit: 20, where: [{ column: 'c0', op: '!=', value: 'p' }] }, t).output
    const pad = 'p'.repeat(1 + QUERY_OUTPUT_CHARS - probe.length)
    const exact = run({ limit: 20, where: [{ column: 'c0', op: '!=', value: pad }] }, t)
    expect(exact.output.length).toBe(QUERY_OUTPUT_CHARS)
    expect(kept(exact.output)).toBe(kept(probe))
  })
})

describe('browser-test fixes', () => {
  it('is_empty / not_empty conditions carry no "can\'t match" note; other conditions on the column still do', () => {
    const empty = run(
      { where: [{ column: 'kwh', op: 'is_empty' }], aggregates: ['count'] },
      table('kwh,s\n1,a\n,b'),
    )
    expect(empty.output).not.toContain("can't match")
    const mixed = run(
      {
        where: [
          { column: 'kwh', op: 'not_empty' },
          { column: 'kwh', op: '>', value: 0 },
        ],
        aggregates: ['count'],
      },
      table('kwh,s\n1,a\n,b'),
    )
    expect(mixed.output).toContain(
      "kwh: 1 row with no readable number can't match a condition on it",
    )
  })
})
