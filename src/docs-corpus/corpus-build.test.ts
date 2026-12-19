import { describe, expect, it } from 'vitest'

import { chunkPage, cleanMarkdown, parseSlug, parseTitle } from '../../scripts/build-docs-corpus.ts'

describe('parseSlug (URL derivation)', () => {
  it('reads the pinned URL out of front matter', () => {
    expect(parseSlug('---\ndescription: hi\nslug: /for-users/funding\n---\n# Funding\n')).toBe(
      '/for-users/funding',
    )
  })

  it('reads a slug that does not follow the file path', () => {
    // The whole reason pages pin a slug: operators/the-operator-network.md is
    // published under /for-users/, and operators/cli.md under /reference/.
    expect(parseSlug('---\nslug: /for-users/the-operator-network\n---\n# x\n')).toBe(
      '/for-users/the-operator-network',
    )
  })

  it('handles a folded multi-line description above the slug', () => {
    const fm =
      '---\ndescription: >-\n  Wrapped over\n  two lines.\nslug: /reference/cli-1\n---\n# x\n'
    expect(parseSlug(fm)).toBe('/reference/cli-1')
  })

  it('returns null when the page pins no URL', () => {
    expect(parseSlug('---\ndescription: hi\n---\n# Funding\n')).toBeNull()
    expect(parseSlug('# No front matter at all\n')).toBeNull()
  })
})

describe('parseTitle', () => {
  it('takes the H1', () => {
    expect(parseTitle('---\nslug: /x\n---\n\n# Funding\n\nBody.\n')).toBe('Funding')
  })

  it('prefers sidebar_label, which is the page as it is listed', () => {
    // Set exactly where the H1 is not the canonical short name.
    const md =
      '---\nslug: /reference/routing-preferences\nsidebar_label: "Proxy routing preferences"\n---\n\n# Routing preferences\n'
    expect(parseTitle(md)).toBe('Proxy routing preferences')
  })

  it('strips quotes from an unquoted or single-quoted label alike', () => {
    expect(parseTitle("---\nsidebar_label: 'Node CLI'\n---\n\n# CLI\n")).toBe('Node CLI')
    expect(parseTitle('---\nsidebar_label: Node CLI\n---\n\n# CLI\n')).toBe('Node CLI')
  })

  it('ignores `#` shell comments inside fenced code', () => {
    // Every install page opens with a fenced block full of `# comment` lines
    // before its first real heading.
    const md =
      '---\nslug: /x\n---\n\n```bash\n# Linux / macOS\ncurl -fsSL x | sh\n```\n\n# Real Title\n'
    expect(parseTitle(md)).toBe('Real Title')
  })

  it('returns null when there is no H1', () => {
    expect(parseTitle('---\nslug: /x\n---\n\nJust body text.\n')).toBeNull()
  })
})

