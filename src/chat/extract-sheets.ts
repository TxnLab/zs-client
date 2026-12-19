// Pure xlsx serialization shape, factored out of extract-document.ts so both
// the extraction worker (src/chat/worker/extract.worker.ts) and the unit test
// can import it without pulling in the DOMParser / pdf.js paths or creating an
// `extract-document ⇄ worker` import cycle. No runtime dependencies — the
// multi-sheet shape stays unit-testable without loading SheetJS.

// Label each non-empty sheet with a `# Sheet: <name>` heading and join the CSV
// blocks. The `<document name="book.xlsx">` wrapper already labels the file; this
// labels each sub-section so a multi-sheet workbook stays unambiguous.
export function serializeSheetsCsv(sheets: ReadonlyArray<readonly [string, string]>): string {
  return sheets
    .map(([name, csv]) => [name, csv.trim()] as const)
    .filter(([, csv]) => csv.length > 0)
    .map(([name, csv]) => `# Sheet: ${name}\n${csv}`)
    .join('\n\n')
    .trim()
}
