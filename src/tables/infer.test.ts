import { describe, expect, it } from 'vitest'

import {
  civilDay,
  civilParts,
  columnNames,
  decideDateOrder,
  detectHeader,
  expandTwoDigitYear,
  formatDay,
  inferColumn,
  isEmptyCell,
  parseDate,
  parseNumber,
} from './infer'

describe('parseNumber', () => {
  it('reads plain, signed, exponent and grouped numbers (dot style)', () => {
    expect(parseNumber('42', 'dot')).toBe(42)
    expect(parseNumber('-3.5', 'dot')).toBe(-3.5)
    expect(parseNumber('+.25', 'dot')).toBe(0.25)
    expect(parseNumber('1e3', 'dot')).toBe(1000)
    expect(parseNumber('1,234,567.89', 'dot')).toBe(1234567.89)
  })

  it('reads currency, percent and parenthesised negatives', () => {
    expect(parseNumber('$1,200.50', 'dot')).toBe(1200.5)
    expect(parseNumber('-$5', 'dot')).toBe(-5)
    expect(parseNumber('$-5', 'dot')).toBe(-5)
    expect(parseNumber('(123.4)', 'dot')).toBe(-123.4)
    // Kept as displayed: the card labels the column (%).
    expect(parseNumber('12%', 'dot')).toBe(12)
  })

  it('rejects loose grouping and non-numbers', () => {
    expect(parseNumber('1,23', 'dot')).toBeNull()
    expect(parseNumber('12,3456', 'dot')).toBeNull()
    expect(parseNumber('abc', 'dot')).toBeNull()
    expect(parseNumber('', 'dot')).toBeNull()
    expect(parseNumber('2026-08-31', 'dot')).toBeNull()
  })

  it('reads the comma style', () => {
    expect(parseNumber('1,5', 'comma')).toBe(1.5)
    expect(parseNumber('1.234,5', 'comma')).toBe(1234.5)
    expect(parseNumber('1.234', 'comma')).toBe(1234)
    expect(parseNumber('1,234.5', 'comma')).toBeNull()
  })
})

