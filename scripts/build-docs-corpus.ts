// Build-time docs-corpus precomputation.
//
// Walks the pages of the ZeroSignal docs repo (Docusaurus source), strips
// Markdown/MDX syntax, chunks each page by heading, and emits a single
// committed JSON artifact the client bundles for the `zerosignal_docs`
// retrieval tool. BM25-only retrieval is built from these chunks at runtime;
// nothing here embeds.
//
// Maintainers only: the docs source is a private repo. Run via
// `pnpm gen:docs-corpus [pathToDocsRepo]` (default `../zerosignal-docs`).
// Whenever the docs repo changes, regenerate and commit the resulting
// `src/docs-corpus/corpus.json` in the same commit. Output is DETERMINISTIC
// (pages sorted by path, stable chunk ordering, no timestamps) so regenerating
// against a newer checkout produces a reviewable diff. The artifact records the
// docs repo HEAD commit SHA for provenance.
//
// URL paths are read from each page's `slug:` front matter, which is where the
// docs repo pins them. They are NOT derived from the file path: the pages sit
// in the directory layout inherited from GitBook (`operators/`, `proxy/`, root)
// while the published URLs group them by section (`/for-users/…`,
// `/running-a-node/…`, `/concepts/…`). A `corpus-urls.test.ts` golden asserts
// the full produced URL set, so any drift is caught.
//
// Heading anchors use the same `github-slugger` package Docusaurus itself uses,
// including its per-page duplicate suffixing — so a citation's `#anchor` is the
// anchor the built page actually has, rather than an approximation of it.

import { execFileSync } from 'node:child_process'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import GithubSlugger from 'github-slugger'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')
const OUT_DIR = join(REPO_ROOT, 'src/docs-corpus')
const OUT_FILE = join(OUT_DIR, 'corpus.json')

const DEFAULT_DOCS_REPO = resolve(REPO_ROOT, '../zerosignal-docs')

/** Content pages live under this directory of the docs repo. */
const DOCS_SUBDIR = 'docs'

// Soft chunk-size ceiling in words. ~200–400 tokens ≈ ~150–300 words; we split
// oversized heading sections at paragraph boundaries once this is exceeded.
const MAX_CHUNK_WORDS = 300

// Drop chunks below this many words — bare code-fence fragments (a lone command,
// a closing ``` line) are noise as standalone BM25 docs and their page is still
// covered by its prose chunks.
const MIN_CHUNK_WORDS = 4

export interface DocPage {
  /** Page title — the page's H1. */
  title: string
  /** Path relative to the docs subdirectory, e.g. `operators/relays.md`. */
  mdPath: string
  /** Published site path from `slug:` front matter, e.g. `/concepts/relays`. */
  slug: string
  /** Raw file contents. */
  raw: string
}

export interface DocChunk {
  /** Page title. */
  page: string
  /** Heading breadcrumb, e.g. `Funding › Adding funds › Buy with card`. */
  heading: string
  /** Site path (+ optional #anchor), or null if unresolved. Composed with
   *  DOCS_BASE_URL at render time. */
  urlPath: string | null
  /** Cleaned plain-text body of the chunk. */
  text: string
}

interface Corpus {
  /** Docs repo HEAD SHA the corpus was built from. */
  docsCommit: string
  pageCount: number
  chunkCount: number
  chunks: DocChunk[]
}

/** Read `slug:` out of a page's YAML front matter. */
export function parseSlug(raw: string): string | null {
  const fm = /^---\n([\s\S]*?)\n---/.exec(raw)
  if (!fm) return null
  const m = /^slug:\s*(\S+)\s*$/m.exec(fm[1])
  return m ? m[1] : null
}

/** The page's display name.
 *
 *  `sidebar_label` wins where it exists: the docs repo sets it exactly when a
 *  page's H1 is not its canonical short name (the routing-preferences page is
 *  titled "Routing preferences" but is listed as "Proxy routing preferences"),
 *  and that listed name is what a citation should show. Otherwise the H1, read
 *  past any fenced code so that a leading ```bash block full of `# comment`
 *  lines is not mistaken for the heading.
 */
