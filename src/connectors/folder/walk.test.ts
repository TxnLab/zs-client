import { describe, expect, it } from 'vitest'

import { createFakeFs } from '../../persistence/mirror/test-helpers.ts'
import {
  emptySkipCounts,
  fileKind,
  FOLDER_MAX_DOCUMENT_BYTES,
  FOLDER_MAX_FILE_BYTES,
  FOLDER_MAX_HTML_BYTES,
  FOLDER_MAX_NOTES,
  FOLDER_MAX_VISITED,
  isCodeName,
  isDocumentKind,
  isNoteName,
  maxFileBytes,
  walkFolder,
  type FolderDirectory,
} from './walk.ts'

function vault(files: Record<string, string>) {
  const fs = createFakeFs('Vault')
  for (const [path, text] of Object.entries(files)) fs.write(path, text)
  return { fs, root: fs.root as unknown as FolderDirectory }
}

const paths = async (files: Record<string, string>) =>
  (await walkFolder(vault(files).root)).notes.map((n) => n.path)

describe('walkFolder: which files are notes', () => {
  it('keeps notes and documents, skips dot-entries, other types and oversized files', async () => {
    const { fs, root } = vault({
      'Home.md': '# Home',
      'Projects/Alpha.markdown': 'alpha',
      'Projects/log.TXT': 'a log',
      '.obsidian/workspace.json': '{}',
      '.obsidian/notes.md': 'config, not a note',
      '.trash/deleted.md': 'deleted',
      'Projects/.hidden.md': 'hidden note',
      '.git/HEAD': 'ref',
      'Attachments/diagram.png': 'png',
      'Attachments/paper.pdf': 'pdf',
      'Attachments/Report.DOCX': 'docx',
      'Attachments/page.htm': '<p>x</p>',
      'Attachments/site.html': '<p>y</p>',
      'Attachments/deck.pptx': 'pptx',
      'Attachments/old.doc': 'doc',
      'Big.md': 'x'.repeat(FOLDER_MAX_FILE_BYTES + 1),
      'AtCap.md': 'x'.repeat(FOLDER_MAX_FILE_BYTES),
    })
    fs.writeBytes('Docs/AtCap.pdf', new Uint8Array(FOLDER_MAX_DOCUMENT_BYTES))
    fs.writeBytes('Docs/Big.pdf', new Uint8Array(FOLDER_MAX_DOCUMENT_BYTES + 1))
    fs.writeBytes('Docs/Big.docx', new Uint8Array(FOLDER_MAX_DOCUMENT_BYTES + 1))
    fs.writeBytes('Docs/AtCap.html', new Uint8Array(FOLDER_MAX_HTML_BYTES))
    fs.writeBytes('Docs/Big.html', new Uint8Array(FOLDER_MAX_HTML_BYTES + 1))
    // A note's cap applies to a note even beside a document's larger one.
    fs.writeBytes('Docs/Big.txt', new Uint8Array(FOLDER_MAX_FILE_BYTES + 1))
    const walked = await walkFolder(root)
    expect(walked.notes.map((n) => [n.path, n.kind])).toEqual([
      ['AtCap.md', 'markdown'],
      ['Attachments/Report.DOCX', 'docx'],
      ['Attachments/page.htm', 'html'],
      ['Attachments/paper.pdf', 'pdf'],
      ['Attachments/site.html', 'html'],
      ['Docs/AtCap.html', 'html'],
      ['Docs/AtCap.pdf', 'pdf'],
      ['Home.md', 'markdown'],
      ['Projects/Alpha.markdown', 'markdown'],
      ['Projects/log.TXT', 'text'],
    ])
    // .obsidian, .trash, .git (each counted once, never entered) + .hidden.md
    expect(walked.skipped).toEqual({ ...emptySkipCounts(), hidden: 4, type: 3, size: 5 })
    expect(walked.stopped).toBeNull()
  })

  it('carries what the index needs to read a file later and to date it', async () => {
    const { fs, root } = vault({ 'a.pdf': 'bytes' })
    const [note] = (await walkFolder(root)).notes
    expect(note).toMatchObject({ path: 'a.pdf', kind: 'pdf', size: 5 })
    expect(note.revision).toBe(`5:${note.lastModified}`)
    expect(new TextDecoder().decode(await note.bytes())).toBe('bytes')
    expect(await note.text()).toBe('bytes')
    expect(fs.read('a.pdf')).toBe('bytes')
  })

  it('gives each kind its own size cap', () => {
    expect(maxFileBytes('markdown')).toBe(FOLDER_MAX_FILE_BYTES)
    expect(maxFileBytes('text')).toBe(FOLDER_MAX_FILE_BYTES)
    expect(maxFileBytes('pdf')).toBe(FOLDER_MAX_DOCUMENT_BYTES)
    expect(maxFileBytes('docx')).toBe(FOLDER_MAX_DOCUMENT_BYTES)
    expect(maxFileBytes('html')).toBe(FOLDER_MAX_HTML_BYTES)
    expect(FOLDER_MAX_DOCUMENT_BYTES).toBe(20 * 1024 * 1024)
    expect(FOLDER_MAX_HTML_BYTES).toBe(5 * 1024 * 1024)
  })

  it('names a kind by the last extension only, in any case', () => {
    expect(fileKind('a.PDF')).toBe('pdf')
    expect(fileKind('a.pdf.png')).toBeNull()
    expect(fileKind('a.png.pdf')).toBe('pdf')
    expect(fileKind('.pdf')).toBeNull()
    expect(fileKind('pdf')).toBeNull()
    expect(fileKind('a.')).toBeNull()
    expect(fileKind('a.constructor')).toBeNull()
    expect(isDocumentKind('pdf') && isDocumentKind('docx') && isDocumentKind('html')).toBe(true)
    expect(isDocumentKind('markdown') || isDocumentKind('text')).toBe(false)
  })

  // Legal on macOS/Linux, but a path folder__read refuses: searchable-but-
  // unreadable would send the model to a dead end, so they aren't indexed.
  it('skips names a read could not round-trip, and a second spelling of one path', async () => {
    const { root } = vault({
      'back\\slash.md': 'b',
      'nul\0.md': 'n',
      'line\nbreak.md': 'l',
      'carriage\rreturn.pdf': 'c',
      'Cafe\u0301.md': 'decomposed',
      'Caf\u00e9.md': 'composed',
      'ok.md': 'ok',
    })
    const walked = await walkFolder(root)
    expect(walked.notes.map((n) => n.path).filter((p) => p !== 'ok.md')).toHaveLength(1)
    expect(walked.notes.map((n) => n.path)).toContain('ok.md')
    expect(walked.skipped.name).toBe(5)
  })

  // An excluded file is counted as excluded, whatever its name: never as one
  // that couldn't be read.
  it('counts an unreadable name as excluded when a rule excludes it anyway', async () => {
    const { root } = vault({
      'package.json': '{}',
      '.gitignore': 'ig*\n',
      'ig\\nored.md': 'ignored',
      'id_rsa\nx': 'key',
      'node_modules/a.md': 'dep',
      'bad\\dir/a.md': 'in a folder with a bad name',
      'bad\nname.md': 'unreadable',
    })
    const walked = await walkFolder(root)
    expect(walked.notes).toEqual([])
    expect(walked.skipped).toMatchObject({ ignored: 1, secret: 1, dependency: 1, name: 2 })
  })

  it('counts an unreadable name as that, not as code or another type', async () => {
    const { root } = vault({ 'a\nb.py': 'code', 'c\nd.png': 'png', 'ok.md': 'ok' })
    const walked = await walkFolder(root)
    expect(walked.skipped).toMatchObject({ name: 2, code: 0, type: 0 })
  })

  it('keeps the first spelling whichever form comes first', async () => {
    const { root } = vault({ 'Caf\u00e9.md': 'composed', 'Cafe\u0301.md': 'decomposed' })
    const walked = await walkFolder(root)
    expect(walked.notes.map((n) => n.path)).toEqual(['Caf\u00e9.md'])
    expect(walked.skipped.name).toBe(1)
  })

  it(`stops at ${FOLDER_MAX_NOTES} notes and says so`, async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i <= FOLDER_MAX_NOTES; i++) files[`n${i}.md`] = 'x'
    const { root } = vault(files)
    const walked = await walkFolder(root)
    expect(walked.notes).toHaveLength(FOLDER_MAX_NOTES)
    expect(walked.stopped).toBe('notes')
  })

  it('does not treat a bare extension as a note name', () => {
    expect(isNoteName('.md')).toBe(false)
    expect(isNoteName('md')).toBe(false)
    expect(isNoteName('a.md')).toBe(true)
    expect(isNoteName('a.md.png')).toBe(false)
  })

  it('counts a file that vanishes between listing and stat instead of failing the walk', async () => {
    const { fs, root } = vault({ 'a.md': 'a', 'b.md': 'b' })
    fs.vanishNextStat('a.md')
    const walked = await walkFolder(root)
    expect(walked.notes.map((n) => n.path)).toEqual(['b.md'])
    expect(walked.skipped.gone).toBe(1)
  })
})

