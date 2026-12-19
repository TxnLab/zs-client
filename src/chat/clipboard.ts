// Clipboard helpers shared between the image-thumbnail hover menu and
// the message-footer Copy button. Both surfaces need to write image
// data alongside (or instead of) plain text — see `copyMessageToClipboard`.

import rehypeStringify from 'rehype-stringify'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import remarkRehype from 'remark-rehype'
import { unified, type Plugin } from 'unified'

import { type ImageItem, type ImageMime } from '../state/conversation/response-item'
import { writeRichText } from './clipboard-text'

// Code-block copy helpers live in the dependency-free clipboard-text module so
// callers that only copy code don't pull this file's markdown pipeline into
// their bundle. Re-exported here so existing importers keep working.
export { codeBlockToHtml, copyCodeBlockToClipboard } from './clipboard-text'

// Allow http(s), mailto, xmpp, irc(s), and relative/fragment URLs; blank out
// everything else (javascript:, data:, vbscript:). Mirrors react-markdown's
// `defaultUrlTransform` so the clipboard's `text/html` neutralizes link/image
// targets the same way the live chat renderer does — assistant text is model
// output, and a prompt-injected `[x](javascript:…)` would otherwise travel
// into the paste target with its dangerous href intact.
const SAFE_URL_PROTOCOL = /^(?:https?|ircs?|mailto|xmpp):$/i

function sanitizeUrl(value: string): string {
  const colon = value.indexOf(':')
  if (colon === -1) return value // relative URL or bare fragment
  const slash = value.indexOf('/')
  const question = value.indexOf('?')
  const hash = value.indexOf('#')
  // A ':' that falls after a path/query/fragment delimiter isn't a protocol
  // (e.g. `/a:b`, `foo?x:y`), so the URL is relative and safe to keep.
  if (
    (slash !== -1 && colon > slash) ||
    (question !== -1 && colon > question) ||
    (hash !== -1 && colon > hash)
  ) {
    return value
  }
  return SAFE_URL_PROTOCOL.test(value.slice(0, colon + 1)) ? value : ''
}

interface HastNode {
  type: string
  tagName?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

// rehype pass: blank out unsafe href/src on links and media in the hast tree.
const rehypeSafeUrls: Plugin<[], HastNode> = () => (tree) => {
  const walk = (node: HastNode) => {
    const props = node.properties
    if (node.type === 'element' && props) {
      if (node.tagName === 'a' && typeof props.href === 'string') {
        props.href = sanitizeUrl(props.href)
      }
      if ((node.tagName === 'img' || node.tagName === 'source') && typeof props.src === 'string') {
        props.src = sanitizeUrl(props.src)
      }
    }
    node.children?.forEach(walk)
  }
  walk(tree)
}

// Serialize assistant markdown to clean, semantic HTML for the clipboard's
// `text/html` flavor. Deliberately omits the live renderer's `rehype-highlight`
// and `rehype-katex` passes: syntax-highlight colors and KaTeX layout depend on
// CSS the paste target won't have, so they'd paste as broken markup. Math is
// left as literal `$...$` text and code keeps monospace via <pre><code>.
// `remark-rehype` drops raw HTML by default, which is also the safe choice here.
// Runs synchronously so callers stay inside the user-gesture tick (Safari
// rejects clipboard writes that escape it).
const markdownHtmlProcessor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkBreaks)
  .use(remarkRehype)
  .use(rehypeSafeUrls)
  .use(rehypeStringify)

export function markdownToHtml(markdown: string): string {
  return String(markdownHtmlProcessor.processSync(markdown))
}

export async function dataUrlToBlob(dataUrl: string, mime: ImageMime): Promise<Blob> {
  const response = await fetch(dataUrl)
  const blob = await response.blob()
  // `blob.type` may be empty when the data URL omits the mime header on
  // some engines; force the declared mime so the download filename and
  // clipboard type match the source-of-truth `mime` field.
  return blob.type === mime ? blob : new Blob([await blob.arrayBuffer()], { type: mime })
}

// Convert any image blob to PNG via a canvas. The ClipboardItem API only
// reliably accepts PNG across Chromium and WebKit; JPEG/WEBP/GIF must
// round-trip through the canvas to write to the OS clipboard.
export async function blobToPngBlob(src: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(src)
  const canvas =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(bitmap.width, bitmap.height)
      : Object.assign(document.createElement('canvas'), {
          width: bitmap.width,
          height: bitmap.height,
        })
  const ctx = canvas.getContext('2d') as
    | OffscreenCanvasRenderingContext2D
    | CanvasRenderingContext2D
    | null
  if (!ctx) throw new Error('canvas 2d context unavailable')
  ctx.drawImage(bitmap, 0, 0)
  bitmap.close?.()
  if ('convertToBlob' in canvas) {
    return await canvas.convertToBlob({ type: 'image/png' })
  }
  return await new Promise<Blob>((resolve, reject) => {
    ;(canvas as HTMLCanvasElement).toBlob(
      (b) => (b ? resolve(b) : reject(new Error('toBlob returned null'))),
      'image/png',
    )
  })
}

// Copy an assistant reply to the clipboard. Behavior:
//   - text-only → single ClipboardItem carrying `text/html` (rich-text
//     editors paste formatted) and `text/plain`. `richText` (when given)
//     is the markdown serialized into the HTML flavor, while `text` stays
//     the plain fallback — this lets the rich version carry the composed
//     citation links the user sees while plain paste keeps clean prose.
//     Falls back to writeText when ClipboardItem.write is unavailable.
//   - image (with or without text) → single ClipboardItem carrying
//     `image/png` and, when present, `text/plain`. Multi-MIME items let
//     the pasting app pick whichever it can render.
// When multiple images are supplied we pick the last one — for
// regeneration variants that's the canonical "final" reply.
// Returns true on success so callers can drive the copied-indicator UI.
export async function copyMessageToClipboard(args: {
  text: string
  images: ImageItem[]
  richText?: string
}): Promise<boolean> {
  const { text, images, richText } = args
  if (typeof navigator === 'undefined' || !navigator.clipboard) return false

  if (images.length === 0) {
    if (!text) return false
    return writeRichText(text, markdownToHtml(richText ?? text))
  }

  if (!navigator.clipboard.write) return false
  try {
    const image = images[images.length - 1]
    const src = await dataUrlToBlob(image.dataUrl, image.mime)
    const png = image.mime === 'image/png' ? src : await blobToPngBlob(src)
    const payload: Record<string, Blob> = { 'image/png': png }
    if (text) payload['text/plain'] = new Blob([text], { type: 'text/plain' })
    await navigator.clipboard.write([new ClipboardItem(payload)])
    return true
  } catch {
    return false
  }
}
