// The two heavy office-document parsers — DOCX via mammoth, XLSX via SheetJS —
// factored to operate on a raw `ArrayBuffer` so the same code runs in the
// dedicated extraction worker (the normal path) and as a main-thread fallback
// when a Worker can't be constructed. Both libs are dynamically imported on
// first use so their bundles stay out of the initial graph (mirrors the lazy
// imports the extractors had when they lived in extract-document.ts).

import { serializeSheetsCsv } from './extract-sheets'

// The part of mammoth this module calls. Its bundled type defs omit
// `convertToMarkdown` (only convertToHtml/extractRawText are declared).
interface Mammoth {
  convertToMarkdown(
    input: { arrayBuffer: ArrayBuffer },
    options: { convertImage: unknown },
  ): Promise<{ value: string }>
  images: {
    imgElement(fn: (image: { altText?: string }) => { src: string; alt: string }): unknown
  }
}

// An image's place in mammoth's output, by its index in the alt texts the
// conversion collected. mammoth's default inlines every image as a base64
// data URI: 98.7% of the text of a sample of real DOCX files was images.
// Letters, digits and a colon only: mammoth 1.13 escapes the src as well, so
// a `-` here came out as `\-` and the placeholder stopped matching.
const IMAGE_SRC = 'zsdocximage:'

// One pass over the Markdown: an image placeholder, or one of the characters
// mammoth's Markdown writer backslash-escapes in text (its `escapeMarkdown`:
// the backslash itself, then these). Undoing exactly that set gives the text
// as written, so a key in a document reads as it does on disk (`sk-…`, not
// `sk\-…`) and the folder connector's redaction patterns can match it. Text
// can't forge a placeholder: mammoth escapes a typed `![` as `\!\[`, and the
// escape branch matches there first.
const DOCX_TOKEN = /!\[\]\(zsdocximage:(\d+)\)|\\([\\`*_{}[\]()#+\-.!<>&])/g

/** mammoth's Markdown with its text escapes undone and images as `[image: alt]`. */
export function plainDocxMarkdown(markdown: string, alts: readonly string[]): string {
  return markdown.replace(DOCX_TOKEN, (_match, image: string | undefined, char: string) => {
    if (image === undefined) return char
    // One line, and no brackets of its own: the placeholder's end is its
    // first `]`, for anything reading it back (an image-only document).
    const alt = (alts[Number(image)] ?? '').replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim()
    return alt === '' ? '[image]' : `[image: ${alt}]`
  })
}

export async function extractDocxBuffer(buffer: ArrayBuffer): Promise<string> {
  // Markdown over raw text: preserves headings/lists for model comprehension and
  // future chunking. `messages` (ignored) carries non-fatal conversion warnings.
  const mammoth = (await import('mammoth')) as unknown as Mammoth
  const alts: string[] = []
  const { value } = await mammoth.convertToMarkdown(
    { arrayBuffer: buffer },
    {
      // The image's bytes are never read: only its alt text is kept.
      convertImage: mammoth.images.imgElement((image) => {
        alts.push(image.altText ?? '')
        return { src: `${IMAGE_SRC}${alts.length - 1}`, alt: '' }
      }),
    },
  )
  return plainDocxMarkdown(value, alts).trim()
}

export async function extractXlsxBuffer(buffer: ArrayBuffer): Promise<string> {
  const XLSX = await import('xlsx')
  const wb = XLSX.read(new Uint8Array(buffer), { type: 'array' })
  // All sheets in workbook order; the context-window gate handles overflow
  // (compact/block) rather than truncating here. `blankrows: false` drops empty
  // rows so wholly-empty sheets serialize to '' and get filtered out.
  const sheets = wb.SheetNames.map(
    (name) => [name, XLSX.utils.sheet_to_csv(wb.Sheets[name], { blankrows: false })] as const,
  )
  return serializeSheetsCsv(sheets)
}
