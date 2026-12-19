import { describe, expect, it } from 'vitest'

import {
  QUERY_GROUP_LIMIT,
  QUERY_OUTPUT_CHARS,
  QUERY_ROW_LIMIT,
  queryTableToolDefinition,
  runQueryTable,
} from './query'
import { assignTableIds, parseDocumentTables, XLSX_MIME, type ParsedTable } from './table'

const SENSORS = [
  'timestamp,sensor,kwh,status,note',
  '2026-07-31 23:59,plug_1,100,ok,late july',
  '2026-08-01 00:00,plug_1,1.5,ok,a',
  '2026-08-01 00:00,plug_2,2.5,ok,b',
  '2026-08-15 12:00,plug_1,,offline,c',
  '2026-08-31 23:45,plug_2,4,ok,d',
  '2026-09-01 00:00,plug_1,200,ok,e',
  '2026-09-02 00:00,Plug_3,0.1,reset,f',
  '2026-09-03 00:00,plug_3,0.2,ok,g',
].join('\n')

const tables: ParsedTable[] = parseDocumentTables({
  id: 'd',
  name: 'sensors.csv',
  mime: 'text/csv',
  text: SENSORS,
})

const q = (args: unknown, ts: readonly ParsedTable[] = tables) =>
  runQueryTable(typeof args === 'string' ? args : JSON.stringify(args), ts)
const out = (args: unknown, ts?: readonly ParsedTable[]) => q(args, ts).output
const body = (args: unknown) => out(args).split('\n')

describe('aggregates', () => {
  it('sums a month with a date-only between that covers the whole last day', () => {
    const r = q({
      table: 'sensors.csv',
      where: [{ column: 'timestamp', op: 'between', value: ['2026-08-01', '2026-08-31'] }],
      aggregates: [{ fn: 'sum', column: 'kwh' }, { fn: 'count' }],
    })
    expect(r.ok).toBe(true)
    expect(r.output).toBe(
      [
        'table "sensors.csv" — 4 of 8 rows matched',
        'where: timestamp between 2026-08-01 and 2026-08-31',
        'sum(kwh),count',
        '8,4',
        'kwh: 1 matched row had no readable value and was skipped by sum(kwh)',
      ].join('\n'),
    )
  })

  it('treats YYYY-MM and YYYY as whole periods for every comparison', () => {
    const sum = (op: string, value: unknown) =>
      body({ where: [{ column: 'timestamp', op, value }], aggregates: ['sum(kwh)'] })[3]
    expect(sum('=', '2026-08')).toBe('8')
    expect(sum('!=', '2026-08')).toBe('300.3')
    expect(sum('<', '2026-08')).toBe('100')
    expect(sum('<=', '2026-08')).toBe('108')
    expect(sum('>', '2026-08')).toBe('200.3')
    expect(sum('>=', '2026-08')).toBe('208.3')
    expect(sum('=', 2026)).toBe('308.3')
    expect(sum('in', ['2026-07', '2026-09-01'])).toBe('300')
    expect(sum('=', '2026-08-31 23:45')).toBe('4')
  })

  it('computes avg, min, max and count_distinct', () => {
    const lines = body({
      aggregates: [
        { fn: 'avg', column: 'kwh' },
        { fn: 'min', column: 'kwh' },
        { fn: 'max', column: 'timestamp' },
        { fn: 'count_distinct', column: 'sensor' },
        { fn: 'count', column: 'kwh' },
      ],
    })
    expect(lines[1]).toBe('avg(kwh),min(kwh),max(timestamp),count_distinct(sensor),count(kwh)')
    expect(lines[2]).toBe('44.0428571429,0.1,2026-09-03 00:00,4,7')
  })

  it('answers an aggregate over zero matched rows', () => {
    const lines = body({
      where: [{ column: 'sensor', op: '=', value: 'nope' }],
      aggregates: ['sum(kwh)', 'avg(kwh)', 'count'],
    })
    expect(lines[0]).toBe('table "sensors.csv" — 0 of 8 rows matched')
    expect(lines[3]).toBe('0,,0')
  })

  it('sums cents without float noise', () => {
    const text = ['v', ...Array.from({ length: 1000 }, () => '0.1')].join('\n')
    const t = parseDocumentTables({ id: 'c', name: 'c.csv', mime: 'text/csv', text })
    expect(out({ aggregates: ['sum(v)'] }, t).split('\n')[2]).toBe('100')
  })
})