// A vault with none of the new rules' triggers indexes what it always did:
// every note outside a dot-entry, under the size cap. Folders named like build
// output, with no project marker anywhere, are just folders.
describe('walkFolder: a plain vault is unchanged', () => {
  it('keeps every note it kept before the skip rules existed', async () => {
    const files = {
      'Home.md': '# Home',
      'Daily/2026-09-28.md': 'today',
      'Build/Deck plan.md': 'capitalised, a notes folder',
      'build/log.md': 'lowercase, still a notes folder here',
      'vendor/Acme.md': 'a vendor I work with',
      'dist/Handout.txt': 'handout',
      'out/Draft.markdown': 'draft',
      'target/Goals.md': 'goals',
      'coverage/Insurance.md': 'policy',
      'Attachments/diagram.png': 'png',
      '.obsidian/app.json': '{}',
      '.trash/old.md': 'deleted',
    }
    expect(await paths(files)).toEqual([
      'Build/Deck plan.md',
      'Daily/2026-09-28.md',
      'Home.md',
      'build/log.md',
      'coverage/Insurance.md',
      'dist/Handout.txt',
      'out/Draft.markdown',
      'target/Goals.md',
      'vendor/Acme.md',
    ])
    const walked = await walkFolder(vault(files).root)
    expect(walked.skipped).toEqual({ ...emptySkipCounts(), hidden: 2, type: 1 })
    expect(walked.markers).toEqual({ obsidian: true, git: false, manifest: false })
  })
})