describe('dates', () => {
  it('pins the two-digit-year window (Excel): 00–29 → 20xx, 30–99 → 19xx', () => {
    expect(expandTwoDigitYear(0)).toBe(2000)
    expect(expandTwoDigitYear(29)).toBe(2029)
    expect(expandTwoDigitYear(30)).toBe(1930)
    expect(expandTwoDigitYear(99)).toBe(1999)
    expect(formatDay(parseDate('8/31/29', 'mdy')!.day)).toBe('2029-08-31')
    expect(formatDay(parseDate('8/31/30', 'mdy')!.day)).toBe('1930-08-31')
  })

  it('keeps the date as written whatever the offset', () => {
    const late = parseDate('2026-08-31T23:45:00-07:00', 'mdy')!
    expect(formatDay(late.day)).toBe('2026-08-31')
    expect(late.minute).toBe(23 * 60 + 45)
    expect(late.offset).toBe(true)
    const early = parseDate('2026-09-01T00:15+09:00', 'mdy')!
    expect(formatDay(early.day)).toBe('2026-09-01')
    expect(early.minute).toBe(15)
    expect(parseDate('2026-08-31 23:45', 'mdy')!.offset).toBe(false)
    expect(parseDate('2026-08-31T23:45Z', 'mdy')!.offset).toBe(true)
  })

  it('parses the supported forms', () => {
    const day = (s: string, order: 'mdy' | 'dmy' = 'mdy') => {
      const d = parseDate(s, order)
      return d ? formatDay(d.day) : null
    }
    expect(day('2026/8/31')).toBe('2026-08-31')
    expect(day('08/31/2026')).toBe('2026-08-31')
    expect(day('31/08/2026', 'dmy')).toBe('2026-08-31')
    expect(day('31.08.2026', 'dmy')).toBe('2026-08-31')
    expect(day('31-Aug-26')).toBe('2026-08-31')
    expect(day('31 August 2026')).toBe('2026-08-31')
    expect(day('Aug 31, 2026')).toBe('2026-08-31')
    expect(day('Sept 1, 2026')).toBe('2026-09-01')
    expect(parseDate('8/31/26 11:45 PM', 'mdy')!.minute).toBe(23 * 60 + 45)
    expect(parseDate('8/31/26 12:10 AM', 'mdy')!.minute).toBe(10)
  })

  it('rejects impossible dates and times', () => {
    expect(parseDate('2026-02-29', 'mdy')).toBeNull()
    expect(parseDate('2024-02-29', 'mdy')).not.toBeNull()
    expect(parseDate('2026-13-01', 'mdy')).toBeNull()
    expect(parseDate('2026-08-31 24:00', 'mdy')).toBeNull()
    expect(parseDate('2026-08-31 23:60', 'mdy')).toBeNull()
    expect(parseDate('31/08/2026', 'mdy')).toBeNull()
    expect(parseDate('Foo 1, 2026', 'mdy')).toBeNull()
    expect(civilDay(99, 1, 1)).toBeNull()
  })

  it('civilParts inverts civilDay across leap years and centuries', () => {
    for (const [y, m, d] of [
      [1970, 1, 1],
      [1999, 12, 31],
      [2000, 2, 29],
      [2026, 8, 31],
      [2100, 3, 1],
      [1900, 2, 28],
    ]) {
      expect(civilParts(civilDay(y, m, d)!)).toEqual({ y, m, d })
    }
    // Every day of 2024–2026 round-trips.
    for (let day = civilDay(2024, 1, 1)!; day <= civilDay(2026, 12, 31)!; day++) {
      const iso = new Date(day * 86_400_000).toISOString().slice(0, 10)
      expect(formatDay(day)).toBe(iso)
    }
  })

  it('decides day/month order from the values, else assumes it', () => {
    expect(decideDateOrder(['31/08/2026', '01/09/2026'])).toEqual({ order: 'dmy', assumed: false })
    expect(decideDateOrder(['08/31/2026', '09/01/2026'])).toEqual({ order: 'mdy', assumed: false })
    expect(decideDateOrder(['08/09/2026'])).toEqual({ order: 'mdy', assumed: true })
    expect(decideDateOrder(['08.09.2026'])).toEqual({ order: 'dmy', assumed: true })
    expect(decideDateOrder(['2026-08-31'])).toEqual({ order: 'mdy', assumed: false })
  })
})

describe('inferColumn', () => {
  it('finds numbers, tolerating up to 5% unreadable cells', () => {
    const cells = [...Array.from({ length: 19 }, (_, i) => String(i)), 'oops']
    expect(inferColumn(cells, ',')).toMatchObject({ kind: 'number', style: 'dot' })
    expect(inferColumn([...cells.slice(0, 18), 'oops', 'oops'], ',').kind).not.toBe('number')
  })

  it('decides decimal comma per column and delimiter', () => {
    expect(inferColumn(['1,5', '2,25', '3'], ';')).toMatchObject({ kind: 'number', style: 'comma' })
    expect(inferColumn(['1.234,5', '2,5'], ';')).toMatchObject({ kind: 'number', style: 'comma' })
    // Every value reads both ways: thousands in a , file, decimals in a ; file.
    expect(inferColumn(['1,234', '5,678'], ',')).toMatchObject({ kind: 'number', style: 'dot' })
    expect(inferColumn(['1,234', '5,678'], ';')).toMatchObject({ kind: 'number', style: 'comma' })
    // Plain integers read identically either way.
    expect(inferColumn(['1', '2'], ';')).toMatchObject({ kind: 'number', style: 'dot' })
  })

  it('flags percent columns', () => {
    expect(inferColumn(['12%', '8%', '3'], ',')).toMatchObject({ kind: 'number', percent: true })
  })

  it('finds dates, categories and text', () => {
    expect(inferColumn(['2026-08-01', '2026-08-02'], ',')).toMatchObject({ kind: 'date' })
    expect(inferColumn(['8/31/26', '9/1/26'], ',')).toMatchObject({ kind: 'date', order: 'mdy' })
    expect(inferColumn(['plug_1', 'plug_2', 'plug_1'], ',').kind).toBe('category')
    const many = Array.from({ length: 100 }, (_, i) => `note ${i}`)
    expect(inferColumn(many, ',').kind).toBe('text')
    expect(inferColumn(['', ' '], ',').kind).toBe('text')
  })
})

