import { beforeEach, describe, expect, it } from 'vitest'

import {
  __clearTableCache,
  assignTableIds,
  getDocumentTables,
  isTableMime,
  NO_DAY,
  parseDocumentTables,
  rowFields,
  sheetRanges,
  XLSX_MIME,
  type ParsedTable,
} from './table'

const csv = (text: string, name = 'data.csv') => ({
  id: `id-${name}`,
  name,
  mime: 'text/csv',
  text,
})

beforeEach(() => __clearTableCache())

describe('parseDocumentTables', () => {
  it('builds typed columns from a CSV', () => {
    const [t] = parseDocumentTables(
      csv(
        'date,sensor,kwh,note\n2026-08-01,plug_1,1.5,ok\n2026-08-02,plug_2,,x\n2026-08-03,plug_1,2,y',
      ),
    )
    expect(t.id).toBe('data.csv')
    expect(t.header).toBe(true)
    expect(t.rowCount).toBe(3)
    expect(t.columns.map((c) => [c.name, c.kind])).toEqual([
      ['date', 'date'],
      ['sensor', 'category'],
      ['kwh', 'number'],
      ['note', 'category'],
    ])
    const kwh = t.columns[2]
    if (kwh.kind !== 'number') throw new Error('kwh')
    expect([...kwh.values].map((v) => (Number.isNaN(v) ? null : v))).toEqual([1.5, null, 2])
    expect(kwh.empty).toBe(1)
    const sensor = t.columns[1]
    if (sensor.kind !== 'category') throw new Error('sensor')
    expect(sensor.dict).toEqual(['plug_1', 'plug_2'])
    expect([...sensor.codes]).toEqual([0, 1, 0])
  })

  it('counts unreadable cells and marks them missing', () => {
    const rows = [
      'd,v',
      ...Array.from({ length: 20 }, (_, i) => `2026-08-${String(i + 1).padStart(2, '0')},${i}`),
    ]
    rows[5] = 'not a date,oops'
    const [t] = parseDocumentTables(csv(rows.join('\n')))
    const [d, v] = t.columns
    if (d.kind !== 'date' || v.kind !== 'number') throw new Error('kinds')
    expect(d.unparsed).toBe(1)
    expect(d.days[4]).toBe(NO_DAY)
    expect(v.unparsed).toBe(1)
    expect(Number.isNaN(v.values[4])).toBe(true)
  })

  it('names columns when there is no header and pads ragged rows', () => {
    // Width is the most common field count (3), not the first row's.
    const [t] = parseDocumentTables(csv('1,2\n3,4,5\n6,7,8\n9,10,11,12'))
    expect(t.header).toBe(false)
    expect(t.columns.map((c) => c.name)).toEqual(['col_1', 'col_2', 'col_3'])
    expect(t.rowCount).toBe(4)
    expect(t.ragged).toBe(2)
    expect(rowFields(t, 0)).toEqual(['1', '2', ''])
    expect(rowFields(t, 3)).toEqual(['9', '10', '11'])
  })

  it('splits a workbook into one table per sheet', () => {
    const text =
      '# Sheet: Readings\ndate,kwh\n8/31/26,1.5\n9/1/26,2\n\n# Sheet: Sensors\nid,room\nplug_1,Kitchen'
    const tables = parseDocumentTables({ id: 'x', name: 'book.xlsx', mime: XLSX_MIME, text })
    expect(tables.map((t) => [t.id, t.sheet, t.rowCount])).toEqual([
      ['book.xlsx [Readings]', 'Readings', 2],
      ['book.xlsx [Sensors]', 'Sensors', 1],
    ])
    expect(rowFields(tables[1], 0)).toEqual(['plug_1', 'Kitchen'])
    // A `# Sheet:` line inside a CSV is data, not a split.
    expect(parseDocumentTables(csv('a\n# Sheet: x\nb'))).toHaveLength(1)
  })

  it('ignores a sheet heading that is not at a blank-line boundary', () => {
    expect(sheetRanges('# Sheet: A\nx,y\n# Sheet: B\n1,2').map((s) => s.sheet)).toEqual(['A'])
  })

  it('returns no table for an empty document', () => {
    expect(parseDocumentTables(csv('   \n'))).toEqual([])
  })
})

describe('assignTableIds', () => {
  it('suffixes repeated ids in order', () => {
    const base = parseDocumentTables(csv('a,b\n1,2'))[0]
    const ids = assignTableIds([
      base,
      { ...base },
      { ...base, id: 'DATA.csv' },
    ] as ParsedTable[]).map((t) => t.id)
    expect(ids).toEqual(['data.csv', 'data.csv (2)', 'DATA.csv (3)'])
  })
})

describe('getDocumentTables', () => {
  it('caches by text and re-parses when the text changes', () => {
    const doc = csv('a,b\n1,2')
    const first = getDocumentTables(doc)
    expect(getDocumentTables({ ...doc })).toBe(first)
    expect(getDocumentTables({ ...doc, text: 'a,b\n1,3' })).not.toBe(first)
  })
})

describe('isTableMime', () => {
  it('detects by format only', () => {
    expect(isTableMime('text/csv')).toBe(true)
    expect(isTableMime(XLSX_MIME)).toBe(true)
    expect(isTableMime('text/plain')).toBe(false)
    expect(isTableMime('text/markdown')).toBe(false)
  })
})

describe('review fixes: tables', () => {
  it('counts null placeholders as empty in every column kind', () => {
    const rows = [
      'n,c',
      ...Array.from(
        { length: 20 },
        (_, i) => `${i % 4 === 0 ? 'N/A' : i},${i % 4 === 0 ? 'null' : 'x'}`,
      ),
    ]
    const [t] = parseDocumentTables(csv(rows.join('\n')))
    expect(t.columns.map((c) => [c.kind, c.empty, c.unparsed])).toEqual([
      ['number', 5, 0],
      ['category', 5, 0],
    ])
  })

  it('reads an XLSX sheet whose first header cell starts with #', () => {
    const text = '# Sheet: S\n#,Name\n1,a\n2,b'
    const [t] = parseDocumentTables({ id: 'x', name: 'b.xlsx', mime: XLSX_MIME, text })
    expect(t.header).toBe(true)
    expect(t.columns.map((c) => c.name)).toEqual(['#', 'Name'])
  })
})
