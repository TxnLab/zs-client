import { describe, expect, it } from 'vitest'
import { extractDocumentText, serializeSheetsCsv } from './extract-document'

function blob(content: string, type: string): Blob {
  return new Blob([content], { type })
}

// PDF, DOCX and XLSX extraction are exercised in the browser (they lazy-load
// pdfjs-dist + its worker / mammoth / SheetJS and parse binary formats); these
// unit tests cover the trivial main-thread paths that run under jsdom plus the
// pure xlsx serialization shape (serializeSheetsCsv, fed fake sheet_to_csv
// output so no SheetJS load is needed).
describe('extractDocumentText', () => {
  it('passes TXT through verbatim (trimmed)', async () => {
    expect(await extractDocumentText(blob('  plain text  ', 'text/plain'), 'text/plain')).toBe(
      'plain text',
    )
  })

  it('passes CSV through verbatim (trimmed) — no SheetJS for plain CSV', async () => {
    const csv = 'a,b,c\n1,2,3'
    expect(await extractDocumentText(blob(`\n${csv}\n`, 'text/csv'), 'text/csv')).toBe(csv)
  })

  it('keeps Markdown raw — the model reads Markdown directly', async () => {
    const md = '# Title\n\n- a\n- b'
    expect(await extractDocumentText(blob(md, 'text/markdown'), 'text/markdown')).toBe(md)
  })

  it('strips HTML to its text content', async () => {
    const html = '<html><body><h1>Hi</h1><p>there <b>world</b></p></body></html>'
    const out = await extractDocumentText(blob(html, 'text/html'), 'text/html')
    expect(out).toContain('Hi')
    expect(out).toContain('there')
    expect(out).toContain('world')
    expect(out).not.toContain('<')
  })
})

describe('serializeSheetsCsv', () => {
  it('labels each sheet with a heading and joins blocks with a blank line', () => {
    expect(
      serializeSheetsCsv([
        ['Q1', 'Region,Revenue\nWest,12000'],
        ['Q2', 'Region,Revenue\nEast,9000'],
      ]),
    ).toBe('# Sheet: Q1\nRegion,Revenue\nWest,12000\n\n# Sheet: Q2\nRegion,Revenue\nEast,9000')
  })

  it('skips empty / whitespace-only sheets (e.g. blank tabs in a workbook)', () => {
    expect(
      serializeSheetsCsv([
        ['Data', 'a,b\n1,2'],
        ['Blank', ''],
        ['AlsoBlank', '   \n  '],
      ]),
    ).toBe('# Sheet: Data\na,b\n1,2')
  })

  it('returns empty string for a workbook with no non-empty sheets', () => {
    expect(
      serializeSheetsCsv([
        ['Sheet1', ''],
        ['Sheet2', ''],
      ]),
    ).toBe('')
  })
})
