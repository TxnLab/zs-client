// HTML to text, twice over: `extractHtml` on the page (the chat attachment
// path, the browser's own DOMParser) and `htmlToText` anywhere (the
// local-folder connector's worker has no DOM, so it parses with parse5, a
// WHATWG-conformant parser). Both trees go through the one walk below, so the
// two paths give the same text by construction; a shared table test
// (extract-html.test.ts) holds them to it.

/**
 * Elements whose content never counts as the page's text: script and style
 * bodies are code, `noscript` duplicates the page for a browser without
 * scripts, and `template` is inert markup. Beyond being noise that costs
 * tokens, they are where instructions can hide from a reader of the page.
 */
export const HTML_DROPPED_ELEMENTS: readonly string[] = ['script', 'style', 'noscript', 'template']

const DROPPED: ReadonlySet<string> = new Set(HTML_DROPPED_ELEMENTS)

/**
 * Elements that start a line of their own. `textContent` runs neighbouring
 * blocks together, and a minified page (most saved pages) has no whitespace
 * between them: `<li>abandon</li><li>ability</li>` would read `abandonability`,
 * and `<td>AKIA…</td><td>Prod</td>` a key glued to the next word, which no
 * word-bounded pattern (search, or the folder's secret redaction) can match.
 */
const BLOCK: ReadonlySet<string> = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'caption',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'tbody',
  'tfoot',
  'thead',
  'tr',
  'ul',
])

/** Table cells sit side by side: a space between them. */
const CELL: ReadonlySet<string> = new Set(['td', 'th'])

export function normalizeHtmlText(text: string): string {
  return text.replace(/\n{3,}/g, '\n\n').trim()
}

/** How the walk reads one kind of tree: DOMParser's, or parse5's. */
interface Tree<N> {
  /** A text node's text; null for anything else. */
  text(node: N): string | null
  /** An element's lower-case name; null for comments, doctypes and the like. */
  element(node: N): string | null
  kids(node: N): ArrayLike<N> | undefined
}

class Break {
  constructor(readonly text: string) {}
}

/**
 * The text under `root`, in document order: dropped elements skipped, a line
 * break around each block and at <br>, a space around each cell. Iterative,
 * so deep nesting can't overflow the stack.
 */
function walkText<N extends object>(root: N, tree: Tree<N>): string {
  const out: string[] = []
  const stack: Array<N | Break> = [root]
  while (stack.length > 0) {
    const item = stack.pop()!
    if (item instanceof Break) {
      out.push(item.text)
      continue
    }
    const text = tree.text(item)
    if (text !== null) {
      out.push(text)
      continue
    }
    const name = tree.element(item)
    if (name === null) continue
    if (item !== root) {
      if (DROPPED.has(name)) continue
      if (name === 'br') {
        out.push('\n')
        continue
      }
      const edge = BLOCK.has(name) ? '\n' : CELL.has(name) ? ' ' : ''
      if (edge !== '') {
        out.push(edge)
        stack.push(new Break(edge))
      }
    }
    const kids = tree.kids(item)
    if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i])
  }
  return out.join('')
}

const TEXT_NODE = 3
const ELEMENT_NODE = 1

const DOM: Tree<Node> = {
  text: (n) => (n.nodeType === TEXT_NODE ? (n.nodeValue ?? '') : null),
  element: (n) => (n.nodeType === ELEMENT_NODE ? (n as Element).localName : null),
  kids: (n) => n.childNodes,
}

/** Page-only: needs DOMParser. */
export function extractHtml(raw: string): string {
  const body = new DOMParser().parseFromString(raw, 'text/html').body
  return body ? normalizeHtmlText(walkText<Node>(body, DOM)) : ''
}

// The parse5 default tree, as far as this walk reads it.
interface P5Node {
  nodeName: string
  value?: string
  childNodes?: P5Node[]
}

const P5: Tree<P5Node> = {
  text: (n) => (n.nodeName === '#text' ? (n.value ?? '') : null),
  element: (n) => (n.nodeName.startsWith('#') ? null : n.nodeName),
  kids: (n) => n.childNodes,
}

/** The first element named `name` under `root`, in document order, outside dropped elements. */
function first(root: P5Node, name: string): P5Node | null {
  const stack: P5Node[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.nodeName === name) return node
    if (node !== root && DROPPED.has(node.nodeName)) continue
    const kids = node.childNodes
    if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i])
  }
  return null
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

export interface HtmlText {
  text: string
  /** The first <h1>, else <title>; absent when neither has text. */
  title?: string
}

export async function htmlToText(raw: string): Promise<HtmlText> {
  // Loaded here, not at the top: only the folder connector's worker calls this.
  const { parse } = await import('parse5')
  // A DOMParser document has scripting disabled, which decides how
  // <noscript> parses; parse5 must match it.
  const doc = parse(raw, { scriptingEnabled: false }) as unknown as P5Node
  const html = doc.childNodes?.find((n) => n.nodeName === 'html')
  // `document.body` is the <body>, or a <frameset> in its place.
  const body = html?.childNodes?.find((n) => n.nodeName === 'body' || n.nodeName === 'frameset')
  if (!html || !body) return { text: '' }
  const text = normalizeHtmlText(walkText(body, P5))
  const h1 = first(body, 'h1')
  const head = html.childNodes?.find((n) => n.nodeName === 'head')
  const titleEl = head ? first(head, 'title') : null
  const title = oneLine(h1 ? walkText(h1, P5) : '') || oneLine(titleEl ? walkText(titleEl, P5) : '')
  return title ? { text, title } : { text }
}