describe('group_by', () => {
  it('groups by category, sorted by key, with empty groups last', () => {
    expect(body({ group_by: ['status'], aggregates: ['count'] }).slice(1)).toEqual([
      'group_by: status',
      'status,count',
      'offline,1',
      'ok,6',
      'reset,1',
    ])
  })

  it('buckets dates by day, month, quarter and year as written', () => {
    const g = (bucket: string) =>
      body({ group_by: [{ column: 'timestamp', bucket }], aggregates: ['sum(kwh)'] })
        .slice(3)
        .filter((l) => !l.startsWith('kwh:'))
    expect(g('month')).toEqual(['2026-07,100', '2026-08,8', '2026-09,200.3'])
    expect(g('quarter')).toEqual(['2026-Q3,308.3'])
    expect(g('year')).toEqual(['2026,308.3'])
    expect(g('day')[0]).toBe('2026-07-31,100')
    // No bucket on a date column means day.
    expect(body({ group_by: ['timestamp'], aggregates: ['count'] })[1]).toBe(
      'group_by: timestamp by day',
    )
  })

  it('groups by several columns and by numbers', () => {
    const lines = body({
      where: [{ column: 'timestamp', op: '=', value: '2026-08' }],
      group_by: ['sensor', { column: 'timestamp', bucket: 'month' }],
      aggregates: ['sum(kwh)'],
    })
    expect(lines.slice(3, 6)).toEqual([
      'sensor,timestamp,sum(kwh)',
      'plug_1,2026-08,1.5',
      'plug_2,2026-08,6.5',
    ])
    expect(body({ group_by: ['kwh'], aggregates: ['count'] }).at(-1)).toBe('(empty),1')
  })

  it('orders groups by an aggregate and limits to the top N', () => {
    const lines = body({
      group_by: ['sensor'],
      aggregates: ['sum(kwh)'],
      order_by: [{ by: 'sum(kwh)', dir: 'desc' }],
      limit: 2,
    })
    expect(lines.slice(2)).toEqual([
      'showing 2 of 4 groups',
      'sensor,sum(kwh)',
      'plug_1,301.5',
      'plug_2,6.5',
      'kwh: 1 matched row had no readable value and was skipped by sum(kwh)',
    ])
  })

  it('refuses more than the group limit instead of returning a partial list', () => {
    const text = [
      'k,v',
      ...Array.from({ length: QUERY_GROUP_LIMIT + 1 }, (_, i) => `k${i},1`),
    ].join('\n')
    const t = parseDocumentTables({ id: 'g', name: 'g.csv', mime: 'text/csv', text })
    const r = q({ group_by: ['k'], aggregates: ['count'] }, t)
    expect(r.ok).toBe(false)
    expect(r.output).toBe(
      `Error: ${QUERY_GROUP_LIMIT + 1} groups exceed the ${QUERY_GROUP_LIMIT}-group limit — use a coarser bucket, add a filter, or order_by with a limit.`,
    )
    expect(q({ group_by: ['k'], aggregates: ['count'], limit: QUERY_GROUP_LIMIT }, t).ok).toBe(true)
  })

  it('refuses a grouped result over the output size limit', () => {
    const long = 'x'.repeat(59)
    const text = ['k,v', ...Array.from({ length: 99 }, (_, i) => `${long}${i},1`)].join('\n')
    const t = parseDocumentTables({ id: 's', name: 's.csv', mime: 'text/csv', text })
    const r = q(
      { group_by: ['k'], aggregates: ['sum(v)', 'avg(v)', 'min(v)', 'max(v)', 'count'] },
      t,
    )
    expect(r.ok).toBe(false)
    expect(r.output).toMatch(
      /^Error: the result is [\d,]+ characters, over the 6,000-character limit/,
    )
  })
})

