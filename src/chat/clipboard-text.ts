// Plain-text / code clipboard helpers, with NO markdown-pipeline dependency.
// Split out of clipboard.ts so surfaces that only copy a code block (the chat
// code-block button, the marketing developer snippet) don't pull remark/rehype/
// unified into their bundle — clipboard.ts's markdownToHtml constructs that
// pipeline at module load, and the landing page (/) statically imports the
// marketing sections. The richer copyMessageToClipboard still lives in
// clipboard.ts and reuses writeRichText from here.

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// Wrap raw code in a minimal <pre><code> block for the clipboard's `text/html`
// flavor, so pasting a fenced code section into a rich-text target keeps the
// monospace block and verbatim whitespace (<pre> preserves it). No syntax-
// highlight CSS travels with the clipboard, matching markdownToHtml's plain
// treatment of code; the optional `language` only sets the conventional class.
export function codeBlockToHtml(code: string, language?: string): string {
  const cls = language ? ` class="language-${escapeHtml(language)}"` : ''
  return `<pre><code${cls}>${escapeHtml(code)}</code></pre>`
}

// Write a dual-flavor text payload — `text/html` (rich) plus a `text/plain`
// fallback — as one ClipboardItem, degrading to writeText when
// ClipboardItem.write is unavailable or rejects (older Safari, unsupported
// MIME). Callers must guard `navigator.clipboard` before calling.
export async function writeRichText(plain: string, html: string): Promise<boolean> {
  if (navigator.clipboard.write) {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([plain], { type: 'text/plain' }),
        }),
      ])
      return true
    } catch {
      // Fall through to writeText below.
    }
  }
  try {
    await navigator.clipboard.writeText(plain)
    return true
  } catch {
    return false
  }
}

// Copy a single fenced code block to the clipboard, formatted (monospace
// <pre><code>) in `text/html` and raw in `text/plain` so editors/terminals
// still paste runnable code. Mirrors the message Copy button's dual-flavor
// behavior. Returns true on success so the button can drive its copied state.
export async function copyCodeBlockToClipboard(code: string, language?: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard) return false
  if (!code) return false
  return writeRichText(code, codeBlockToHtml(code, language))
}