describe('walkFolder: default skip folders', () => {
  it('skips node_modules and the other dependency folders anywhere, in a vault too', async () => {
    const walked = await walkFolder(
      vault({
        'Home.md': 'home',
        'node_modules/pkg/README.md': 'a dependency readme',
        'Projects/app/node_modules/dep/CHANGELOG.md': 'deep dependency',
        'a/b/c/node_modules/x/README.md': 'three deep',
        'bower_components/lib/README.md': 'bower',
        'scripts/__pycache__/notes.md': 'cache',
        'venv/lib/README.txt': 'virtualenv',
        'ios/DerivedData/Build/log.txt': 'xcode',
      }).root,
    )
    expect(walked.notes.map((n) => n.path)).toEqual(['Home.md'])
    // Three node_modules, bower_components, __pycache__, venv, DerivedData.
    expect(walked.skipped.dependency).toBe(7)
  })

  it('matches the names exactly, case included', async () => {
    expect(
      await paths({
        'Node_Modules/a.md': 'not the npm folder',
        'NODE_MODULES/b.md': 'nor this',
        'node_modules2/c.md': 'nor this',
        'pods/d.md': 'lowercase is not CocoaPods',
      }),
    ).toEqual(['NODE_MODULES/b.md', 'Node_Modules/a.md', 'node_modules2/c.md', 'pods/d.md'])
  })

  it('skips build output beside a project manifest', async () => {
    for (const manifest of ['package.json', 'go.mod', 'Cargo.toml', 'pyproject.toml']) {
      const walked = await walkFolder(
        vault({
          [manifest]: '{}',
          'README.md': 'readme',
          'build/notes.md': 'build output',
          'vendor/lib/README.md': 'vendored',
          'dist/index.md': 'dist',
          'out/x.md': 'out',
          'target/y.md': 'cargo target',
          'coverage/lcov.md': 'coverage',
          'docs/guide.md': 'guide',
        }).root,
      )
      expect(walked.notes.map((n) => n.path)).toEqual(['README.md', 'docs/guide.md'])
      expect(walked.skipped.dependency).toBe(6)
      expect(walked.markers.manifest).toBe(true)
    }
  })

  it('skips build output anywhere below a project marker, however deep', async () => {
    expect(
      await paths({
        'package.json': '{}',
        'packages/web/build/out.md': 'nested build',
        'packages/web/src/vendor/x.md': 'nested vendor',
        'packages/web/docs/api.md': 'docs',
      }),
    ).toEqual(['packages/web/docs/api.md'])
  })

  // A project inside a vault: its build output is skipped, the vault's own
  // folders with the same names are not.
  it('scopes a nested project to its own folder', async () => {
    const walked = await walkFolder(
      vault({
        'build/Ideas.md': 'the vault’s build notes',
        'Code/app/.git/HEAD': 'ref',
        'Code/app/build/generated.md': 'build output',
        'Code/app/vendor/lib/README.md': 'vendored',
        'Code/app/README.md': 'the app',
        'Code/lib/package.json': '{}',
        'Code/lib/dist/bundle.md': 'dist',
        'Code/lib/NOTES.md': 'lib notes',
        'Code/vendor/Acme.md': 'beside the projects, not in one',
      }).root,
    )
    expect(walked.notes.map((n) => n.path)).toEqual([
      'Code/app/README.md',
      'Code/lib/NOTES.md',
      'Code/vendor/Acme.md',
      'build/Ideas.md',
    ])
    expect(walked.skipped.dependency).toBe(3)
    // Markers are the root's own.
    expect(walked.markers).toEqual({ obsidian: false, git: false, manifest: false })
  })

  it('treats a `.git` file (a worktree or submodule) as a project marker too', async () => {
    expect(
      await paths({ '.git': 'gitdir: ../.git/worktrees/x', 'build/a.md': 'a', 'b.md': 'b' }),
    ).toEqual(['b.md'])
  })
})