describe('detectHeader', () => {
  it('sees a header over typed columns', () => {
    expect(detectHeader(['date', 'kwh'], [['2026-08-01', '1.5']])).toBe(true)
  })
  it('rejects a numeric first row', () => {
    expect(detectHeader(['1', '2'], [['3', '4']])).toBe(false)
    expect(detectHeader(['2026-08-01', 'x'], [['2026-08-02', 'y']])).toBe(false)
  })
  it('takes a fully-populated first row over an all-text body', () => {
    expect(detectHeader(['name', 'colour'], [['apple', 'red']])).toBe(true)
    expect(detectHeader(['name', ''], [['apple', 'red']])).toBe(false)
  })
  it('allows blank header cells when the body has a typed column', () => {
    expect(detectHeader(['', 'kwh'], [['a', '1.5']])).toBe(true)
  })
})

describe('columnNames', () => {
  it('names blanks and de-duplicates', () => {
    expect(columnNames(['value', '', 'Value', 'value'], 4)).toEqual([
      'value',
      'col_2',
      'Value_2',
      'value_3',
    ])
    expect(columnNames(null, 2)).toEqual(['col_1', 'col_2'])
  })
})

describe('review fixes: inference', () => {
  it('reads 3-place dot decimals in a tab file as decimals, not thousands', () => {
    expect(inferColumn(['23.450', '21.125', '0.500'], '\t')).toMatchObject({ style: 'dot' })
    expect(inferColumn(['23.450', '21.125', '0.500'], '|')).toMatchObject({ style: 'dot' })
    // Only `;` reads an all-ambiguous column as decimal comma.
    expect(inferColumn(['23.450', '21.125'], ';')).toMatchObject({ style: 'comma' })
  })

  it('lets a value that reads only one way decide an otherwise ambiguous column', () => {
    const cells = [...Array.from({ length: 19 }, () => '1.234'), '7.5']
    expect(inferColumn(cells, ';')).toMatchObject({ kind: 'number', style: 'dot' })
    const comma = [...Array.from({ length: 19 }, () => '1,234'), '7,5']
    expect(inferColumn(comma, ',')).toMatchObject({ kind: 'number', style: 'comma' })
  })

  it('treats null placeholders as empty, so a number column stays numeric', () => {
    const cells = Array.from({ length: 20 }, (_, i) => (i % 5 === 0 ? 'N/A' : String(i)))
    expect(inferColumn(cells, ',').kind).toBe('number')
    for (const t of ['', 'NA', 'n/a', '#N/A', 'null', 'NaN', '-', '—', '–']) {
      expect(isEmptyCell(t)).toBe(true)
    }
    expect(isEmptyCell('None')).toBe(false)
    expect(isEmptyCell('0')).toBe(false)
  })

  it('takes year column names as a header over numeric columns', () => {
    expect(detectHeader(['item', '2024', '2025'], [['a', '100', '7']])).toBe(true)
    // …but not when the column below is years too: then the first row is data.
    expect(detectHeader(['apple', '2024', '5'], [['pear', '2023', '7']])).toBe(false)
    // A year with no name beside it is data.
    expect(detectHeader(['2024', '2025'], [['100', '7']])).toBe(false)
  })

  it('never hands out the same generated column name twice', () => {
    expect(columnNames(['a', 'a', 'a_2'], 3)).toEqual(['a', 'a_2', 'a_2_2'])
  })
})
