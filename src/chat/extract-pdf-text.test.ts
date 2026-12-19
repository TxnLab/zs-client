// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { syntheticPdf } from '../connectors/folder/test-documents'
import { pdfText } from './extract-pdf-text'

// pdf.js's legacy build runs under Node with its worker disabled (it parses
// in-thread); the text assembly under test is the same code either way.
async function open(bytes: Uint8Array) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  return pdfjs.getDocument({ data: bytes, verbosity: 0 })
}

describe('pdfText', () => {
  it("joins a page's text runs with spaces and pages with a blank line", async () => {
    const task = await open(syntheticPdf([['Hello (world)', 'second run'], ['page two']]))
    try {
      expect(await pdfText(await task.promise)).toBe('Hello (world) second run\n\npage two')
    } finally {
      await task.destroy()
    }
  })

  it('gives an empty string for a PDF with no text layer', async () => {
    const task = await open(syntheticPdf([[]]))
    try {
      expect(await pdfText(await task.promise)).toBe('')
    } finally {
      await task.destroy()
    }
  })
})