describe('walkFolder: .gitignore', () => {
  it('skips what the root .gitignore matches, files and folders', async () => {
    const walked = await walkFolder(
      vault({
        '.gitignore': 'drafts/\n*.tmp.md\nprivate.md\n# a comment\n\n',
        'drafts/a.md': 'draft',
        'x.tmp.md': 'temp',
        'private.md': 'private',
        'sub/private.md': 'unanchored, so ignored here too',
        'keep.md': 'kept',
      }).root,
    )
    expect(walked.notes.map((n) => n.path)).toEqual(['keep.md'])
    // drafts/, x.tmp.md, private.md, sub/private.md
    expect(walked.skipped.ignored).toBe(4)
    // The .gitignore itself is a dot-entry.
    expect(walked.skipped.hidden).toBe(1)
  })

  it('anchors a pattern with a leading slash to its own folder', async () => {
    expect(
      await paths({
        '.gitignore': '/top.md\n',
        'top.md': 'ignored',
        'sub/top.md': 'kept: the pattern is anchored',
      }),
    ).toEqual(['sub/top.md'])
  })

  it('anchors a pattern with a slash in the middle', async () => {
    expect(
      await paths({
        '.gitignore': 'notes/old.md\n',
        'notes/old.md': 'ignored',
        'deep/notes/old.md': 'kept: anchored by its inner slash',
      }),
    ).toEqual(['deep/notes/old.md'])
  })

  it('matches a trailing-slash pattern against folders only', async () => {
    expect(
      await paths({
        '.gitignore': 'logs/\n',
        'logs/today.md': 'in an ignored folder',
        'other/logs': 'a file named logs is not a folder',
        'logs.md': 'kept',
      }),
    ).toEqual(['logs.md'])
    const walked = await walkFolder(
      vault({ '.gitignore': 'logs/\n', 'logs/a.md': 'a', 'other/logs': 'a file' }).root,
    )
    expect(walked.skipped.ignored).toBe(1)
    expect(walked.skipped.type).toBe(1)
  })

  it('re-includes with a negation', async () => {
    expect(
      await paths({
        '.gitignore': '*.md\n!keep.md\n',
        'a.md': 'ignored',
        'keep.md': 'negated back in',
        'sub/keep.md': 'also back in',
      }),
    ).toEqual(['keep.md', 'sub/keep.md'])
  })

  it('applies a nested .gitignore below its own folder, relative to it', async () => {
    expect(
      await paths({
        'sub/.gitignore': 'local.md\n/anchored.md\n',
        'sub/local.md': 'ignored by sub',
        'sub/anchored.md': 'ignored, anchored to sub',
        'sub/deeper/anchored.md': 'kept: anchored to sub, not deeper',
        'local.md': 'kept: above the nested file',
      }),
    ).toEqual(['local.md', 'sub/deeper/anchored.md'])
  })

  it('lets a deeper .gitignore override a parent, either way', async () => {
    expect(
      await paths({
        '.gitignore': '*.draft.md\nshared.md\n',
        'a.draft.md': 'ignored by root',
        'docs/.gitignore': '!*.draft.md\nlocal.md\n',
        'docs/b.draft.md': 'the nested negation re-includes it',
        'docs/local.md': 'the nested file adds its own rule',
        'docs/shared.md': 'root rule still applies below',
        'local.md': 'kept: the nested rule is scoped to docs',
      }),
    ).toEqual(['docs/b.draft.md', 'local.md'])
  })

  // Git's rule: a file can't be re-included if a parent folder is excluded.
  it('cannot re-include anything under an ignored folder', async () => {
    const walked = await walkFolder(
      vault({
        '.gitignore': 'private/\n!private/keep.md\n',
        'private/keep.md': 'still out: its folder is never entered',
        'private/.gitignore': '!keep.md\n',
        'ok.md': 'ok',
      }).root,
    )
    expect(walked.notes.map((n) => n.path)).toEqual(['ok.md'])
    expect(walked.skipped.ignored).toBe(1)
  })

  it('applies the rules whatever order the folder lists its entries in', async () => {
    // The fake lists in insertion order: the ignore file comes last here.
    expect(await paths({ 'a.md': 'ignored', 'b.md': 'kept', '.gitignore': 'a.md\n' })).toEqual([
      'b.md',
    ])
  })

  // macOS lists names decomposed; an ignore file typed on a Mac is composed.
  it('matches a composed pattern to a decomposed name, and the reverse', async () => {
    expect(
      await paths({ '.gitignore': 'Caf\u00e9.md\n', 'Cafe\u0301.md': 'ignored', 'ok.md': 'ok' }),
    ).toEqual(['ok.md'])
    expect(
      await paths({ '.gitignore': 'Cafe\u0301/\n', 'Caf\u00e9/a.md': 'ignored', 'ok.md': 'ok' }),
    ).toEqual(['ok.md'])
  })

  it('honours a .gitignore in a vault with no project marker', async () => {
    expect(await paths({ '.gitignore': 'Journal/\n', 'Journal/x.md': 'j', 'y.md': 'y' })).toEqual([
      'y.md',
    ])
  })

  it('ignores an ignore file too large to be one', async () => {
    expect(
      await paths({
        '.gitignore': `a.md\n${'#'.repeat(FOLDER_MAX_FILE_BYTES)}`,
        'a.md': 'kept: the rules were not read',
      }),
    ).toEqual(['a.md'])
  })

  it('skips what .gitignore matches before the dependency rule counts it', async () => {
    const walked = await walkFolder(
      vault({ '.gitignore': 'node_modules/\n', 'node_modules/x/README.md': 'r', 'a.md': 'a' }).root,
    )
    expect(walked.skipped).toMatchObject({ ignored: 1, dependency: 0 })
  })
})

