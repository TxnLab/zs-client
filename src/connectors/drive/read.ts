// How each kind of Drive file becomes text, and how that text is shown to the
// model. Pure: the runtime does the fetching.
//
// Google's own formats are exported (Docs and Slides as plain text, Sheets as
// CSV, which Drive limits to the first sheet); stored files are downloaded and
// go through the same extraction as a chat attachment. Line numbers come from
// one split of the whole text, so `startLine` / `endLine` mean the same lines
// on every read of the same version.

import type { DocumentMime } from '../../state/conversation/response-item.ts'
import { READ_WINDOW_CHARS, windowLines } from '../read-window.ts'

export const GOOGLE_DOC = 'application/vnd.google-apps.document'
export const GOOGLE_SHEET = 'application/vnd.google-apps.spreadsheet'
export const GOOGLE_SLIDES = 'application/vnd.google-apps.presentation'

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/** A stored file larger than this is refused before it is downloaded. */
export const DRIVE_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024
/** Drive's own export limit is 10 MB; this is the stream guard behind it. */
export const DRIVE_MAX_EXPORT_BYTES = 10 * 1024 * 1024
export const DRIVE_READ_CHARS = READ_WINDOW_CHARS

export type ReadPlan =
  | { how: 'export'; mime: 'text/plain' | 'text/csv'; label: string; note?: string }
  | { how: 'download'; as: DocumentMime; label: string }
  | { how: 'unsupported'; label: string }

const DOWNLOADS: Readonly<Record<string, { as: DocumentMime; label: string }>> = {
  'application/pdf': { as: 'application/pdf', label: 'PDF' },
  [DOCX]: { as: DOCX, label: 'Word document' },
  [XLSX]: { as: XLSX, label: 'Excel workbook' },
  'text/html': { as: 'text/html', label: 'HTML' },
  'text/csv': { as: 'text/csv', label: 'CSV' },
  'text/plain': { as: 'text/plain', label: 'Text' },
  'text/markdown': { as: 'text/markdown', label: 'Markdown' },
  'text/x-markdown': { as: 'text/markdown', label: 'Markdown' },
}

/** What the Picker offers: exactly the types a read can handle. */
export const PICKABLE_MIME_TYPES: readonly string[] = [
  GOOGLE_DOC,
  GOOGLE_SHEET,
  GOOGLE_SLIDES,
  ...Object.keys(DOWNLOADS),
]

export function readPlan(mimeType: string): ReadPlan {
  switch (mimeType) {
    case GOOGLE_DOC:
      return { how: 'export', mime: 'text/plain', label: 'Google Doc' }
    case GOOGLE_SHEET:
      return {
        how: 'export',
        mime: 'text/csv',
        label: 'Google Sheet',
        note: 'Sheet: first sheet only (Google Drive exports one sheet as CSV).',
      }
    case GOOGLE_SLIDES:
      return { how: 'export', mime: 'text/plain', label: 'Google Slides' }
  }
  const download = Object.hasOwn(DOWNLOADS, mimeType) ? DOWNLOADS[mimeType] : undefined
  if (download) return { how: 'download', ...download }
  return { how: 'unsupported', label: typeLabel(mimeType) }
}

export function typeLabel(mimeType: string): string {
  switch (mimeType) {
    case GOOGLE_DOC:
      return 'Google Doc'
    case GOOGLE_SHEET:
      return 'Google Sheet'
    case GOOGLE_SLIDES:
      return 'Google Slides'
    case 'application/vnd.google-apps.folder':
      return 'Folder'
    case 'application/vnd.google-apps.form':
      return 'Google Form'
    case 'application/vnd.google-apps.drawing':
      return 'Google Drawing'
  }
  if (Object.hasOwn(DOWNLOADS, mimeType)) return DOWNLOADS[mimeType].label
  if (mimeType.startsWith('image/')) return 'Image'
  if (mimeType.startsWith('video/')) return 'Video'
  if (mimeType.startsWith('audio/')) return 'Audio'
  return mimeType
}

export function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split(/\r\n|\r|\n/)
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

function oneLine(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, ' ')
}

export interface ReadHeader {
  name: string
  label: string
  modifiedTime: string | null
  link: string | null
  note?: string
}

export type Formatted =
  | { ok: true; text: string }
  | { ok: false; reason: 'empty' }
  | { ok: false; reason: 'bad-range'; lines: number }

/**
 * The header, then the requested lines, cut at a line boundary once the whole
 * would pass `budget` (DRIVE_READ_CHARS unless the turn budget allows more),
 * with a note that names the next line to read.
 */
export function formatRead(
  header: ReadHeader,
  text: string,
  range: { startLine?: number; endLine?: number },
  budget = DRIVE_READ_CHARS,
): Formatted {
  const lines = splitLines(text)
  if (lines.length === 0) return { ok: false, reason: 'empty' }
  const start = range.startLine ?? 1
  const end = Math.min(range.endLine ?? lines.length, lines.length)
  if (start > lines.length || end < start) {
    return { ok: false, reason: 'bad-range', lines: lines.length }
  }
  const head = [
    // One line, whatever the name holds: a file name is the user's (or a
    // sharer's) text, and a newline in it could plant a Link row of its own.
    `File: ${oneLine(header.name)}`,
    `Type: ${header.label}`,
    ...(header.modifiedTime ? [`Modified: ${header.modifiedTime}`] : []),
    ...(header.link ? [`Link: ${header.link}`] : []),
    ...(header.note ? [header.note] : []),
  ]
  // Room for the Lines row and the note, whose digits are known up front.
  const reserve = 160 + head.join('\n').length
  const room = Math.max(0, budget - reserve)
  const w = windowLines(lines, start, end, room, 'drive__read')
  const body = [...head, `Lines: ${start}–${w.last} of ${lines.length}`, '', w.text]
  if (w.note) body.push('', w.note)
  return { ok: true, text: body.join('\n') }
}
