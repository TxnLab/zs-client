// Ground truth for the tester's question — "total for calendar August" per
// sensor — over a generated sensor CSV whose expected totals are computed here,
// independently of the parser, from the generator's own (y, m, d) fields.
//
// The rule under test: a reading belongs to the calendar date AS WRITTEN, never
// to that instant's UTC (or the user's local) date. Run under two non-UTC
// process timezones so a regression to Date-based bucketing can't pass by
// accident on a UTC CI box.

import { afterAll, describe, expect, it } from 'vitest'

import { runQueryTable } from './query'
import { __clearTableCache, getDocumentTables, XLSX_MIME, type ParsedTable } from './table'

const SENSORS = ['plug_1', 'plug_2', 'plug_3', 'plug_4', 'plug_5']
const TIMEZONES = ['Pacific/Auckland', 'America/Los_Angeles']

interface Reading {
  y: number
  m: number
  d: number
  hour: number
  minute: number
  sensor: string
  cents: number
  offset: string
}

const pad = (n: number) => String(n).padStart(2, '0')

/** Deterministic readings: every sensor hourly, 2026-07-25 → 2026-09-05, at
 *  -07:00, plus the boundary rows below. Values are whole cents so expected
 *  totals are exact. */
function generate(): Reading[] {
  let seed = 20260831
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  const out: Reading[] = []
  const start = Date.UTC(2026, 6, 25)
  for (let day = 0; day < 43; day++) {
    // Date.UTC here only enumerates calendar days for the fixture; each
    // reading records its own (y, m, d) and the expectation reads those.
    const iso = new Date(start + day * 86_400_000).toISOString()
    const [y, m, d] = [Number(iso.slice(0, 4)), Number(iso.slice(5, 7)), Number(iso.slice(8, 10))]
    for (let hour = 0; hour < 24; hour++) {
      for (const sensor of SENSORS) {
        out.push({
          y,
          m,
          d,
          hour,
          minute: 0,
          sensor,
          cents: Math.floor(rnd() * 500),
          offset: '-07:00',
        })
      }
    }
  }
  // In UTC this instant is 2026-09-01 06:45 — a UTC or local-time bucketer
  // would move it into September. Written as Aug 31, so it counts in August.
  out.push({
    y: 2026,
    m: 8,
    d: 31,
    hour: 23,
    minute: 45,
    sensor: 'plug_3',
    cents: 12345,
    offset: '-07:00',
  })
  // In UTC this instant is 2026-08-31 15:15 — a UTC bucketer would pull it into
  // August. Written as Sep 1, so it stays OUT of the August total.
  out.push({
    y: 2026,
    m: 9,
    d: 1,
    hour: 0,
    minute: 15,
    sensor: 'plug_2',
    cents: 67890,
    offset: '+09:00',
  })
  // The last minute of July, written with no offset.
  out.push({
    y: 2026,
    m: 7,
    d: 31,
    hour: 23,
    minute: 59,
    sensor: 'plug_1',
    cents: 55555,
    offset: '',
  })
  return out
}

const READINGS = generate()

function expectedAugustCents(): Map<string, number> {
  const totals = new Map(SENSORS.map((s) => [s, 0]))
  for (const r of READINGS) {
    if (r.y === 2026 && r.m === 8) totals.set(r.sensor, totals.get(r.sensor)! + r.cents)
  }
  return totals
}

const EXPECTED = expectedAugustCents()
const cents = (s: string) => Math.round(Number(s) * 100)

function isoCsv(): string {
  const rows = READINGS.map(
    (r) =>
      `${r.y}-${pad(r.m)}-${pad(r.d)}T${pad(r.hour)}:${pad(r.minute)}:00${r.offset},${r.sensor},${(r.cents / 100).toFixed(2)}`,
  )
  return ['timestamp,sensor,energy_kwh', ...rows].join('\n')
}

/** SheetJS's default rendering of a date-time cell: `m/d/yy h:mm`, no offset. */
function xlsxText(): string {
  const rows = READINGS.map(
    (r) =>
      `${r.m}/${r.d}/${String(r.y).slice(2)} ${r.hour}:${pad(r.minute)},${r.sensor},${(r.cents / 100).toFixed(2)}`,
  )
  return `# Sheet: Readings\n${['timestamp,sensor,energy_kwh', ...rows].join('\n')}\n\n# Sheet: Notes\nnote\nexported`
}

/** One row per sensor per day: the daily totals, dated with no time at all. */
function dailyCsv(): string {
  const daily = new Map<string, number>()
  for (const r of READINGS) {
    const k = `${r.y}-${pad(r.m)}-${pad(r.d)},${r.sensor}`
    daily.set(k, (daily.get(k) ?? 0) + r.cents)
  }
  return [
    'date,sensor,energy_kwh',
    ...[...daily].map(([k, c]) => `${k},${(c / 100).toFixed(2)}`),
  ].join('\n')
}

