import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { codeBlockToHtml, copyCodeBlockToClipboard, markdownToHtml } from './clipboard'

describe('markdownToHtml', () => {
  it('serializes common markdown to semantic HTML', () => {
    const html = markdownToHtml('# Title\n\nSome **bold** and *italic* and `inline`.')
    expect(html).toContain('<h1>Title</h1>')
    expect(html).toContain('<strong>bold</strong>')
    expect(html).toContain('<em>italic</em>')
    expect(html).toContain('<code>inline</code>')
  })

  it('renders lists', () => {
    const html = markdownToHtml('- one\n- two')
    expect(html).toContain('<ul>')
    expect(html).toContain('<li>one</li>')
    expect(html).toContain('<li>two</li>')
  })

  it('renders GFM tables', () => {
    const html = markdownToHtml('| A | B |\n|---|---|\n| 1 | 2 |')
    expect(html).toContain('<table>')
    expect(html).toContain('<th>A</th>')
    expect(html).toContain('<td>1</td>')
  })

  it('renders fenced code as <pre><code>', () => {
    const html = markdownToHtml('```js\nconst x = 1\n```')
    expect(html).toContain('<pre><code')
    expect(html).toContain('const x = 1')
  })

  it('drops raw HTML tags, leaving inner text inert', () => {
    // remark-rehype strips the raw element; surviving text content is inert
    // (no executable tag), which is the safety property that matters.
    const html = markdownToHtml('hello <script>alert(1)</script> world')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('</script>')
    expect(html).toContain('<p>hello alert(1) world</p>')
  })

  it('leaves math as literal $...$ text (no KaTeX markup)', () => {
    const html = markdownToHtml('Euler: $e^{i\\pi}+1=0$')
    expect(html).toContain('$e^{i\\pi}+1=0$')
    expect(html).not.toContain('katex')
  })

  it('preserves safe link protocols', () => {
    expect(markdownToHtml('[x](https://example.com)')).toContain('href="https://example.com"')
    expect(markdownToHtml('[x](mailto:a@b.com)')).toContain('href="mailto:a@b.com"')
    expect(markdownToHtml('[x](/relative/path)')).toContain('href="/relative/path"')
    expect(markdownToHtml('[x](#frag)')).toContain('href="#frag"')
  })

  it('blanks out javascript:/data:/vbscript: link targets', () => {
    expect(markdownToHtml('[x](javascript:alert(1))')).not.toContain('javascript:')
    expect(markdownToHtml('[x](vbscript:msgbox(1))')).not.toContain('vbscript:')
    const img = markdownToHtml('![x](data:text/html,<script>alert(1)</script>)')
    expect(img).not.toContain('data:text/html')
  })

  it('renders composed citation markers as clickable superscript links', () => {
    // Mirrors composeAssistantText output: superscript link text, angle-bracket URL.
    const html = markdownToHtml('Claim text[¹](<https://source.example/a>)')
    expect(html).toContain('<a href="https://source.example/a">¹</a>')
  })
})

describe('codeBlockToHtml', () => {
  it('wraps code in <pre><code> with a language class', () => {
    expect(codeBlockToHtml('fmt.Println("hi")', 'go')).toBe(
      '<pre><code class="language-go">fmt.Println(&quot;hi&quot;)</code></pre>',
    )
  })

  it('omits the class when no language is given', () => {
    expect(codeBlockToHtml('x = 1')).toBe('<pre><code>x = 1</code></pre>')
  })

  it('escapes HTML special characters so the code is inert and intact', () => {
    expect(codeBlockToHtml('if a < b && c > d')).toBe(
      '<pre><code>if a &lt; b &amp;&amp; c &gt; d</code></pre>',
    )
  })

  it('preserves newlines and indentation verbatim', () => {
    expect(codeBlockToHtml('line1\n  line2')).toContain('line1\n  line2')
  })
})

describe('copyCodeBlockToClipboard', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard')
  let writeSpy: ReturnType<typeof vi.fn>
  let writeTextSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    writeSpy = vi.fn().mockResolvedValue(undefined)
    writeTextSpy = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { write: writeSpy, writeText: writeTextSpy },
    })
    if (typeof (globalThis as { ClipboardItem?: unknown }).ClipboardItem === 'undefined') {
      class ClipboardItemStub {
        items: Record<string, Blob>
        constructor(items: Record<string, Blob>) {
          this.items = items
        }
      }
      Object.defineProperty(globalThis, 'ClipboardItem', {
        configurable: true,
        value: ClipboardItemStub,
      })
    }
  })

  afterEach(() => {
    if (original) Object.defineProperty(navigator, 'clipboard', original)
  })

  it('writes both text/html (formatted) and text/plain (raw)', async () => {
    const ok = await copyCodeBlockToClipboard('a < b', 'go')
    expect(ok).toBe(true)
    const item = writeSpy.mock.calls[0][0][0] as { items: Record<string, Blob> }
    expect(await item.items['text/plain'].text()).toBe('a < b')
    expect(await item.items['text/html'].text()).toBe(
      '<pre><code class="language-go">a &lt; b</code></pre>',
    )
    expect(writeTextSpy).not.toHaveBeenCalled()
  })

  it('falls back to writeText with the raw code when write rejects', async () => {
    writeSpy.mockRejectedValue(new Error('unsupported'))
    const ok = await copyCodeBlockToClipboard('a < b', 'go')
    expect(ok).toBe(true)
    expect(writeTextSpy).toHaveBeenCalledWith('a < b')
  })

  it('returns false for empty code without touching the clipboard', async () => {
    expect(await copyCodeBlockToClipboard('')).toBe(false)
    expect(writeSpy).not.toHaveBeenCalled()
    expect(writeTextSpy).not.toHaveBeenCalled()
  })
})