describe('conditions', () => {
  it('matches category text case-insensitively and never matches empties except is_empty', () => {
    const count = (where: unknown) => body({ where, aggregates: ['count'] })[3]
    expect(count([{ column: 'sensor', op: '=', value: 'PLUG_3' }])).toBe('2')
    expect(count([{ column: 'sensor', op: 'in', value: ['plug_2', 'plug_3'] }])).toBe('4')
    expect(count([{ column: 'note', op: 'contains', value: 'JULY' }])).toBe('1')
    expect(count([{ column: 'kwh', op: '!=', value: 1.5 }])).toBe('6')
    expect(count([{ column: 'kwh', op: 'is_empty' }])).toBe('1')
    expect(count([{ column: 'kwh', op: 'not_empty' }])).toBe('7')
    expect(count([{ column: 'kwh', op: 'between', value: ['1', 4] }])).toBe('3')
    expect(count([{ column: 'kwh', op: 'in', value: [4, '0.1'] }])).toBe('2')
    expect(count([{ column: 'kwh', op: '>', value: 50 }])).toBe('2')
    expect(count([{ column: 'kwh', op: '<=', value: 1.5 }])).toBe('3')
    // All conditions must hold.
    expect(
      count([
        { column: 'sensor', op: '=', value: 'plug_1' },
        { column: 'kwh', op: '<', value: 50 },
      ]),
    ).toBe('1')
    // One object without the array is accepted.
    expect(count({ column: 'status', op: '=', value: 'reset' })).toBe('1')
  })

  it('discloses rows a condition could never match', () => {
    const r = out({ where: [{ column: 'kwh', op: '>', value: 0 }], aggregates: ['count'] })
    expect(r).toContain("kwh: 1 row with no readable number can't match a condition on it")
  })
})

describe('row mode', () => {
  it('lists rows ordered and limited, from the raw text', () => {
    expect(
      body({ select: ['timestamp', 'kwh'], order_by: [{ by: 'kwh', dir: 'desc' }], limit: 3 }),
    ).toEqual([
      'table "sensors.csv" — 8 of 8 rows matched',
      'showing 3 of 8 matched rows',
      'timestamp,kwh',
      '2026-09-01 00:00,200',
      '2026-07-31 23:59,100',
      '2026-08-31 23:45,4',
    ])
  })

  it('sorts empties last in either direction and defaults to 10 rows', () => {
    const asc = body({ select: ['kwh'], order_by: ['kwh'] })
    expect(asc.at(-1)).toBe('')
    expect(asc.length).toBe(2 + 8)
  })

  it('clamps the limit to the row maximum and says so', () => {
    const text = ['v', ...Array.from({ length: 30 }, (_, i) => String(i))].join('\n')
    const t = parseDocumentTables({ id: 'r', name: 'r.csv', mime: 'text/csv', text })
    const lines = out({ limit: 25 }, t).split('\n')
    expect(lines.filter((l) => /^\d+$/.test(l))).toHaveLength(QUERY_ROW_LIMIT)
    expect(lines.at(-1)).toBe(`limit 25 was lowered to the ${QUERY_ROW_LIMIT}-row maximum`)
  })

  it('drops tail rows to fit the output limit and says so', () => {
    // 12 columns of clipped 60-char cells: ~730 chars a row, so 20 rows can't fit.
    const head = Array.from({ length: 12 }, (_, i) => `c${i}`).join(',')
    const row = (r: number) =>
      Array.from({ length: 12 }, (_, i) => `${'x'.repeat(70)}${r}${i}`).join(',')
    const text = [head, ...Array.from({ length: 20 }, (_, r) => row(r))].join('\n')
    const t = parseDocumentTables({ id: 'w', name: 'w.csv', mime: 'text/csv', text })
    const r = out({ limit: 20 }, t)
    expect(r.length).toBeLessThanOrEqual(QUERY_OUTPUT_CHARS)
    expect(r).toMatch(/\[showing \d+ of 20 rows — output size limit\]$/)
  })

  it('shows the first columns by default on a wide table', () => {
    const head = Array.from({ length: 15 }, (_, i) => `c${i}`).join(',')
    const row = Array.from({ length: 15 }, (_, i) => String(i)).join(',')
    const t = parseDocumentTables({
      id: 'x',
      name: 'x.csv',
      mime: 'text/csv',
      text: `${head}\n${row}`,
    })
    expect(out({}, t)).toContain(
      'showing the first 12 of 15 columns; name the ones you need in select',
    )
  })
})

