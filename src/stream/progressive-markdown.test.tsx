import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { afterEach, describe, it, expect, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import {
  ProgressiveMarkdown,
  disambiguateDollarSpans,
  normalizeMathFences,
  splitBlocks,
} from './progressive-markdown'

// Unmount each render between tests so screen-level queries (e.g. the Expand
// Drawer, which vaul portals onto document.body) don't see leaked DOM.
afterEach(cleanup)

describe('splitBlocks', () => {
  it('splits on blank lines', () => {
    const { completed, trailing } = splitBlocks('foo\n\nbar\n\nbaz')
    expect(completed).toEqual(['foo', 'bar'])
    expect(trailing).toBe('baz')
  })

  it('keeps fenced code intact across blank lines', () => {
    const text = '```ts\nconst a = 1\n\nconst b = 2\n```\n\nafter'
    const { completed, trailing } = splitBlocks(text)
    expect(completed).toEqual(['```ts\nconst a = 1\n\nconst b = 2\n```'])
    expect(trailing).toBe('after')
  })

  it('keeps a GFM table as a single block', () => {
    const text = '| a | b |\n|---|---|\n| 1 | 2 |\n\nafter'
    const { completed, trailing } = splitBlocks(text)
    expect(completed).toEqual(['| a | b |\n|---|---|\n| 1 | 2 |'])
    expect(trailing).toBe('after')
  })

  it('keeps a $$ display-math block intact across blank lines', () => {
    const text = '$$\nE = mc^2\n\nx = 1\n$$\n\nafter'
    const { completed, trailing } = splitBlocks(text)
    expect(completed).toEqual(['$$\nE = mc^2\n\nx = 1\n$$'])
    expect(trailing).toBe('after')
  })
})

describe('normalizeMathFences', () => {
  it('rewrites $$expr\\n...expr$$ so the markers sit on their own lines', () => {
    expect(normalizeMathFences('$$E = mc^2\nx = 1$$')).toBe('$$\nE = mc^2\nx = 1\n$$')
  })

  it('leaves single-line $$x$$ unchanged', () => {
    expect(normalizeMathFences('$$x$$')).toBe('$$x$$')
  })

  it('leaves already-normalized $$\\n...\\n$$ blocks unchanged', () => {
    const text = '$$\nE = mc^2\n$$'
    expect(normalizeMathFences(text)).toBe(text)
  })
})

describe('disambiguateDollarSpans', () => {
  it('escapes a singleton `$<digit>` currency mention', () => {
    expect(disambiguateDollarSpans('$5 per 1M tokens')).toBe('\\$5 per 1M tokens')
  })

  it('escapes both delimiters of a digit-opened span with no LaTeX commands', () => {
    // GEV case: two currency mentions paired by remark-math into a math span.
    const text =
      'The current declared dividend is **$0.50 per share** and the annual is **$2.00 per share**.'
    expect(disambiguateDollarSpans(text)).toBe(
      'The current declared dividend is **\\$0.50 per share** and the annual is **\\$2.00 per share**.',
    )
  })

  it('classifies a digit-opened span as math when content has a LaTeX command', () => {
    // Reported case: `$3.75 / 15,000 \text{...} = \mathbf{\$0.25 ...}$` — opens
    // with a digit but the `\text` / `\mathbf` commands mark it as math.
    const text = '$3.75 / 15,000 \\text{ words per hour} = \\mathbf{\\$0.25 \\text{ per hour}}$'
    const out = disambiguateDollarSpans(text)
    expect(out).toMatch(/^\$3\.75/)
    expect(out).toMatch(/\$$/)
    expect(out).not.toMatch(/\\\$/)
    expect(out).toContain('\\zsDollar')
  })

  it('preserves non-digit-opened math spans and rewrites `\\$` inside', () => {
    expect(disambiguateDollarSpans('$\\rightarrow$')).toBe('$\\rightarrow$')
    expect(disambiguateDollarSpans('$x = 5$')).toBe('$x = 5$')
    const complex = '$(15,000 / 1,000,000) \\times \\$5 = \\mathbf{\\$0.075 \\text{ per hour}}$'
    const out = disambiguateDollarSpans(complex)
    expect(out).not.toMatch(/\\\$/)
    expect(out).toContain('\\zsDollar')
    expect(out.startsWith('$(')).toBe(true)
    expect(out.endsWith('$')).toBe(true)
  })

  it('keeps a math span flanked by currency mentions intact', () => {
    // Math-first pass locks `$\rightarrow$` with a placeholder so the surrounding
    // `$5 ... $3.75` currency pair doesn't absorb its opener/closer.
    const text = '**Input:** $5 per 1M tokens $\\rightarrow$ **$3.75 per 750k words**'
    expect(disambiguateDollarSpans(text)).toBe(
      '**Input:** \\$5 per 1M tokens $\\rightarrow$ **\\$3.75 per 750k words**',
    )
  })

  it('leaves already-escaped `\\$` outside any span alone', () => {
    expect(disambiguateDollarSpans('paid \\$5 today')).toBe('paid \\$5 today')
  })

  it('leaves `$$` display-math markers intact', () => {
    expect(disambiguateDollarSpans('$$x = 5$$')).toBe('$$x = 5$$')
  })

  it('skips content inside a $$...$$ block', () => {
    const text = '$$\nx = 5\n\\$0.50\n$$'
    expect(disambiguateDollarSpans(text)).toBe(text)
  })

  it('skips content inside a ``` code fence', () => {
    const text = '```sh\necho $1 $5\n```'
    expect(disambiguateDollarSpans(text)).toBe(text)
  })
})

describe('<ProgressiveMarkdown>', () => {
  it('renders ATX headings', () => {
    render(<ProgressiveMarkdown text="## Section title" />)
    expect(screen.getByRole('heading', { level: 2, name: 'Section title' })).toBeTruthy()
  })

  it('renders inline code inside a paragraph', () => {
    render(<ProgressiveMarkdown text="call `fetchUser()` to begin the request" />)
    const code = screen.getByText('fetchUser()')
    expect(code.tagName).toBe('CODE')
    expect(code.closest('pre')).toBeNull()
  })

  it('renders numbered lists', () => {
    render(<ProgressiveMarkdown text={'1. first\n2. second\n3. third'} />)
    const list = screen.getByRole('list')
    expect(list.tagName).toBe('OL')
    const items = within(list).getAllByRole('listitem')
    expect(items.map((i) => i.textContent)).toEqual(['first', 'second', 'third'])
  })

  it('renders blockquotes', () => {
    render(<ProgressiveMarkdown text="> an observation" />)
    const quote = screen.getByText('an observation').closest('blockquote')
    expect(quote).not.toBeNull()
  })

  it('renders GFM tables', () => {
    const text = '| a | b |\n|---|---|\n| 1 | 2 |'
    render(<ProgressiveMarkdown text={text} />)
    const table = screen.getByRole('table')
    expect(within(table).getByText('a')).toBeTruthy()
    expect(within(table).getByText('2')).toBeTruthy()
  })

  it('renders fenced code blocks with rehype-highlight tokenization', () => {
    // Trailing blank line + prose pushes the fence into the completed
    // bucket. Per the streaming-render-hang fix, the trailing
    // (incomplete) block deliberately skips rehype-highlight; only
    // completed blocks get the full plugin treatment via BlockView.
    const text = '```ts\nconst x = 1\n```\n\nafter'
    const { container } = render(<ProgressiveMarkdown text={text} />)
    const code = container.querySelector('pre > code')
    expect(code).not.toBeNull()
    expect(code!.className).toContain('language-ts')
    // rehype-highlight splits the source into hljs-* spans; the
    // language-* class on the code element is the durable token to
    // assert. Also verify at least one highlight class landed.
    expect(container.querySelector('.hljs-keyword')).not.toBeNull()
    // Source text is preserved across the spans.
    expect(code!.textContent).toContain('const')
    expect(code!.textContent).toContain('x = 1')
  })

  it('skips rehype-highlight on the trailing (incomplete) block', () => {
    // No blank-line terminator: the fence stays in the trailing slot
    // and renders without the rehype-highlight plugin chain. The
    // language-* class still lands (react-markdown emits it from the
    // info string) but no .hljs-* tokenization spans should appear.
    const text = '```ts\nconst x = 1\n```'
    const { container } = render(<ProgressiveMarkdown text={text} />)
    const code = container.querySelector('pre > code')
    expect(code).not.toBeNull()
    expect(code!.className).toContain('language-ts')
    expect(container.querySelector('.hljs-keyword')).toBeNull()
    expect(code!.textContent).toContain('const x = 1')
  })

  it('renders links as anchors', () => {
    render(<ProgressiveMarkdown text="see [the docs](https://example.com/docs)" />)
    const link = screen.getByRole('link', { name: 'the docs' })
    expect(link.getAttribute('href')).toBe('https://example.com/docs')
  })

  it('holds a remote image behind a click-to-load control (no <img> until clicked)', () => {
    const { container } = render(
      <ProgressiveMarkdown text="![a cat](https://example.com/cat.png)" />,
    )
    // No live <img> — nothing has hit the network.
    expect(container.querySelector('img')).toBeNull()
    const button = screen.getByRole('button', { name: /load image from example\.com/i })
    expect(button.textContent).toContain('example.com')

    fireEvent.click(button)

    const img = container.querySelector('img')
    expect(img).not.toBeNull()
    expect(img!.getAttribute('src')).toBe('https://example.com/cat.png')
    expect(img!.getAttribute('alt')).toBe('a cat')
    expect(img!.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(img!.getAttribute('loading')).toBe('lazy')
  })

  it('renders same-origin, data:, and blob: images inline (no placeholder)', () => {
    const sameOrigin = `${window.location.origin}/local.png`
    for (const src of [sameOrigin, '/relative.png', 'data:image/png;base64,AAAA', 'blob:abc']) {
      const { container, unmount } = render(<ProgressiveMarkdown text={`![x](${src})`} />)
      expect(screen.queryByRole('button', { name: /load image/i })).toBeNull()
      const img = container.querySelector('img')
      expect(img, `expected inline <img> for ${src}`).not.toBeNull()
      expect(img!.getAttribute('referrerpolicy')).toBe('no-referrer')
      expect(img!.getAttribute('loading')).toBe('lazy')
      unmount()
    }
  })

  it('renders alt text and no <img> for an unsafe image protocol', () => {
    const { container } = render(<ProgressiveMarkdown text="![evil alt](javascript:alert(1))" />)
    expect(container.querySelector('img')).toBeNull()
    expect(screen.queryByRole('button', { name: /load image/i })).toBeNull()
    expect(container.textContent).toContain('evil alt')
  })

  it('renders inline LaTeX math via rehype-katex', () => {
    const text = 'Einstein said $E = mc^2$ explained the universe.\n\nafter'
    const { container } = render(<ProgressiveMarkdown text={text} />)
    const katex = container.querySelector('.katex')
    expect(katex).not.toBeNull()
    // The raw `$...$` markers should not appear in the rendered text.
    expect(container.textContent).not.toContain('$E = mc^2$')
  })

  // The stylesheet comes from our own KaTeX and the markup from rehype-katex's.
  // KaTeX renames its classes between minors, and a mismatch lays maths out
  // wrong without an error: here, an exponent at full size.
  it('renders maths the KaTeX stylesheet has rules for', () => {
    const css = readFileSync(
      createRequire(import.meta.url).resolve('katex/dist/katex.min.css'),
      'utf8',
    )
    const sizeRules = [...css.matchAll(/([^{}]+)\{font-size:/g)].map((m) => m[1])
    const { container } = render(<ProgressiveMarkdown text={'$x^2$\n\nafter'} />)
    const exponent = container.querySelector('.katex-html .msupsub [class*="size3"]')
    expect(exponent?.textContent).toBe('2')
    expect(sizeRules.some((selector) => exponent!.matches(selector))).toBe(true)
  })

  it('leaves currency `$<digit>` amounts as literal text (escaped by preprocessor)', () => {
    // escapeCurrencyDollars rewrites `$0.50`/`$2.00` to literal `\$` before
    // remark-math sees them, so the body between two currency amounts does
    // NOT become an inline math span that swallows the intervening **bold**.
    const text =
      'The current declared dividend is **$0.50 per share** and the annual is **$2.00 per share**.'
    const { container } = render(<ProgressiveMarkdown text={text} />)
    expect(container.querySelector('.katex')).toBeNull()
    expect(container.textContent).toContain('$0.50 per share')
    expect(container.textContent).toContain('$2.00 per share')
  })

  it('renders math and currency together in one line', () => {
    // Reproduces the reported "human equivalent cost" case: an inline math
    // span sits alongside bare currency mentions on either side. The math
    // span (opens with `$(`) must render via KaTeX, and the surrounding
    // `$25 per 1M tokens` and `$0.225` must stay as literal text.
    const text =
      'At $25 per 1M tokens: $(9{,}000 / 1{,}000{,}000) \\times 25 = 0.225$ ≈ $0.225 per hour.\n\nafter'
    const { container } = render(<ProgressiveMarkdown text={text} />)
    expect(container.querySelector('.katex')).not.toBeNull()
    expect(container.textContent).toContain('$25 per 1M tokens')
    expect(container.textContent).toContain('$0.225 per hour')
  })

  it('renders a digit-opened math span (`$3.75 ... \\text{...} = \\mathbf{\\$0.25}$`)', () => {
    // Reported "human equivalent" line: the math span opens with a number
    // (`$3.75`) but contains `\text` / `\mathbf` LaTeX commands. The earlier
    // currency-only heuristic mis-escaped the opener, dropping the rest of the
    // expression to literal text. disambiguateDollarSpans now classifies on
    // content (has `\<letter>` → math) and the whole expression renders.
    const text =
      '$3.75 / 15,000 \\text{ words per hour} = \\mathbf{\\$0.25 \\text{ per hour}}$\n\nafter'
    const { container } = render(<ProgressiveMarkdown text={text} />)
    expect(container.querySelector('.katex-error')).toBeNull()
    // Assert against the rendered side only; `.textContent` also picks up the
    // MathML <annotation> that KaTeX embeds for accessibility, which legitimately
    // contains the raw LaTeX source.
    const html = container.querySelector('.katex-html')
    expect(html).not.toBeNull()
    expect(html!.textContent).not.toContain('\\text{')
    expect(html!.textContent).not.toContain('\\mathbf{')
    // `\$0.25` (model's escaped dollar inside math) becomes a literal `$` in render.
    expect(html!.textContent).toContain('$0.25')
  })

  it('renders the reported math span with embedded `\\$` literal dollars', () => {
    // The model emits `\$5` and `\$0.075` inside a `$...$` math span as LaTeX
    // literal-dollar escapes. micromark-extension-math doesn't honor `\$`
    // and would close the span at the first bare `$`, dropping a malformed
    // prefix into KaTeX. transformMathDollarEscapes rewrites `\$` to a KaTeX
    // macro before the parser runs so the span stays whole.
    const text =
      '$(15,000 / 1,000,000) \\times \\$5 = \\mathbf{\\$0.075 \\text{ per hour}}$\n\nafter'
    const { container } = render(<ProgressiveMarkdown text={text} />)
    expect(container.querySelector('.katex-error')).toBeNull()
    const katex = container.querySelector('.katex')
    expect(katex).not.toBeNull()
    // The `\$` escapes should render as visible `$` characters in the math.
    expect(katex!.textContent).toContain('$5')
    expect(katex!.textContent).toContain('$0.075')
  })

  it('renders display LaTeX math with .katex-display wrapper', () => {
    const text = '$$\nE = mc^2\n$$\n\nafter'
    const { container } = render(<ProgressiveMarkdown text={text} />)
    expect(container.querySelector('.katex-display')).not.toBeNull()
  })

  it('renders display math when the LLM packs content onto the $$ lines', () => {
    // normalizeMathFences should rewrite this so remark-math does not eat
    // the first/last line as the fence info string.
    const text = '$$E = mc^2\nx = 1$$\n\nafter'
    const { container } = render(<ProgressiveMarkdown text={text} />)
    const display = container.querySelector('.katex-display')
    expect(display).not.toBeNull()
    // Both equation lines should reach the render.
    expect(display!.textContent).toContain('E')
    expect(display!.textContent).toContain('x')
  })

  it('renders a Copy button on every fenced code block', () => {
    // Both a completed (highlighted) and a trailing (mid-stream) block
    // get a copy button — the wrapper component is the same in both paths.
    const text = '```ts\nconst x = 1\n```\n\n```ts\nconst y = 2\n```'
    const { container } = render(<ProgressiveMarkdown text={text} />)
    const buttons = container.querySelectorAll('[data-testid="copy-code-button"]')
    expect(buttons.length).toBe(2)
  })

  it('Copy button writes the code block text to the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    const originalClipboard = navigator.clipboard
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    try {
      const text = '```ts\nconst x = 1\n```\n\nafter'
      const { container } = render(<ProgressiveMarkdown text={text} />)
      const button = container.querySelector(
        '[data-testid="copy-code-button"]',
      ) as HTMLButtonElement
      expect(button).not.toBeNull()
      await act(async () => {
        button.click()
      })
      expect(writeText).toHaveBeenCalledTimes(1)
      expect(writeText.mock.calls[0][0]).toContain('const x = 1')
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      })
    }
  })

  it('shows the detected language (lowercase) in the touch header bar', () => {
    const { container } = render(<ProgressiveMarkdown text={'```JavaScript\nconst x = 1\n```'} />)
    expect(container.querySelector('.cb-lang')?.textContent).toBe('javascript')
  })

  it('labels the language `text` when the fence carries no language', () => {
    const { container } = render(<ProgressiveMarkdown text={'```\nplain text\n```'} />)
    expect(container.querySelector('.cb-lang')?.textContent).toBe('text')
  })

  it('Expand opens a Drawer reader with the language and line count', async () => {
    const text = '```ts\nconst a = 1\nconst b = 2\n```'
    const { container } = render(<ProgressiveMarkdown text={text} />)
    const expand = container.querySelector(
      '[data-testid="expand-code-button"]',
    ) as HTMLButtonElement
    expect(expand).not.toBeNull()
    await act(async () => {
      expand.click()
    })
    const drawer = await screen.findByTestId('code-expand-drawer')
    expect(within(drawer).getByText('ts')).toBeTruthy()
    expect(within(drawer).getByText(/2 lines · read-only/)).toBeTruthy()
  })

  it('drawer soft-wrap defaults on and toggles off', async () => {
    const text = '```ts\nconst x = 1\n```'
    const { container } = render(<ProgressiveMarkdown text={text} />)
    const expand = container.querySelector(
      '[data-testid="expand-code-button"]',
    ) as HTMLButtonElement
    await act(async () => {
      expand.click()
    })
    const drawer = await screen.findByTestId('code-expand-drawer')
    const wrap = within(drawer).getByRole('button', { name: /soft wrap/i })
    expect(wrap.getAttribute('aria-pressed')).toBe('true')
    expect(drawer.querySelector('pre.cb-body')?.classList.contains('is-wrapped')).toBe(true)
    await act(async () => {
      wrap.click()
    })
    expect(wrap.getAttribute('aria-pressed')).toBe('false')
    expect(drawer.querySelector('pre.cb-body')?.classList.contains('is-wrapped')).toBe(false)
  })

  it('renders bold and italic emphasis', () => {
    render(<ProgressiveMarkdown text="a **bold** and *italic* sentence" />)
    expect(screen.getByText('bold').tagName).toBe('STRONG')
    expect(screen.getByText('italic').tagName).toBe('EM')
  })
})
