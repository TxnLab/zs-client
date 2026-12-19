import { describe, expect, it } from 'vitest'
import {
  ATTACHMENT_ACCEPT,
  DOCUMENT_LARGE_CHARS,
  DOCUMENT_LARGE_CONTEXT_RATIO,
  documentMimeFor,
  imageMimeFor,
  isLargeDocument,
} from './attachments'

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

function file(name: string, type: string): File {
  return new File(['body'], name, { type })
}

describe('documentMimeFor', () => {
  it('resolves from the file MIME type when present', () => {
    expect(documentMimeFor(file('a.pdf', 'application/pdf'))).toBe('application/pdf')
    expect(documentMimeFor(file('a.html', 'text/html'))).toBe('text/html')
    expect(documentMimeFor(file('a.txt', 'text/plain'))).toBe('text/plain')
    expect(documentMimeFor(file('a.md', 'text/markdown'))).toBe('text/markdown')
    expect(
      documentMimeFor(
        file('a.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
      ),
    ).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    expect(documentMimeFor(file('a.csv', 'text/csv'))).toBe('text/csv')
    expect(documentMimeFor(file('a.xlsx', XLSX_MIME))).toBe(XLSX_MIME)
  })

  it('falls back to the extension when the browser reports no/odd MIME', () => {
    // `.md` commonly arrives with an empty type.
    expect(documentMimeFor(file('notes.md', ''))).toBe('text/markdown')
    expect(documentMimeFor(file('notes.markdown', ''))).toBe('text/markdown')
    expect(documentMimeFor(file('report.PDF', 'application/octet-stream'))).toBe('application/pdf')
    expect(documentMimeFor(file('page.htm', ''))).toBe('text/html')
    // `.docx` commonly arrives as octet-stream or empty.
    expect(documentMimeFor(file('report.docx', 'application/octet-stream'))).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    )
    expect(documentMimeFor(file('report.docx', ''))).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    )
    // `.xlsx` commonly arrives as octet-stream or empty.
    expect(documentMimeFor(file('book.xlsx', 'application/octet-stream'))).toBe(XLSX_MIME)
    expect(documentMimeFor(file('book.xlsx', ''))).toBe(XLSX_MIME)
    expect(documentMimeFor(file('data.csv', ''))).toBe('text/csv')
  })

  it('returns null for unsupported files (e.g. images, unknown extensions)', () => {
    expect(documentMimeFor(file('cat.png', 'image/png'))).toBeNull()
    expect(documentMimeFor(file('archive.zip', 'application/zip'))).toBeNull()
    expect(documentMimeFor(file('noext', ''))).toBeNull()
  })

  it('advertises the xlsx and csv formats in the file-picker accept attribute', () => {
    expect(ATTACHMENT_ACCEPT).toContain(XLSX_MIME)
    expect(ATTACHMENT_ACCEPT).toContain('text/csv')
    expect(ATTACHMENT_ACCEPT).toContain('.xlsx')
    expect(ATTACHMENT_ACCEPT).toContain('.csv')
  })
})

describe('ATTACHMENT_ACCEPT', () => {
  // There is exactly one accept list and every model gets it. A per-model list
  // swaps Android Chrome's picker UI wholesale (SAF document browser instead of
  // the Camera/Files intent chooser) and greys the user's images out inside it,
  // so capability is communicated by the composer notice, never by the picker.
  it('advertises every supported image format as both MIME and extension', () => {
    for (const mime of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
      expect(ATTACHMENT_ACCEPT).toContain(mime)
    }
    for (const ext of ['.png', '.jpg', '.jpeg', '.webp', '.gif']) {
      expect(ATTACHMENT_ACCEPT).toContain(ext)
    }
  })

  it('advertises documents alongside images in the same list', () => {
    expect(ATTACHMENT_ACCEPT).toContain('application/pdf')
    expect(ATTACHMENT_ACCEPT).toContain('.docx')
    expect(ATTACHMENT_ACCEPT).toContain(XLSX_MIME)
  })
})