describe('table resolution', () => {
  const book = assignTableIds([
    ...parseDocumentTables({
      id: 'b',
      name: 'book.xlsx',
      mime: XLSX_MIME,
      text: '# Sheet: A\nx,y\n1,2\n\n# Sheet: B\nx,y\n3,4',
    }),
    ...tables,
  ])

  it('matches the id exactly, then loosely, then by file name when unambiguous', () => {
    expect(out({ table: 'book.xlsx [B]', aggregates: ['sum(x)'] }, book).split('\n')[2]).toBe('3')
    expect(q({ table: 'BOOK.XLSX [a]', aggregates: ['sum(x)'] }, book).ok).toBe(true)
    expect(q({ table: 'Sensors.csv', aggregates: ['count'] }, book).ok).toBe(true)
    expect(out({ table: 'book.xlsx' }, book)).toBe(
      'Error: unknown table "book.xlsx". Tables: "book.xlsx [A]", "book.xlsx [B]", "sensors.csv".',
    )
  })

  it('uses the only table when none is named, and requires one otherwise', () => {
    expect(q({ aggregates: ['count'] }).ok).toBe(true)
    expect(out({ aggregates: ['count'] }, book)).toMatch(/^Error: "table" is required\. Tables: /)
    expect(out({ aggregates: ['count'] }, [])).toBe(
      'Error: no queryable table is attached to this conversation any more.',
    )
  })
})

