import { CHARS_PER_TOKEN } from './context-window'
import type { DocumentMime, ImageMime } from '../state/conversation/response-item'

export const ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024
export const ATTACHMENT_WARN_BYTES = 5 * 1024 * 1024
// Absolute soft pre-warn fallback (chars ≈ tokens × 4): used only when the
// active model's context window is unknown (probe-silent). When the window IS
// known, the warn scales to it instead — see isLargeDocument below.
export const DOCUMENT_LARGE_CHARS = 200 * 1000
// Soft pre-warn fraction: flag a single document "(large)" once its estimated
// tokens exceed this share of the active model's context window. Held below the
// auto-compaction trigger (AUTO_COMPACTION_TRIGGER_RATIO = 0.8) and the 100%
// hard block so warn → compact → block stay correctly ordered, even on
// small-context models where a fixed char count would never warn before the
// block trips. Non-blocking — the real allow/compact/block enforcement is
// context-window.ts at send time.
export const DOCUMENT_LARGE_CONTEXT_RATIO = 0.5

// Whether a staged document's extracted text is "large" enough to soft-warn.
// With a known context window, compare estimated tokens (chars ÷ CHARS_PER_TOKEN)
// against DOCUMENT_LARGE_CONTEXT_RATIO of it; otherwise fall back to the fixed
// DOCUMENT_LARGE_CHARS char count.
export function isLargeDocument(textLength: number, contextWindow: number | null): boolean {
  if (contextWindow === null) return textLength > DOCUMENT_LARGE_CHARS
  const estTokens = Math.ceil(textLength / CHARS_PER_TOKEN)
  return estTokens > Math.floor(contextWindow * DOCUMENT_LARGE_CONTEXT_RATIO)
}
const IMAGE_TYPE_MIME: Readonly<Record<string, ImageMime>> = {
  'image/png': 'image/png',
  'image/jpeg': 'image/jpeg',
  'image/webp': 'image/webp',
  'image/gif': 'image/gif',
}
const IMAGE_EXT_MIME: Readonly<Record<string, ImageMime>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
}

// Resolve a file to one of the four supported image MIMEs, or null. Mirrors
// documentMimeFor's declared-type-then-extension shape, but with a deliberately
// narrower fallback condition: the extension is only consulted when the browser
// declared nothing usable. Android's Storage Access Framework hands back files
// with an empty or `application/octet-stream` type depending on the
// DocumentsProvider, which a strict MIME equality check drops as "unsupported".
// Falling back unconditionally would go too far the other way and misclassify a
// file whose real type disagrees with its name.
export function imageMimeFor(file: File): ImageMime | null {
  const byType = IMAGE_TYPE_MIME[file.type]
  if (byType) return byType
  if (file.type !== '' && file.type !== 'application/octet-stream') return null
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  return IMAGE_EXT_MIME[ext] ?? null
}

// Rung-1 document formats. MIME reporting for these is unreliable across
// browsers (a `.md` file often arrives as `''` or `text/markdown`), so
// documentMimeFor resolves the canonical DocumentMime from the file's type
// first and falls back to its extension.
const DOCUMENT_EXT_MIME: Readonly<Record<string, DocumentMime>> = {
  pdf: 'application/pdf',
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  text: 'text/plain',
  html: 'text/html',
  htm: 'text/html',
  csv: 'text/csv',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}
// Short format label for each DocumentMime — the inverse of the canonical
// MIME map, used by diagnostics (document:context-fit journal events) so the
// rung-2 signal records a terse format enum rather than the long MIME string.
export type DocumentFormat = 'pdf' | 'docx' | 'xlsx' | 'csv' | 'md' | 'txt' | 'html'
export const DOCUMENT_MIME_FORMAT: Readonly<Record<DocumentMime, DocumentFormat>> = {
  'application/pdf': 'pdf',
  'text/markdown': 'md',
  'text/plain': 'txt',
  'text/html': 'html',
  'text/csv': 'csv',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
}
const DOCUMENT_TYPE_MIME: Readonly<Record<string, DocumentMime>> = {
  'application/pdf': 'application/pdf',
  'text/markdown': 'text/markdown',
  'text/plain': 'text/plain',
  'text/html': 'text/html',
  'text/csv': 'text/csv',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}

// `accept` fragments for the file picker. Both MIME types and extensions are
// advertised for every format — browser MIME reporting is unreliable, and some
// pickers match on one and some on the other.
const IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,.png,.jpg,.jpeg,.webp,.gif'
const DOCUMENT_ACCEPT =
  'application/pdf,text/markdown,text/plain,text/html,text/csv,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,.pdf,.md,.markdown,.txt,.html,.htm,.csv,.docx,.xlsx'

// The single accept list — the SAME for every model, regardless of what the
// active one can consume. This used to be capability-gated (images offered only
// to models declaring image input), which was intended as a soft picker hint but
// behaves as a hard gate on Android: Chrome picks its picker UI from the MIME
// filter, so a documents-only `accept` opens the SAF document browser instead of
// the Camera/Files intent chooser AND greys out the user's images inside it —
// no error, no explanation. Capability is communicated after selection, as a
// composer notice (see use-composer-notice.ts entry 9), never by filtering the
// picker.
export const ATTACHMENT_ACCEPT = `${IMAGE_ACCEPT},${DOCUMENT_ACCEPT}`

export function documentMimeFor(file: File): DocumentMime | null {
  const byType = DOCUMENT_TYPE_MIME[file.type]
  if (byType) return byType
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  return DOCUMENT_EXT_MIME[ext] ?? null
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

export function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'))
    reader.readAsDataURL(blob)
  })
}

export interface PendingImage {
  kind: 'image'
  id: string
  mime: ImageMime
  dataUrl: string
  bytes: number
}

// A staged document chip. Extraction is async, so the chip first appears as
// `extracting`, then flips to `ready` (with `text`) or `error`. Only `ready`
// documents are sendable. `large` is the soft pre-warn flag (see
// DOCUMENT_LARGE_CHARS); `bytes` is the original file size for display.
export interface PendingDocument {
  kind: 'document'
  id: string
  name: string
  mime: DocumentMime
  bytes: number
  status: 'extracting' | 'ready' | 'error'
  text?: string
  error?: string
  large?: boolean
}

export type PendingAttachment = PendingImage | PendingDocument
