import { describe, expect, it, vi } from 'vitest'

const { made } = vi.hoisted(() => ({
  made: [] as Array<{ disposed: number; calls: number; fail: boolean }>,
}))

// buildIndex makes its own extractor when it isn't given one; this stands in
// for it, to see that it is made lazily and always disposed.
vi.mock('./extract.ts', async (importActual) => ({
  ...(await importActual<typeof import('./extract.ts')>()),
  createFolderExtractor: () => {
    const rec = { disposed: 0, calls: 0, fail: made.length > 0 && made[made.length - 1].fail }
    made.push(rec)
    return {
      async extract() {
        rec.calls++
        if (rec.fail) throw new Error('walk-stopping failure')
        return { ok: true, text: 'document text' }
      },
      dispose() {
        rec.disposed++
      },
    }
  },
}))

import { createFakeFs } from '../../persistence/mirror/test-helpers.ts'
import { buildIndex } from './folder-index.ts'
import type { FolderDirectory } from './walk.ts'

function root(files: Record<string, string>) {
  const fs = createFakeFs('V')
  for (const [p, t] of Object.entries(files)) fs.write(p, t)
  return fs.root as unknown as FolderDirectory
}

describe('buildIndex without an extractor', () => {
  it('makes none for a folder of notes', async () => {
    made.length = 0
    await buildIndex(root({ 'a.md': 'a' }), null)
    expect(made).toEqual([])
  })

  it('makes one for its documents, and disposes it when done', async () => {
    made.length = 0
    const { data } = await buildIndex(root({ 'a.pdf': 'x', 'b.pdf': 'y' }), null)
    expect(data.notes).toHaveLength(2)
    expect(made).toEqual([{ disposed: 1, calls: 2, fail: false }])
  })

  it('disposes it even when extraction throws out of the build', async () => {
    made.length = 0
    made.push({ disposed: 0, calls: 0, fail: true })
    await expect(buildIndex(root({ 'a.pdf': 'x' }), null)).rejects.toThrow('walk-stopping failure')
    expect(made[1]).toMatchObject({ disposed: 1, calls: 1 })
  })
})