describe('walkFolder: secrets and code by name', () => {
  it('never opens key and credential files, and counts them', async () => {
    const files: Record<string, string> = {
      'server.pem': 'x',
      'tls.key': 'x',
      'cert.p12': 'x',
      'cert.pfx': 'x',
      'release.keystore': 'x',
      'app.jks': 'x',
      'putty.ppk': 'x',
      'vault.kdbx': 'x',
      'prod.tfvars': 'x',
      'terraform.tfstate': 'x',
      'terraform.tfstate.backup': 'x',
      id_rsa: 'x',
      'id_rsa.pub': 'x',
      id_ed25519: 'x',
      'id_ecdsa.txt': 'a note-looking name, still a key',
      credentials: 'x',
      'credentials.json': 'x',
      'credentials-prod.json': 'x',
      'secrets.json': 'x',
      'secrets.prod.yaml': 'x',
      'secrets.yml': 'x',
      'secrets.toml': 'x',
      'service-account-prod.json': 'x',
      kubeconfig: 'x',
      htpasswd: 'x',
      'Secrets of the Nile.md': 'a note title, not a secret file',
      'secrets.md': 'a note about secrets',
      'API keys.md': 'a note (its content is redacted, not skipped)',
    }
    const walked = await walkFolder(vault(files).root)
    expect(walked.notes.map((n) => n.path)).toEqual([
      'API keys.md',
      'Secrets of the Nile.md',
      'secrets.md',
    ])
    expect(walked.skipped.secret).toBe(Object.keys(files).length - 3)
  })

  it('counts code files for the profile without indexing them', async () => {
    const walked = await walkFolder(
      vault({
        'src/a.ts': 'x',
        'src/b.tsx': 'x',
        'main.go': 'x',
        'lib.rs': 'x',
        'app.py': 'x',
        'README.md': 'readme',
        'image.png': 'x',
      }).root,
    )
    expect(walked.notes.map((n) => n.path)).toEqual(['README.md'])
    expect(walked.skipped).toMatchObject({ code: 5, type: 1 })
  })
})