describe('cleanMarkdown (Markdown/MDX syntax stripping)', () => {
  it('drops frontmatter', () => {
    const out = cleanMarkdown('---\ndescription: hi\nslug: /x\n---\n# Title\n\nBody text here.\n')
    expect(out).not.toContain('description')
    expect(out).not.toContain('slug')
    expect(out).toContain('Body text here.')
  })

  it('drops MDX component imports', () => {
    const out = cleanMarkdown(
      "---\nslug: /x\n---\n\nimport Steps from '@site/src/components/Steps'\n\n# T\n\nBody text here.\n",
    )
    expect(out).not.toContain('import')
    expect(out).not.toContain('@site')
    expect(out).toContain('Body text here.')
  })

  it('drops admonition markers but keeps the inner prose', () => {
    const out = cleanMarkdown(':::warning\nImportant note.\n:::\n')
    expect(out).not.toContain(':::')
    expect(out).toContain('Important note.')
  })

  it('drops every admonition kind, including a titled one', () => {
    for (const open of [':::info', ':::tip', ':::danger', ':::note[Heads up]']) {
      const out = cleanMarkdown(`${open}\nInner prose.\n:::\n`)
      expect(out).not.toContain(':::')
      expect(out).toContain('Inner prose.')
    }
  })

  it('drops Steps/Tabs/Columns JSX but keeps the prose inside', () => {
    const md =
      '<Steps>\n\n### Install it\n\nDo the thing.\n\n</Steps>\n\n<Tabs>\n<TabItem value="docker" label="Docker">\nRun the container.\n</TabItem>\n</Tabs>\n'
    const out = cleanMarkdown(md)
    expect(out).not.toMatch(/<\/?(Steps|Tabs|TabItem)/)
    expect(out).toContain('Do the thing.')
    expect(out).toContain('Run the container.')
    // The heading survives as a heading so chunkPage can still anchor to it.
    expect(out).toContain('### Install it')
  })

  it('keeps Card titles, which carry the only prose naming the target', () => {
    const md =
      '<Cards>\n  <Card title="SillyTavern" to="/using-the-proxy/guides/sillytavern">\n    Roleplay front end.\n  </Card>\n</Cards>\n'
    const out = cleanMarkdown(md)
    expect(out).toContain('SillyTavern')
    expect(out).toContain('Roleplay front end.')
    expect(out).not.toContain('<Card')
    expect(out).not.toContain('using-the-proxy')
  })

  it('removes ThemedImage blocks, including their multi-line attributes', () => {
    const md =
      "Before.\n\n<ThemedImage\n  alt=\"The sign-in card\"\n  sources={{\n    light: useBaseUrl('/img/x-light.png'),\n    dark: useBaseUrl('/img/x-dark.png'),\n  }}\n/>\n\nAfter.\n"
    const out = cleanMarkdown(md)
    expect(out).not.toContain('useBaseUrl')
    expect(out).not.toContain('/img/')
    expect(out).not.toContain('sources')
    expect(out).toContain('Before.')
    expect(out).toContain('After.')
  })

  it('removes legacy picture/figure blocks and image references', () => {
    const md =
      'Before.\n\n<picture>\n<source srcset="/img/x-dark.png">\n<img src="/img/x.png" alt="x">\n</picture>\n\nAfter.\n'
    const out = cleanMarkdown(md)
    expect(out).not.toContain('<picture')
    expect(out).not.toContain('/img/')
    expect(out).toContain('Before.')
    expect(out).toContain('After.')
  })

  it('drops the MDX whitespace-join expression', () => {
    const out = cleanMarkdown("Configured by{' '}\nthe connect command.")
    expect(out).not.toContain("{' '}")
    expect(out).toContain('Configured by')
  })

  it('drops code-fence delimiters (indented too) but keeps command text', () => {
    const out = cleanMarkdown('Run:\n\n  ```bash\n  zs-node --config x\n  ```\n')
    expect(out).not.toContain('```')
    expect(out).toContain('zs-node --config x')
  })

  it('reduces markdown links to their anchor text', () => {
    const out = cleanMarkdown('See [Wallet & funding](wallet-and-funding.md) for more.')
    expect(out).toBe('See Wallet & funding for more.')
  })
})