function perSensor(output: string, header: string): Map<string, number> {
  const lines = output.split('\n')
  const at = lines.indexOf(header)
  expect(at, output).toBeGreaterThan(-1)
  const result = new Map<string, number>()
  for (const line of lines.slice(at + 1)) {
    const [sensor, value] = line.split(',')
    if (!SENSORS.includes(sensor)) break
    result.set(sensor, cents(value))
  }
  return result
}

function tablesFor(name: string, mime: string, text: string): ParsedTable[] {
  __clearTableCache()
  return getDocumentTables({ id: name, name, mime, text })
}

const originalTz = process.env.TZ
afterAll(() => {
  process.env.TZ = originalTz
})

describe.each(TIMEZONES)('August total per sensor under TZ=%s', (tz) => {
  const withTz = <T>(fn: () => T): T => {
    process.env.TZ = tz
    return fn()
  }

  it('the timezone really is in effect for this run', () => {
    withTz(() => {
      // Both zones sit a day-changing distance from UTC at 23:45 on Aug 31.
      expect(new Date(Date.UTC(2026, 7, 31, 12)).getTimezoneOffset()).not.toBe(0)
    })
  })

  it('between whole August days, grouped by sensor (ISO with offsets)', () => {
    withTz(() => {
      const tables = tablesFor('sensors.csv', 'text/csv', isoCsv())
      const r = runQueryTable(
        JSON.stringify({
          table: 'sensors.csv',
          where: [{ column: 'timestamp', op: 'between', value: ['2026-08-01', '2026-08-31'] }],
          group_by: [{ column: 'sensor' }],
          aggregates: [{ fn: 'sum', column: 'energy_kwh' }],
        }),
        tables,
      )
      expect(r.ok, r.output).toBe(true)
      expect(perSensor(r.output, 'sensor,sum(energy_kwh)')).toEqual(EXPECTED)
    })
  })

  it('month bucket, filtered to 2026-08 (ISO with offsets)', () => {
    withTz(() => {
      const tables = tablesFor('sensors.csv', 'text/csv', isoCsv())
      const r = runQueryTable(
        JSON.stringify({
          where: [{ column: 'timestamp', op: '=', value: '2026-08' }],
          group_by: ['sensor', { column: 'timestamp', bucket: 'month' }],
          aggregates: ['sum(energy_kwh)'],
        }),
        tables,
      )
      expect(r.ok, r.output).toBe(true)
      const lines = r.output.split('\n')
      const got = new Map<string, number>()
      for (const line of lines.slice(lines.indexOf('sensor,timestamp,sum(energy_kwh)') + 1)) {
        const [sensor, month, value] = line.split(',')
        expect(month).toBe('2026-08')
        got.set(sensor, cents(value))
      }
      expect(got).toEqual(EXPECTED)
    })
  })

  it('the boundary rows land by their written date', () => {
    withTz(() => {
      const tables = tablesFor('sensors.csv', 'text/csv', isoCsv())
      const last = runQueryTable(
        JSON.stringify({
          where: [
            { column: 'timestamp', op: '=', value: '2026-08-31' },
            { column: 'energy_kwh', op: '=', value: 123.45 },
          ],
          aggregates: ['count'],
        }),
        tables,
      )
      expect(last.output.split('\n')[3]).toBe('1')
      const september = runQueryTable(
        JSON.stringify({
          where: [
            { column: 'timestamp', op: '=', value: '2026-09-01' },
            { column: 'energy_kwh', op: '=', value: 678.9 },
          ],
          aggregates: ['count'],
        }),
        tables,
      )
      expect(september.output.split('\n')[3]).toBe('1')
    })
  })

  it('XLSX-style m/d/yy h:mm dates in a workbook sheet', () => {
    withTz(() => {
      const tables = tablesFor('meter.xlsx', XLSX_MIME, xlsxText())
      expect(tables.map((t) => t.id)).toEqual(['meter.xlsx [Readings]', 'meter.xlsx [Notes]'])
      const r = runQueryTable(
        JSON.stringify({
          table: 'meter.xlsx [Readings]',
          where: [{ column: 'timestamp', op: 'between', value: ['2026-08-01', '2026-08-31'] }],
          group_by: ['sensor'],
          aggregates: ['sum(energy_kwh)'],
        }),
        tables,
      )
      expect(r.ok, r.output).toBe(true)
      expect(perSensor(r.output, 'sensor,sum(energy_kwh)')).toEqual(EXPECTED)
    })
  })

  it('date-only daily rows', () => {
    withTz(() => {
      const tables = tablesFor('daily.csv', 'text/csv', dailyCsv())
      const r = runQueryTable(
        JSON.stringify({
          where: [{ column: 'date', op: 'between', value: ['2026-08-01', '2026-08-31'] }],
          group_by: ['sensor'],
          aggregates: ['sum(energy_kwh)', 'count'],
        }),
        tables,
      )
      expect(r.ok, r.output).toBe(true)
      const lines = r.output.split('\n')
      const got = new Map<string, number>()
      for (const line of lines.slice(lines.indexOf('sensor,sum(energy_kwh),count') + 1)) {
        const [sensor, value, n] = line.split(',')
        expect(n).toBe('31')
        got.set(sensor, cents(value))
      }
      expect(got).toEqual(EXPECTED)
    })
  })
})
