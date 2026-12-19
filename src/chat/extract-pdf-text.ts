// How a parsed PDF becomes text: every page's text items joined by spaces,
// pages separated by a blank line. Shared by the chat attachment path
// (extract-document.ts, on the page) and the local-folder connector (in its
// worker), so both read a PDF the same way. DOM-free: only pdf.js's document
// proxy, which each caller loads and sets up for its own context.

import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'

// pdf.js's own typed failures (BaseException subclasses, which set `.name`)
// describe the *document*, not the environment — "No password given", "Invalid
// PDF structure". Those messages are more useful than any generic message we
// could write, so callers pass them through untouched.
export const PDFJS_DOCUMENT_ERRORS: ReadonlySet<string> = new Set([
  'PasswordException',
  'InvalidPDFException',
  'MissingPDFException',
  'UnexpectedResponseException',
  'ResponseException',
])

/**
 * Extract a page's text by draining `streamTextContent()` with a manual reader
 * loop instead of the convenience `getTextContent()`.
 *
 * pdf.js implements `getTextContent()` internally as `for await (const … of
 * <ReadableStream>)`. Async iteration over a native `ReadableStream`
 * (`ReadableStream.prototype[Symbol.asyncIterator]`) ships in Chromium and
 * Firefox but NOT in WebKit — still absent in Safari 26 — so on every iOS
 * device that `for await` throws "undefined is not a function". A missing
 * native platform feature can't be transpiled in, which is why the legacy
 * build didn't help. `getReader()` is supported everywhere; only the
 * async-iterator sugar is missing, so we read the same stream by hand.
 * The streamed chunks carry the same `items` shape `getTextContent`
 * accumulates, so the extracted text is identical.
 */
export async function readPageText(page: PDFPageProxy): Promise<string> {
  const reader = page.streamTextContent().getReader()
  const strings: string[] = []
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      for (const it of value.items) {
        if ('str' in it) strings.push(it.str)
      }
    }
  } finally {
    reader.releaseLock()
  }
  return strings.join(' ')
}

export async function pdfText(doc: PDFDocumentProxy): Promise<string> {
  const pages: string[] = []
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i)
    pages.push(await readPageText(page))
  }
  return pages.join('\n\n').trim()
}