describe('imageMimeFor', () => {
  it('resolves from the file MIME type when present', () => {
    expect(imageMimeFor(file('a.png', 'image/png'))).toBe('image/png')
    expect(imageMimeFor(file('a.jpg', 'image/jpeg'))).toBe('image/jpeg')
    expect(imageMimeFor(file('a.webp', 'image/webp'))).toBe('image/webp')
    expect(imageMimeFor(file('a.gif', 'image/gif'))).toBe('image/gif')
  })

  it('falls back to the extension when the browser reports no/odd MIME', () => {
    // Android's Storage Access Framework returns '' or octet-stream depending
    // on the DocumentsProvider — these are real PNG/JPEGs picked from Downloads.
    expect(imageMimeFor(file('photo.png', ''))).toBe('image/png')
    expect(imageMimeFor(file('photo.png', 'application/octet-stream'))).toBe('image/png')
    expect(imageMimeFor(file('photo.jpg', ''))).toBe('image/jpeg')
    expect(imageMimeFor(file('photo.jpeg', 'application/octet-stream'))).toBe('image/jpeg')
    expect(imageMimeFor(file('photo.webp', ''))).toBe('image/webp')
    expect(imageMimeFor(file('photo.gif', ''))).toBe('image/gif')
    expect(imageMimeFor(file('PHOTO.JPG', ''))).toBe('image/jpeg')
  })

  it('does NOT fall back when a declared type disagrees with the extension', () => {
    // A narrower fallback than documentMimeFor's on purpose: trusting the name
    // over a positively-declared type would misclassify the file.
    expect(imageMimeFor(file('a.png', 'text/plain'))).toBeNull()
    expect(imageMimeFor(file('a.jpg', 'application/pdf'))).toBeNull()
  })

  it('returns null for unsupported images and non-images', () => {
    expect(imageMimeFor(file('a.svg', 'image/svg+xml'))).toBeNull()
    expect(imageMimeFor(file('a.heic', 'image/heic'))).toBeNull()
    expect(imageMimeFor(file('a.heic', ''))).toBeNull()
    expect(imageMimeFor(file('notes.md', ''))).toBeNull()
    expect(imageMimeFor(file('noext', ''))).toBeNull()
  })
})

describe('isLargeDocument', () => {
  it('falls back to the fixed char count when the context window is unknown', () => {
    expect(isLargeDocument(DOCUMENT_LARGE_CHARS, null)).toBe(false)
    expect(isLargeDocument(DOCUMENT_LARGE_CHARS + 1, null)).toBe(true)
    expect(isLargeDocument(DOCUMENT_LARGE_CHARS - 1, null)).toBe(false)
  })

  it('warns far below 200K chars on a small-context model', () => {
    // 8K-token window → warn once est tokens exceed floor(8000 * 0.5) = 4000,
    // i.e. > 16,000 chars — well below the 200K-char fixed fallback, so the
    // warn is reachable before the hard block on a small window.
    const window = 8_000
    expect(isLargeDocument(20_000, window)).toBe(true)
    expect(isLargeDocument(DOCUMENT_LARGE_CHARS, window)).toBe(true)
  })

  it('does not over-warn on a large-context model', () => {
    // 200K-token window → threshold floor(200000 * 0.5) = 100,000 tokens,
    // i.e. 400,000 chars. A 200K-char doc (~50K tokens) is not large here.
    const window = 200_000
    expect(isLargeDocument(DOCUMENT_LARGE_CHARS, window)).toBe(false)
    expect(isLargeDocument(500_000, window)).toBe(true)
  })

  it('is strict at the floor(contextWindow * ratio) token boundary', () => {
    const window = 32_000
    const thresholdTokens = Math.floor(window * DOCUMENT_LARGE_CONTEXT_RATIO) // 16,000
    // est tokens = ceil(chars / 4); exactly at the threshold is not large.
    expect(isLargeDocument(thresholdTokens * 4, window)).toBe(false)
    // One char over flips ceil to threshold + 1 → large.
    expect(isLargeDocument(thresholdTokens * 4 + 1, window)).toBe(true)
  })
})
