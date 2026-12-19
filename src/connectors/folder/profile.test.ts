import { describe, expect, it } from 'vitest'

import { createFakeFs } from '../../persistence/mirror/test-helpers.ts'
import { buildIndex } from './folder-index.ts'
import { classifyFolder, type RootMarkers } from './profile.ts'
import type { FolderDirectory } from './walk.ts'

const NONE: RootMarkers = { obsidian: false, git: false, manifest: false }

async function profileOf(files: Record<string, string>) {
  const fs = createFakeFs('Folder')
  for (const [path, text] of Object.entries(files)) fs.write(path, text)
  return (await buildIndex(fs.root as unknown as FolderDirectory, null)).report.profile
}

function code(n: number, dir = 'src'): Record<string, string> {
  return Object.fromEntries(Array.from({ length: n }, (_, i) => [`${dir}/f${i}.ts`, 'x']))
}

function notes(n: number, dir = 'notes'): Record<string, string> {
  return Object.fromEntries(Array.from({ length: n }, (_, i) => [`${dir}/n${i}.md`, 'x']))
}

describe('the folder profile, from a real walk', () => {
  it('calls an Obsidian vault a vault, scripts and all', async () => {
    expect(
      await profileOf({ '.obsidian/app.json': '{}', ...notes(40), ...code(5, 'scripts') }),
    ).toBe('vault')
  })

  it('calls a folder with a manifest a project, however many docs it has', async () => {
    expect(await profileOf({ 'package.json': '{}', ...notes(200, 'docs'), ...code(3) })).toBe(
      'project',
    )
    expect(await profileOf({ 'go.mod': 'module x', ...code(30) })).toBe('project')
  })

  it('calls a vault that is also a project mixed', async () => {
    expect(
      await profileOf({ '.obsidian/app.json': '{}', 'package.json': '{}', ...notes(10) }),
    ).toBe('mixed')
    expect(await profileOf({ '.obsidian/app.json': '{}', ...notes(20), ...code(40) })).toBe('mixed')
  })

  it('reads a folder with no markers by its mix of files', async () => {
    expect(await profileOf(notes(50))).toBe('vault')
    expect(await profileOf({ ...notes(10), ...code(40) })).toBe('project')
    expect(await profileOf({ ...notes(60), ...code(20) })).toBe('mixed')
  })

  // Vaults are often kept in git: .git alone is not code.
  it('does not call a vault in git a project', async () => {
    expect(await profileOf({ '.git/HEAD': 'ref', ...notes(50) })).toBe('vault')
    expect(await profileOf({ '.git/HEAD': 'ref', ...notes(60), ...code(20) })).toBe('project')
  })

  // Dependencies are skipped before they're counted, so a vault with a
  // node_modules in it stays a vault.
  it('counts only the code the walk kept', async () => {
    expect(await profileOf({ ...notes(20), ...code(200, 'tools/node_modules/pkg') })).toBe('vault')
  })
})

describe('classifyFolder thresholds', () => {
  it('needs 20 code files before code counts', () => {
    expect(classifyFolder(NONE, { notes: 0, code: 19 })).toBe('vault')
    expect(classifyFolder(NONE, { notes: 0, code: 20 })).toBe('project')
    expect(classifyFolder(NONE, { notes: 0, code: 0 })).toBe('vault')
  })

  it('splits project from mixed at half, and mixed from vault at a fifth', () => {
    expect(classifyFolder(NONE, { notes: 20, code: 20 })).toBe('project')
    expect(classifyFolder(NONE, { notes: 21, code: 20 })).toBe('mixed')
    expect(classifyFolder(NONE, { notes: 80, code: 20 })).toBe('mixed')
    expect(classifyFolder(NONE, { notes: 81, code: 20 })).toBe('vault')
    const git = { ...NONE, git: true }
    expect(classifyFolder(git, { notes: 80, code: 20 })).toBe('project')
    expect(classifyFolder(git, { notes: 81, code: 20 })).toBe('vault')
  })
})