describe('walkFolder: the visited budget', () => {
  it('stops after the budget of entries, and says how many it scanned', async () => {
    // Five folders of ten notes: the root's 5 entries, one whole folder (15),
    // then the budget runs out part-way through the next.
    const files: Record<string, string> = {}
    for (let d = 0; d < 5; d++) for (let n = 0; n < 10; n++) files[`d${d}/n${n}.md`] = 'x'
    const walked = await walkFolder(vault(files).root, { maxNotes: 1000, maxVisited: 20 })
    expect(walked.stopped).toBe('scan')
    expect(walked.visited).toBe(20)
    expect(walked.notes).toHaveLength(10)
    expect(new Set(walked.notes.map((n) => n.path.split('/')[0])).size).toBe(1)
  })

  it('counts a skipped folder once, never its contents', async () => {
    const files: Record<string, string> = { 'a.md': 'a' }
    for (let i = 0; i < 100; i++) files[`node_modules/p${i}/README.md`] = 'x'
    const walked = await walkFolder(vault(files).root, { maxNotes: 1000, maxVisited: 5 })
    expect(walked.stopped).toBeNull()
    expect(walked.visited).toBe(2)
    expect(walked.notes.map((n) => n.path)).toEqual(['a.md'])
  })

  it('does not stop at exactly the budget', async () => {
    const walked = await walkFolder(vault({ 'a.md': 'a', 'b.md': 'b' }).root, {
      maxNotes: 1000,
      maxVisited: 2,
    })
    expect(walked.stopped).toBeNull()
    expect(walked.visited).toBe(2)
    expect(walked.notes).toHaveLength(2)
  })

  // A folder cut off mid-listing may not have reached its .gitignore yet.
  it('keeps nothing from a folder it stopped listing part-way', async () => {
    const walked = await walkFolder(
      vault({ 'a.md': 'a', 'b.md': 'b', 'c.md': 'c', '.gitignore': 'a.md\n' }).root,
      { maxNotes: 1000, maxVisited: 3 },
    )
    expect(walked.stopped).toBe('scan')
    expect(walked.notes).toEqual([])
  })

  it(`uses ${FOLDER_MAX_VISITED.toLocaleString('en-US')} entries by default`, async () => {
    expect(FOLDER_MAX_VISITED).toBe(50_000)
    const files: Record<string, string> = {}
    for (let i = 0; i <= FOLDER_MAX_VISITED; i++) files[`f${i}.png`] = ''
    const walked = await walkFolder(vault(files).root)
    expect(walked.stopped).toBe('scan')
    expect(walked.visited).toBe(FOLDER_MAX_VISITED)
  })
})