export function parseTitle(raw: string): string | null {
  const fm = /^---\n([\s\S]*?)\n---/.exec(raw)
  if (fm) {
    const label = /^sidebar_label:\s*(.+?)\s*$/m.exec(fm[1])
    if (label) return label[1].replace(/^["'](.*)["']$/, '$1')
  }
  const body = raw.replace(/^---\n[\s\S]*?\n---\n/, '')
  let fence: string | null = null
  for (const line of body.split('\n')) {
    const f = /^\s*(`{3,}|~{3,})/.exec(line)
    if (f) {
      if (fence === null) fence = f[1]
      else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = null
      continue
    }
    if (fence !== null) continue
    const m = /^#\s+(.+?)\s*$/.exec(line)
    if (m) return m[1]
  }
  return null
}

/** Strip Markdown/MDX syntax, JSX, and front matter down to plain text. */
export function cleanMarkdown(raw: string): string {
  let text = raw
  // Frontmatter block.
  text = text.replace(/^---\n[\s\S]*?\n---\n/, '')
  // MDX component imports.
  text = text.replace(/^import\s+.*$/gm, '')
  // Code-fence markers — keep the code lines (CLI commands are queryable), drop
  // the ```lang / ``` delimiters so they don't become lone-token chunks.
  text = text.replace(/^[ \t]*```.*$/gm, '')
  // <Card title="…"> carries real prose (the card's label), which the GitBook
  // card tables it replaced also contributed. Promote it before tags are cut.
  text = text.replace(/<Card\b[^>]*\btitle="([^"]*)"[^>]*>/g, '$1\n')
  // Multiline JSX media blocks, whose attributes would otherwise survive the
  // single-line tag strip below.
  text = text.replace(/<ThemedImage[\s\S]*?\/>/g, '')
  text = text.replace(/<picture[\s\S]*?<\/picture>/g, '')
  text = text.replace(/<figure[\s\S]*?<\/figure>/g, '')
  // Docusaurus admonitions — drop the `:::info` / `:::` markers, keep the prose.
  text = text.replace(/^:::[a-z]*(\[[^\]]*\])?\s*$/gm, '')
  // MDX expression containers, e.g. the `{' '}` line-join escape.
  text = text.replace(/\{'[^']*'\}/g, '')
  // Markdown images and any lingering standalone tags.
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
  text = text.replace(/<[^>]+>/g, '')
  // Markdown links → their anchor text (drop the target).
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  // Collapse blank-line runs; trim trailing whitespace per line.
  text = text
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
  return text.trim()
}

const wordCount = (s: string): number => (s.trim() ? s.trim().split(/\s+/).length : 0)

/** Split a heading section's body into ≤MAX_CHUNK_WORDS chunks at paragraph
 *  boundaries. A single oversized paragraph stays whole (never split mid-para). */
function packParagraphs(body: string): string[] {
  const paras = body
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
  const chunks: string[] = []
  let cur = ''
  for (const p of paras) {
    if (cur && wordCount(cur) + wordCount(p) > MAX_CHUNK_WORDS) {
      chunks.push(cur)
      cur = p
    } else {
      cur = cur ? `${cur}\n\n${p}` : p
    }
  }
  if (cur) chunks.push(cur)
  return chunks.filter((c) => wordCount(c) >= MIN_CHUNK_WORDS)
}

// Docusaurus's explicit heading id, `## Pick your hostname {#pick-your-hostname}`.
// The same pattern its own `parseMarkdownHeadingId` uses for this syntax.
const EXPLICIT_HEADING_ID = /^(.*?)\s*\{#([\w-]+)\}$/

/** A heading line's text and the id it sets for itself, if any. */
function parseHeading(raw: string): { text: string; id: string | null } {
  const m = EXPLICIT_HEADING_ID.exec(raw)
  return m ? { text: m[1], id: m[2] } : { text: raw, id: null }
}

/** Chunk one cleaned page by H2/H3 heading, deepest heading drives the anchor.
 *
 *  Anchors are minted by a per-page GithubSlugger in document order, mirroring
 *  what Docusaurus does when it renders the same page — so repeated headings
 *  get the same `-1`, `-2` suffixes on both sides. That means every heading has
 *  to be fed to the slugger as it is encountered, including ones whose section
 *  produces no chunk; skipping any would shift the suffixes of later duplicates.
 *
 *  The exception is a heading that sets its own id (`{#id}`). Docusaurus uses
 *  that id as written and never passes the heading to its slugger, so it takes
 *  no suffix slot either: a later heading with the same text gets the plain
 *  slug, not `-1`.
 */
export function chunkPage(page: string, basePath: string | null, cleaned: string): DocChunk[] {
  const lines = cleaned.split('\n')
  const chunks: DocChunk[] = []
  const slugger = new GithubSlugger()
  let h2: string | null = null
  let h3: string | null = null
  let anchor: string | null = null
  let buf: string[] = []

  const flush = () => {
    const body = buf.join('\n').trim()
    buf = []
    if (!body) return
    const crumb = [page, h2, h3]
      .filter(Boolean)
      .map((h) => h!.replace(/`/g, ''))
      .join(' › ')
    const urlPath = basePath === null ? null : anchor ? `${basePath}#${anchor}` : basePath
    for (const text of packParagraphs(body)) {
      chunks.push({ page, heading: crumb, urlPath, text })
    }
  }

  for (const line of lines) {
    const m3 = /^###\s+(.+?)\s*$/.exec(line)
    const m2 = /^##\s+(.+?)\s*$/.exec(line)
    const m1 = /^#\s+(.+?)\s*$/.exec(line)
    if (m1) {
      // Page H1 — title duplicate; flush lead-in and ignore the heading text.
      // Still slugged: Docusaurus gives it an id, and a later identical heading
      // would collide with it.
      flush()
      const h = parseHeading(m1[1])
      if (h.id === null) slugger.slug(h.text)
      continue
    }
    if (m2) {
      flush()
      const h = parseHeading(m2[1])
      h2 = h.text
      h3 = null
      anchor = h.id ?? slugger.slug(h.text)
      continue
    }
    if (m3) {
      flush()
      const h = parseHeading(m3[1])
      h3 = h.text
      anchor = h.id ?? slugger.slug(h.text)
      continue
    }
    buf.push(line)
  }
  flush()
  return chunks
}

/** Every `.md` page under the docs subdirectory, sorted by path. */
async function collectPages(docsRepo: string): Promise<DocPage[]> {
  const root = join(docsRepo, DOCS_SUBDIR)
  const files: string[] = []

  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.name.endsWith('.md') || entry.name.endsWith('.mdx')) files.push(full)
    }
  }
  await walk(root)
  files.sort()

  const pages: DocPage[] = []
  for (const file of files) {
    const mdPath = relative(root, file)
    const raw = await readFile(file, 'utf8')
    const slug = parseSlug(raw)
    const title = parseTitle(raw)
    if (!slug) throw new Error(`${mdPath}: no \`slug:\` front matter — every page must pin its URL`)
    if (!title) throw new Error(`${mdPath}: no H1`)
    // The Overview landing page is excluded, as it was under GitBook: it's the
    // site's front door rather than a content page, and its prose is a summary
    // of pages that are indexed in their own right. Indexing it would be a
    // coverage change, not a migration one — keep it a separate decision.
    if (slug === '/') continue
    pages.push({ title, mdPath, slug, raw })
  }
  return pages
}

function docsHeadSha(docsRepo: string): string {
  try {
    return execFileSync('git', ['-C', docsRepo, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
  } catch {
    return 'unknown'
  }
}

async function main(): Promise<void> {
  const docsRepo = resolve(process.argv[2] ?? DEFAULT_DOCS_REPO)
  console.log(`[docs-corpus] docs repo: ${docsRepo}`)

  const pages = await collectPages(docsRepo)
  console.log(`[docs-corpus] ${pages.length} content pages under ${DOCS_SUBDIR}/`)

  const chunks: DocChunk[] = []
  for (const p of pages) {
    chunks.push(...chunkPage(p.title, p.slug, cleanMarkdown(p.raw)))
  }

  const corpus: Corpus = {
    docsCommit: docsHeadSha(docsRepo),
    pageCount: pages.length,
    chunkCount: chunks.length,
    chunks,
  }

  await mkdir(OUT_DIR, { recursive: true })
  await writeFile(OUT_FILE, JSON.stringify(corpus, null, 2) + '\n', 'utf8')
  console.log(
    `[docs-corpus] wrote ${OUT_FILE} — ${corpus.pageCount} pages, ${corpus.chunkCount} chunks, docs@${corpus.docsCommit.slice(0, 7)}`,
  )
}

// Run only when executed directly (`tsx build-docs-corpus.ts`), not when the
// pure helpers above are imported by a test.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error('[docs-corpus] FAILED:', err)
    process.exit(1)
  })
}
