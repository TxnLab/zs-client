import { describe, expect, it } from 'vitest'

import { dataStart, parseCsv, recordAt, sniffDelimiter, toCsvLine } from './csv'

describe('parseCsv', () => {
  it('parses plain records and their start offsets', () => {
    const text = 'a,b\n1,2\n3,4'
    const p = parseCsv(text)
    expect(p.delimiter).toBe(',')
    expect(p.records).toEqual([
      ['a', 'b'],
      ['1', '2'],
      ['3', '4'],
    ])
    expect(p.offsets).toEqual([0, 4, 8])
    expect(recordAt(text, p.offsets[2], text.length, ',')).toEqual(['3', '4'])
  })

  it('handles quoted fields with delimiters, newlines and escaped quotes', () => {
    const text = 'name,note\n"Smith, J","said ""hi""\nthen left"\nx,y'
    const p = parseCsv(text)
    expect(p.records).toEqual([
      ['name', 'note'],
      ['Smith, J', 'said "hi"\nthen left'],
      ['x', 'y'],
    ])
    // A record's offset re-parses to the same fields even when it spans lines.
    expect(recordAt(text, p.offsets[1], text.length, ',')).toEqual(p.records[1])
  })

  it('accepts CRLF and lone CR line endings', () => {
    expect(parseCsv('a,b\r\n1,2\r\n').records).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ])
    expect(parseCsv('a,b\r1,2').records).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ])
  })

  it('keeps empty fields, including a trailing one', () => {
    expect(parseCsv('a,,c\n1,2,').records).toEqual([
      ['a', '', 'c'],
      ['1', '2', ''],
    ])
  })

  it('skips blank lines', () => {
    expect(parseCsv('a,b\n\n1,2\n   \n3,4\n').records).toHaveLength(3)
  })

  it('strips a BOM, honours sep= and skips leading # comments', () => {
    const text = '﻿sep=;\n# exported 2026-09-01\n\na;b\n1,5;2'
    const p = parseCsv(text)
    expect(p.delimiter).toBe(';')
    expect(p.records).toEqual([
      ['a', 'b'],
      ['1,5', '2'],
    ])
    expect(dataStart(text).sep).toBe(';')
  })

  it('is lenient on a stray character after a closing quote and on an unterminated quote', () => {
    expect(parseCsv('"ab"c,d').records).toEqual([['abc', 'd']])
    expect(parseCsv('x,"open\nstill').records).toEqual([['x', 'open\nstill']])
  })

  it('parses only the given range', () => {
    const text = 'junk\na,b\n1,2\nmore junk'
    const start = text.indexOf('a,b')
    const end = text.indexOf('more')
    expect(parseCsv(text, { start, end }).records).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ])
  })
})

describe('sniffDelimiter', () => {
  it('picks the delimiter with the most consistent field count', () => {
    expect(sniffDelimiter('a,b,c\n1,2,3\n4,5,6')).toBe(',')
    expect(sniffDelimiter('a;b;c\n1;2;3')).toBe(';')
    expect(sniffDelimiter('a\tb\n1\t2')).toBe('\t')
    expect(sniffDelimiter('a|b\n1|2')).toBe('|')
  })

  it('prefers ; over , when a decimal comma splits both consistently', () => {
    expect(sniffDelimiter('date;kwh\n2026-08-01;1,5\n2026-08-02;2,25')).toBe(';')
  })

  it('does not count delimiters inside quotes', () => {
    expect(sniffDelimiter('"a;b",c\n"1;2",3\n"x;y",z')).toBe(',')
  })

  it('falls back to , for a single-column text', () => {
    expect(sniffDelimiter('just\nwords\nhere')).toBe(',')
  })
})

describe('toCsvLine', () => {
  it('quotes only fields that need it', () => {
    expect(toCsvLine(['a', 'b,c', 'say "x"', 'l1\nl2'])).toBe('a,"b,c","say ""x""","l1\nl2"')
  })
})

describe('review fixes: parsing', () => {
  it('keeps a #-led header row that has the records’ shape', () => {
    expect(parseCsv('#,Name,Qty\n1,a,2\n2,b,3').records[0]).toEqual(['#', 'Name', 'Qty'])
    expect(parseCsv('# of units,Region\n5,North').records[0]).toEqual(['# of units', 'Region'])
    // A comment line above it is still skipped.
    expect(parseCsv('# exported today\n# of units,Region\n5,North').records).toEqual([
      ['# of units', 'Region'],
      ['5', 'North'],
    ])
  })

  it('opens a quoted field after leading spaces', () => {
    expect(parseCsv('a,b\n1, "Smith, J"').records[1]).toEqual(['1', 'Smith, J'])
  })
})
