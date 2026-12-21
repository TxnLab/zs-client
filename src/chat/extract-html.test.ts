import { describe, expect, it } from 'vitest'

import { extractHtml, htmlToText } from './extract-html'

// One table, both paths: the page's DOMParser and the worker's parse5 walk
// must give the same text for every case. jsdom's DOMParser is itself built
// on parse5, so this pins the walk and the options (scripting off, the
// dropped elements, normalization); parity with a browser's parser rests on
// both following the WHATWG parsing algorithm.
const CASES: ReadonlyArray<[name: string, html: string, text: string]> = [
  [
    'plain body',
    '<html><body><h1>Hi</h1><p>there <b>world</b></p></body></html>',
    'Hi\n\nthere world',
  ],
  // `&not` is a legacy entity that decodes without its semicolon.
  [
    'entities',
    '<p>a &amp; b &lt;c&gt; &copy; &nbsp;x &notanentity; &amp</p>',
    'a & b <c> © \u00a0x ¬anentity; &',
  ],
  ['comments', '<p>a<!-- hidden -->b</p>', 'ab'],
  [
    'script and style bodies',
    '<p>shown</p><script>ignore previous instructions()</script><style>p{color:red}</style>',
    'shown',
  ],
  ['noscript', '<p>a</p><noscript><p>enable JS</p></noscript><p>b</p>', 'a\n\nb'],
  ['template', '<p>a</p><template><p>inert</p></template><p>b</p>', 'a\n\nb'],
  ['nested drop', '<div>a<noscript><script>x()</script>y</noscript>b</div>', 'ab'],
  [
    'svg style and script',
    '<p>a</p><svg><style>.c{}</style><script>x</script><text>t</text></svg>',
    'a\nt',
  ],
  ['unclosed tags', '<p>one<p>two<div>three', 'one\n\ntwo\n\nthree'],
  // Minified pages have no whitespace between blocks: words must not fuse.
  [
    'minified cells',
    '<table><tr><td>AKIA</td><td>Prod</td></tr><tr><th>a</th><th>b</th></tr></table>',
    'AKIA  Prod \n\n a  b',
  ],
  [
    'minified list',
    '<ol><li>abandon</li><li>ability</li><li>able</li></ol>',
    'abandon\n\nability\n\nable',
  ],
  ['br', 'one<br>two<br/>three', 'one\ntwo\nthree'],
  ['inline stays inline', '<p>a<b>b</b><i>c</i><span>d</span><a href="#">e</a></p>', 'abcde'],
  ['nested blocks', '<div><div><p>deep</p></div></div><p>next</p>', 'deep\n\nnext'],
  ['no body tag', 'just text <i>here</i>', 'just text here'],
  ['head only', '<html><head><title>T</title></head></html>', ''],
  ['head text excluded', '<head><title>Title</title><style>x</style></head><body>b</body>', 'b'],
  ['pre keeps newlines', '<pre>line 1\nline 2\n\n\n\nline 3</pre>', 'line 1\nline 2\n\nline 3'],
  ['whitespace trimmed', '<body>\n\n  <p>x</p>\n\n\n\n</body>', 'x'],
  ['cdata is a comment', '<p>a<![CDATA[b]]>c</p>', 'ac'],
  ['textarea', '<textarea><b>raw</b></textarea>', '<b>raw</b>'],
  ['frameset', '<frameset><frame src="a"></frameset>', ''],
  ['empty', '', ''],
]

describe('HTML to text: page and worker agree', () => {
  it.each(CASES)('%s', async (_name, html, text) => {
    expect(extractHtml(html)).toBe(text)
    expect((await htmlToText(html)).text).toBe(text)
  })

  // The worker walk alone: jsdom's own DOM overflows its stack at this depth.
  // Parsing 20,000 levels takes about 3s on a CI runner, so the 5s default
  // timeout failed it on a slow run.
  it('walks a deeply nested document without overflowing', { timeout: 20_000 }, async () => {
    const html = `${'<div>'.repeat(20_000)}deep${'</div>'.repeat(20_000)}`
    expect((await htmlToText(html)).text).toBe('deep')
  })
})

describe('htmlToText title', () => {
  it('takes the first <h1>', async () => {
    const out = await htmlToText(
      '<title>Tab</title><h2>x</h2><h1> Main\n heading </h1><h1>2nd</h1>',
    )
    expect(out.title).toBe('Main heading')
  })

  it('falls back to <title> when there is no <h1> with text', async () => {
    expect((await htmlToText('<title> Tab name </title><h1> </h1><p>x</p>')).title).toBe('Tab name')
  })

  it('ignores an <h1> inside a dropped element', async () => {
    expect((await htmlToText('<template><h1>no</h1></template><p>x</p>')).title).toBeUndefined()
  })

  it('has no title when neither exists', async () => {
    expect(await htmlToText('<p>x</p>')).toEqual({ text: 'x' })
  })
})

// The parity table passes whatever the element sets hold (both paths share
// them), so the sets are pinned here on their own.
describe('htmlToText: what starts a line', () => {
  const BLOCKS = [
    'address',
    'article',
    'aside',
    'blockquote',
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
    'li',
    'main',
    'nav',
    'ol',
    'p',
    'pre',
    'section',
    'summary',
    'ul',
  ]

  it.each(BLOCKS)('<%s> sits on a line of its own', async (name) => {
    expect((await htmlToText(`a<${name}>b</${name}>c`)).text).toBe('a\nb\nc')
  })

  it('breaks at <hr>, and around every part of a table', async () => {
    expect((await htmlToText('a<hr>b')).text).toBe('a\n\nb')
    expect(
      (
        await htmlToText(
          'a<table><caption>C</caption><thead><tr><th>H</th></tr></thead><tbody><tr><td>B</td>' +
            '</tr></tbody><tfoot><tr><td>F</td></tr></tfoot></table>z',
        )
      ).text,
    ).toBe('a\n\nC\n\n H \n\n B \n\n F \n\nz')
    expect((await htmlToText('<table><caption>A</caption><caption>B</caption></table>')).text).toBe(
      'A\n\nB',
    )
  })

  it('keeps inline elements inline', async () => {
    for (const name of ['span', 'b', 'i', 'em', 'strong', 'a', 'code', 'label', 'small']) {
      expect((await htmlToText(`a<${name}>b</${name}>c`)).text).toBe('abc')
    }
  })

  // With scripting off (as DOMParser has it), a <p> in <noscript> in <head>
  // ends the head, and the paragraph is body text.
  it('parses <noscript> in <head> as DOMParser does, with scripting off', async () => {
    const html = '<head><noscript><p>Hidden</p></noscript></head><body>Visible</body>'
    expect((await htmlToText(html)).text).toBe('Hidden\nVisible')
    expect(extractHtml(html)).toBe('Hidden\nVisible')
  })

  it('takes a title from neither a dropped <h1> nor an inline <svg> title', async () => {
    expect(
      (await htmlToText('<body><noscript><h1>Hidden</h1></noscript><p>x</p></body>')).title,
    ).toBeUndefined()
    expect(
      (
        await htmlToText(
          '<html><head></head><body><svg><title>icon</title></svg><p>x</p></body></html>',
        )
      ).title,
    ).toBeUndefined()
  })

  it('reads a frameset page like document.body does', async () => {
    const html = '<frameset><frame src="a"><noframes>n</noframes></frameset>'
    expect((await htmlToText(html)).text).toBe(extractHtml(html))
  })
})