describe('validation errors name the fix', () => {
  it.each([
    ['', 'Error: the arguments are empty; pass at least {"table": …}.'],
    ['{nope', 'Error: the arguments are not valid JSON.'],
    ['[]', 'Error: the arguments must be a JSON object.'],
    [
      { filters: [] },
      'Error: unknown field "filters". Fields: table, where, group_by, aggregates, select, order_by, limit. Did you mean "where"?',
    ],
    [
      { aggregates: [{ fn: 'sum', column: 'kw' }] },
      'Error: unknown column "kw" in "sensors.csv". Columns: timestamp, sensor, kwh, status, note. Did you mean "kwh"?',
    ],
    [
      { aggregates: [{ fn: 'sum', column: 'sensor' }] },
      'Error: sum needs a number column; "sensor" is a category column — use count or count_distinct?',
    ],
    [
      { aggregates: [{ fn: 'max', column: 'note' }] },
      'Error: max needs a number or date column; "note" is a category column.',
    ],
    [
      { aggregates: [{ fn: 'median', column: 'kwh' }] },
      'Error: aggregates[0] has fn "median"; use one of sum, avg, min, max, count, count_distinct.',
    ],
    [
      { aggregates: [{ fn: 'sum', col: 'kwh' }] },
      'Error: aggregates[0] has an unknown field "col"; use fn and column.',
    ],
    [
      { group_by: [{ column: 'sensor', bucket: 'month' }] },
      'Error: group_by[0]: bucket applies to date columns only; "sensor" is a category column.',
    ],
    [
      { group_by: [{ column: 'timestamp', bucket: 'week' }] },
      'Error: group_by[0] has bucket "week"; use one of day, month, quarter, year.',
    ],
    [
      { where: [{ column: 'kwh', op: '~', value: 1 }] },
      'Error: where[0] has op "~"; use one of =, !=, <, <=, >, >=, between, in, contains, is_empty, not_empty.',
    ],
    [{ where: [{ column: 'kwh', op: '>' }] }, 'Error: where[0] (>) needs a "value".'],
    [
      { where: [{ column: 'kwh', op: 'between', value: [1] }] },
      'Error: where[0]: between needs "value": [low, high] (both inclusive).',
    ],
    [
      { where: [{ column: 'kwh', op: 'between', value: [5, 1] }] },
      "Error: where[0]: between's low bound 5 is above its high bound 1.",
    ],
    [
      { where: [{ column: 'timestamp', op: 'between', value: ['2026-09-01', '2026-08-01'] }] },
      "Error: where[0]: between's low bound 2026-09-01 is after its high bound 2026-08-01.",
    ],
    [
      { where: [{ column: 'kwh', op: 'in', value: [] }] },
      'Error: where[0]: in needs "value": an array of one or more values.',
    ],
    [
      { where: [{ column: 'kwh', op: '=', value: [1, 2] }] },
      'Error: where[0]: "value" for = must be a single value, not a list.',
    ],
    [
      { where: [{ column: 'kwh', op: '=', value: 'lots' }] },
      'Error: "kwh" is a number column; "lots" is not a number.',
    ],
    [
      { where: [{ column: 'kwh', op: 'contains', value: '1' }] },
      'Error: contains needs a text or category column; "kwh" holds numbers.',
    ],
    [
      { where: [{ column: 'timestamp', op: 'contains', value: '1' }] },
      'Error: contains needs a text or category column; "timestamp" holds dates.',
    ],
    [
      { where: [{ column: 'sensor', op: '>', value: 'a' }] },
      'Error: > needs a number or date column; "sensor" is a category column. Use = , in or contains.',
    ],
    [
      { where: [{ column: 'timestamp', op: '=', value: 'August' }] },
      'Error: "August" is not a date this tool understands. Use YYYY-MM-DD (or YYYY-MM, YYYY, or YYYY-MM-DD HH:MM).',
    ],
    [
      { where: [{ column: 'timestamp', op: '=', value: true }] },
      'Error: "timestamp" is a date column; compare it with a date string like "2026-08-31".',
    ],
    [
      { where: [{ col: 'kwh', op: '>', value: 1 }] },
      'Error: where[0] has an unknown field "col"; use column, op and value.',
    ],
    [
      { where: ['kwh > 1'] },
      'Error: where[0] must be an object like {"column": …, "op": …, "value": …}.',
    ],
    [
      { select: ['kwh'], aggregates: ['count'] },
      'Error: select is for row mode; with aggregates or group_by the output columns are the group_by columns and the aggregates.',
    ],
    [
      { group_by: ['sensor'], order_by: [{ by: 'total' }] },
      'Error: order_by "total" is not in the output. Use one of: sensor, count.',
    ],
    [
      { order_by: [{ by: 'kwh', dir: 'down' }] },
      'Error: order_by[0] has dir "down"; use "asc" or "desc".',
    ],
    [{ limit: 0 }, 'Error: "limit" must be a whole number of at least 1.'],
    [{ limit: 2.5 }, 'Error: "limit" must be a whole number of at least 1.'],
    [{ table: 7 }, 'Error: "table" must be a string. Tables: "sensors.csv".'],
  ])('%j', (args, expected) => {
    const r = q(args)
    expect(r.output).toBe(expected)
    expect(r.ok).toBe(false)
  })
})