describe('chunkPage', () => {
  const PAGE = `# Funding

Lead paragraph about funding your balance.

## Adding funds

Open Deposit in the app.

### Buy with card

Buy with a debit card or Apple Pay via Coinbase Onramp.
`

  const chunks = chunkPage('Funding', '/for-users/funding', cleanMarkdown(PAGE))

  it('emits a heading breadcrumb per chunk', () => {
    expect(chunks.map((c) => c.heading)).toEqual([
      'Funding',
      'Funding › Adding funds',
      'Funding › Adding funds › Buy with card',
    ])
  })

  it('anchors the URL to the deepest heading', () => {
    expect(chunks[0].urlPath).toBe('/for-users/funding')
    expect(chunks[1].urlPath).toBe('/for-users/funding#adding-funds')
    expect(chunks[2].urlPath).toBe('/for-users/funding#buy-with-card')
  })

  // These are the cases the old GitBook-approximating slugifier got wrong, and
  // the reason anchors now come from github-slugger — the package Docusaurus
  // itself uses to mint heading ids.
  it('matches Docusaurus anchors: apostrophes dropped, not hyphenated', () => {
    const out = chunkPage(
      'CLI',
      '/reference/cli',
      cleanMarkdown("## What's not in the CLI\n\nSome prose about it.\n"),
    )
    expect(out[0].urlPath).toBe('/reference/cli#whats-not-in-the-cli')
  })

  it('matches Docusaurus anchors: underscores survive', () => {
    const out = chunkPage(
      'Config',
      '/running-a-node/configuration',
      cleanMarkdown('### `server.tls.ip_sync`\n\nSome prose about it.\n'),
    )
    expect(out[0].urlPath).toBe('/running-a-node/configuration#servertlsip_sync')
  })

  it('matches Docusaurus anchors: an ampersand leaves a doubled hyphen', () => {
    const out = chunkPage(
      'H',
      '/concepts/health',
      cleanMarkdown('## Health & compatibility\n\nSome prose about it.\n'),
    )
    expect(out[0].urlPath).toBe('/concepts/health#health--compatibility')
  })

  it('suffixes duplicate headings the way Docusaurus does, per page', () => {
    const md = cleanMarkdown(
      '## Notes\n\nBody of the first section.\n\n## Notes\n\nBody of the second section.\n',
    )
    const out = chunkPage('P', '/x/p', md)
    expect(out.map((c) => c.urlPath)).toEqual(['/x/p#notes', '/x/p#notes-1'])
  })

  it('counts a heading toward dedup even when its section yields no chunk', () => {
    // The empty first section emits nothing, but Docusaurus still assigned it
    // `#notes`, so the later duplicate must be `#notes-1` — not `#notes`.
    const md = cleanMarkdown('## Notes\n\n## Notes\n\nOnly this section has a body.\n')
    const out = chunkPage('P', '/x/p', md)
    expect(out).toHaveLength(1)
    expect(out[0].urlPath).toBe('/x/p#notes-1')
  })

  it("uses a heading's explicit id as written, and keeps it out of the breadcrumb", () => {
    // Docusaurus renders `## Pick your node's hostname {#pick-your-hostname}`
    // with id="pick-your-hostname" and no marker in the text. Slugging the
    // whole line gave `#pick-your-nodes-hostname-pick-your-hostname`, an anchor
    // the built page does not have.
    const md = cleanMarkdown(
      "## Pick your node's hostname {#pick-your-hostname}\n\nChoose a name for the node.\n\n### One label per node {#one-label}\n\nKeep it to one label only.\n",
    )
    const out = chunkPage('Reaching your node', '/x/p', md)
    expect(out.map((c) => c.urlPath)).toEqual(['/x/p#pick-your-hostname', '/x/p#one-label'])
    expect(out.map((c) => c.heading)).toEqual([
      "Reaching your node › Pick your node's hostname",
      "Reaching your node › Pick your node's hostname › One label per node",
    ])
  })

  it('does not count an explicit id toward dedup: Docusaurus never slugs that heading', () => {
    const md = cleanMarkdown(
      '## Notes {#first-notes}\n\nBody of the first section.\n\n## Notes\n\nBody of the second section.\n',
    )
    const out = chunkPage('P', '/x/p', md)
    expect(out.map((c) => c.urlPath)).toEqual(['/x/p#first-notes', '/x/p#notes'])
  })

  it('leaves braces that are not an id marker in the heading', () => {
    const md = cleanMarkdown('## The {port} placeholder\n\nBody of the section here.\n')
    const out = chunkPage('P', '/x/p', md)
    expect(out[0].urlPath).toBe('/x/p#the-port-placeholder')
    expect(out[0].heading).toBe('P › The {port} placeholder')
  })

  it('does not leak the H1 title into body text', () => {
    expect(chunks[0].text).toContain('Lead paragraph')
    expect(chunks[0].text).not.toContain('# Funding')
  })

  it('carries a null urlPath through when the page has no resolved path', () => {
    const nulled = chunkPage(
      'Overview',
      null,
      cleanMarkdown('# Overview\n\nWelcome to it all here.'),
    )
    expect(nulled[0].urlPath).toBeNull()
  })

  it('drops sub-min-word fragments (bare commands)', () => {
    const out = chunkPage('CLI', '/reference/cli', cleanMarkdown('## Run\n\n```\nzs-node\n```\n'))
    expect(out).toHaveLength(0)
  })
})

describe('determinism', () => {
  it('produces identical chunks for identical input', () => {
    const md = cleanMarkdown('# P\n\nOne two three four five.\n\n## H\n\nSix seven eight nine ten.')
    const a = JSON.stringify(chunkPage('P', '/x/p', md))
    const b = JSON.stringify(chunkPage('P', '/x/p', md))
    expect(a).toBe(b)
  })
})
