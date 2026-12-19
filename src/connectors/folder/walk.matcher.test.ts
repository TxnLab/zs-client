import { describe, expect, it, vi } from 'vitest'

// The `.gitignore` matcher is its own chunk, loaded on the first ignore file a
// walk meets. One that won't load (a stale tab after a deploy) must fail the
// walk, not index without the rules, and the next walk must try again.
const h = vi.hoisted(() => ({ fail: true }))
vi.mock('ignore', async (importOriginal) => {
  if (h.fail) throw new Error('Failed to fetch dynamically imported module')
  return importOriginal()
})

import { createFakeFs } from '../../persistence/mirror/test-helpers.ts'
import { walkFolder, type FolderDirectory } from './walk.ts'

describe('the .gitignore matcher failing to load', () => {
  it('fails the walk, then loads on the next one', async () => {
    const fs = createFakeFs('Vault')
    fs.write('.gitignore', 'a.md\n')
    fs.write('a.md', 'ignored')
    fs.write('b.md', 'kept')
    const root = fs.root as unknown as FolderDirectory
    await expect(walkFolder(root)).rejects.toThrow()
    h.fail = false
    vi.resetModules()
    const walked = await walkFolder(root)
    expect(walked.notes.map((n) => n.path)).toEqual(['b.md'])
  })

  it('needs no matcher for a folder without a .gitignore', async () => {
    h.fail = true
    const fs = createFakeFs('Vault')
    fs.write('a.md', 'a')
    const walked = await walkFolder(fs.root as unknown as FolderDirectory)
    expect(walked.notes.map((n) => n.path)).toEqual(['a.md'])
  })
})