// Pins from the mutation run.
describe('walkFolder: edges the mutation run found unpinned', () => {
  it('counts code by its last extension, in any case', () => {
    for (const name of ['a.test.ts', 'x.d.ts', 'jquery.min.js', 'App.TS', 'Main.JAVA']) {
      expect(isCodeName(name)).toBe(true)
    }
    for (const name of ['ts', '.ts', 'notes.ts.md', 'a.tsx.png'])
      expect(isCodeName(name)).toBe(false)
  })

  it('walks on when a .gitignore vanishes between listing and reading it', async () => {
    const { fs, root } = vault({ '.gitignore': 'a.md\n', 'a.md': 'a', 'b.md': 'b' })
    fs.vanishNextStat('.gitignore')
    const walked = await walkFolder(root)
    expect(walked.notes.map((n) => n.path)).toEqual(['a.md', 'b.md'])
  })

  it('reads an ignore file of exactly the size cap', async () => {
    const rules = 'a.md\n'
    expect(
      await paths({
        '.gitignore': rules + '#'.repeat(FOLDER_MAX_FILE_BYTES - rules.length),
        'a.md': 'ignored',
        'b.md': 'kept',
      }),
    ).toEqual(['b.md'])
  })

  it('does not read a folder named .gitignore as rules', async () => {
    expect(await paths({ '.gitignore/a.md': 'a.md', 'a.md': 'kept' })).toEqual(['a.md'])
  })

  it('takes only a .obsidian folder as the vault marker, not a file', async () => {
    const file = await walkFolder(vault({ '.obsidian': '{}', 'a.md': 'a' }).root)
    expect(file.markers.obsidian).toBe(false)
    const dir = await walkFolder(vault({ '.obsidian/app.json': '{}', 'a.md': 'a' }).root)
    expect(dir.markers.obsidian).toBe(true)
  })
})

describe('walkFolder: .git and Pods, as ruled', () => {
  const buildish = {
    'build/Deck.md': 'a notes folder',
    'out/Draft.md': 'a notes folder',
    'vendor/Acme.md': 'a notes folder',
    'Home.md': 'home',
  }

  // Vaults are often kept in git (obsidian-git); .git beside .obsidian is not
  // a project.
  it('keeps build-named notes folders in a git-tracked Obsidian vault', async () => {
    expect(await paths({ '.obsidian/app.json': '{}', '.git/HEAD': 'ref', ...buildish })).toEqual([
      'Home.md',
      'build/Deck.md',
      'out/Draft.md',
      'vendor/Acme.md',
    ])
  })

  it('still counts a manifest beside .obsidian as a project', async () => {
    expect(await paths({ '.obsidian/app.json': '{}', 'package.json': '{}', ...buildish })).toEqual([
      'Home.md',
    ])
  })

  it('counts a project’s own .git inside a git-tracked vault', async () => {
    expect(
      await paths({
        '.obsidian/app.json': '{}',
        '.git/HEAD': 'ref',
        'build/Notes.md': 'the vault’s',
        'Code/app/.git/HEAD': 'ref',
        'Code/app/build/generated.md': 'build output',
        'Code/app/README.md': 'the app',
      }),
    ).toEqual(['Code/app/README.md', 'build/Notes.md'])
  })

  it('skips Pods only in a project, and only beside its Podfile', async () => {
    const pods = { 'Pods/Lib/README.md': 'cocoapods', 'App.md': 'app' }
    // A project with its Podfile: CocoaPods.
    expect(await paths({ '.git/HEAD': 'ref', Podfile: 'x', ...pods })).toEqual(['App.md'])
    // A project without one: some other Pods folder.
    expect(await paths({ '.git/HEAD': 'ref', ...pods })).toEqual(['App.md', 'Pods/Lib/README.md'])
    // A Podfile outside any project, and a vault's podcasts folder.
    expect(await paths({ Podfile: 'x', ...pods })).toEqual(['App.md', 'Pods/Lib/README.md'])
    expect(await paths({ 'Pods/Episode 12.md': 'notes', 'Home.md': 'h' })).toEqual([
      'Home.md',
      'Pods/Episode 12.md',
    ])
  })

  it('still always skips DerivedData', async () => {
    expect(await paths({ 'DerivedData/log.md': 'xcode', 'a.md': 'a' })).toEqual(['a.md'])
  })
})
