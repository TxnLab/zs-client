import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Comments may cite only what a reader of this repository can open: the code,
 * `AGENTS.md`, and the protocol's own spec. A design wiki is not one of them —
 * it is not shipped with the code, it moves, and a comment citing it for a rule
 * points at something the reader cannot check.
 *
 * Two docblocks in a row are the other shape worth a guard: TypeScript, ESLint
 * and Prettier all accept them, the first documents nothing, and the reader sees
 * a paragraph above a symbol it does not describe.
 */

const ROOT = resolve(__dirname, '../..')
const SCANNED = ['src', 'scripts']
const ROOT_FILES = ['vite.config.ts', '.env.example']
const SKIP_DIRS = new Set(['node_modules', 'docs-corpus'])

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) return SKIP_DIRS.has(entry) ? [] : files(full)
    return /\.(ts|tsx|mjs|js|json|md)$/.test(entry) ? [full] : []
  })
}

const all = [
  ...SCANNED.flatMap((d) => files(join(ROOT, d))),
  ...ROOT_FILES.map((f) => join(ROOT, f)),
].filter((f) => !f.endsWith('comment-hygiene.test.ts'))

function offenders(pattern: RegExp, among: string[] = all): string[] {
  return among.flatMap((file) => {
    const text = readFileSync(file, 'utf8')
    const hits: string[] = []
    for (const m of text.matchAll(pattern)) {
      const line = text.slice(0, m.index).split('\n').length
      hits.push(`${relative(ROOT, file)}:${line}`)
    }
    return hits
  })
}

describe('comment hygiene', () => {
  it('cites no wiki page', () => {
    expect(offenders(/\bwiki\/|\bwiki:/g)).toEqual([])
  })

  it('cites no wiki page by its section path or as a [[link]]', () => {
    const section = '(?:decisions|questions|concepts|experiments|analyses|entities|sources)'
    const bare = new RegExp(`(?<![\\w./-])${section}/[a-z0-9-]+\\.md|\\[\\[${section}/`, 'g')
    expect(offenders(bare)).toEqual([])
  })

  it('cites no private planning doc by name', () => {
    // Bare page names slipped past the section-path rule: planning-cycle names,
    // the private plans/ tree, and the digest design note.
    expect(
      offenders(/-cycle-v\d|\bplans\/(?:future|active|done|archive)\/|model_digest\.md/g),
    ).toEqual([])
  })

  it("carries no path from someone's home directory", () => {
    expect(offenders(/\/Users\/[A-Za-z0-9_-]{2,}\//g)).toEqual([])
  })

  it('has no docblock directly above another docblock', () => {
    const code = all.filter((f) => /\.(ts|tsx|mjs|js)$/.test(f))
    expect(offenders(/\*\/[ \t]*\n[ \t]*\/\*\*/g, code)).toEqual([])
  })
})
