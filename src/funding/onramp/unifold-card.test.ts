import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * `@unifold/connect-react` + its required `@solana/web3.js` peer are ~700 KB.
 * They belong in a chunk nobody downloads unless they open the card lane.
 *
 * Rollup follows *static* imports straight through a `React.lazy` boundary, so
 * one static `import … from '@unifold/connect-react'` anywhere in the chat
 * import graph silently hoists the whole SDK into chat-view's eager
 * dependencies — the lazy boundary still compiles, still type-checks, still
 * passes every behavioural test, and the bundle quietly doubles.
 *
 * That already happened once. These tests are the guard: the SDK may only be
 * imported from modules that are themselves reachable *solely* via the dynamic
 * `import('./unifold-lane')` in `unifold-card.tsx`.
 */

const SRC = resolve(__dirname, '../..')

/** Modules allowed to statically import the Unifold SDK. */
const SDK_IMPORTERS = ['funding/onramp/unifold-lane.tsx', 'funding/onramp/unifold-config.ts']

/** Modules that live inside the lazy chunk and must not be statically imported. */
const LAZY_ONLY = ['unifold-lane', 'unifold-config']

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) return entry === 'node_modules' ? [] : sourceFiles(full)
    return /\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [full] : []
  })
}

/**
 * Value-carrying static imports: `import … from 'x'` and side-effect `import 'x'`.
 *
 * Skips `import('x')` (that's the dynamic form we want) and `import type … from
 * 'x'` (erased entirely by TypeScript, so it never reaches the bundler and
 * cannot pull a chunk into the eager graph). Note `import { type A } from 'x'`
 * is deliberately *not* skipped: under `verbatimModuleSyntax` that still emits
 * an `import {} from 'x'` side-effect, which does reach the bundler.
 */
function staticImports(source: string): string[] {
  const specifiers: string[] = []
  const withFrom = /(?:^|\n)\s*import\s+(?!type[\s{])[^;]*?from\s*['"]([^'"]+)['"]/g
  const bare = /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g
  for (const re of [withFrom, bare]) {
    let match
    while ((match = re.exec(source)) !== null) specifiers.push(match[1])
  }
  return specifiers
}

describe('Unifold SDK stays out of the eager bundle', () => {
  const files = sourceFiles(SRC).map((path) => ({
    path: relative(SRC, path).replaceAll('\\', '/'),
    imports: staticImports(readFileSync(path, 'utf8')),
  }))

  it('finds the source tree (guards against a silently empty scan)', () => {
    expect(files.length).toBeGreaterThan(50)
    expect(files.map((f) => f.path)).toContain('funding/onramp/unifold-card.tsx')
  })

  it('only the lazy-chunk modules statically import @unifold/*', () => {
    const importers = files
      .filter((f) => f.imports.some((s) => s.startsWith('@unifold/')))
      .map((f) => f.path)
      .sort()
    expect(importers).toEqual([...SDK_IMPORTERS].sort())
  })

  it('nothing statically imports @solana/web3.js', () => {
    // Not imported directly anywhere — it rides in as the SDK's peer, inside
    // the lazy chunk. A direct import would drag it into the eager graph.
    const importers = files
      .filter((f) => f.imports.some((s) => s.startsWith('@solana/')))
      .map((f) => f.path)
    expect(importers).toEqual([])
  })

  it('unifold-card.tsx reaches the lane only through a dynamic import', () => {
    const card = files.find((f) => f.path === 'funding/onramp/unifold-card.tsx')!
    expect(card.imports.some((s) => s.includes('unifold-lane'))).toBe(false)

    const source = readFileSync(join(SRC, 'funding/onramp/unifold-card.tsx'), 'utf8')
    expect(source).toMatch(/import\(\s*['"]\.\/unifold-lane['"]\s*\)/)
  })

  it('no module outside the lazy chunk statically imports it', () => {
    const offenders = files
      .filter((f) => !SDK_IMPORTERS.includes(f.path))
      .filter((f) => f.imports.some((s) => LAZY_ONLY.some((name) => s.endsWith(`/${name}`))))
      .map((f) => f.path)
    expect(offenders).toEqual([])
  })
})