describe('tool definition', () => {
  it('is a strict function schema requiring only the table', () => {
    expect(queryTableToolDefinition.name).toBe('query_table')
    expect(queryTableToolDefinition.parameters.required).toEqual(['table'])
    expect(queryTableToolDefinition.parameters.additionalProperties).toBe(false)
    // A whole table has no card; its id is in a note at the top of its text
    // (wholeTableNote, src/rag/apply-retrieval.ts), so the id source names both.
    expect(queryTableToolDefinition.parameters.properties.table.description).toBe(
      "Table id exactly as shown on the table card or in a table's query_table note.",
    )
  })
})

describe('never throws', () => {
  it('turns an unexpected failure into an error output', () => {
    const broken = [{ ...tables[0], columns: null }] as unknown as ParsedTable[]
    const r = runQueryTable('{"aggregates":["sum(kwh)"]}', broken)
    expect(r.ok).toBe(false)
    expect(r.output).toBe('Error: the query failed on this device (TypeError).')
  })
})

describe('review fixes: query', () => {
  const t = (text: string) =>
    parseDocumentTables({ id: 'q', name: 'q.csv', mime: 'text/csv', text })

  it('keeps 13-digit values distinct in group_by and exact in min/max', () => {
    const ts = t('ts,v\n1724371200001,1\n1724371200002,2\n1724371200003,3')
    expect(
      out({ group_by: ['ts'], aggregates: ['sum(v)'] }, ts)
        .split('\n')
        .slice(3),
    ).toEqual(['1724371200001,1', '1724371200002,2', '1724371200003,3'])
    expect(out({ aggregates: ['max(ts)', 'min(ts)'] }, ts).split('\n')[2]).toBe(
      '1724371200003,1724371200001',
    )
    expect(
      out({ where: [{ column: 'ts', op: '=', value: 1724371200002 }], aggregates: ['count'] }, ts),
    ).toContain('where: ts = 1724371200002')
  })

  it('orders by a grouped column whose name has a space', () => {
    const s = t('Sensor ID,v\nb,1\na,2')
    expect(
      out(
        {
          group_by: ['Sensor ID'],
          aggregates: ['sum(v)'],
          order_by: [{ by: 'Sensor ID', dir: 'desc' }],
        },
        s,
      )
        .split('\n')
        .slice(3),
    ).toEqual(['b,1', 'a,2'])
  })

  it('treats count(*) as a row count', () => {
    expect(body({ aggregates: ['count(*)'] })[2]).toBe('8')
    expect(body({ aggregates: [{ fn: 'count', column: '*' }] })[2]).toBe('8')
  })

  it('sums a year-headed finance layout without counting the header', () => {
    const f = t('item,2024,2025\na,100,1\nb,50,2')
    expect(out({ aggregates: ['sum(2024)'] }, f).split('\n')[2]).toBe('150')
  })

  it('refuses a row-mode result a long where-echo pushes over the cap, and clips errors', () => {
    const many = Array.from({ length: 1500 }, (_, i) => `value-${i}`)
    const r = q({ where: [{ column: 'note', op: 'in', value: many }] })
    expect(r.ok).toBe(false)
    expect(r.output).toMatch(
      /^Error: the result is [\d,]+ characters, over the 6,000-character limit/,
    )
    const wide = t(
      `${Array.from({ length: 800 }, (_, i) => `column_number_${i}`).join(',')}\n${'1,'.repeat(799)}1`,
    )
    const e = q({ aggregates: ['sum(nope)'] }, wide)
    expect(e.ok).toBe(false)
    expect(e.output.length).toBeLessThanOrEqual(QUERY_OUTPUT_CHARS)
  })

  it('types every schema property a strict function-declaration parser checks', () => {
    const p = queryTableToolDefinition.parameters.properties
    expect(p.where.items.properties.op.type).toBe('string')
    expect(p.where.items.properties.value.anyOf.map((a) => a.type)).toEqual([
      'string',
      'number',
      'boolean',
      'array',
    ])
    expect(p.group_by.items.properties.bucket.type).toBe('string')
    expect(p.aggregates.items.properties.fn.type).toBe('string')
    expect(p.order_by.items.properties.dir.type).toBe('string')
  })
})
