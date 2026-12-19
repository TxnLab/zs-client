// The local folder's walk: which files in a picked folder to index (notes and
// documents), and why every other entry was left out. Pure over a structural, READ-ONLY
// handle type, so the worker, the in-process fallback and the tests all run
// this same code, and nothing here can write to the user's folder: the handle
// type below has no write member to call.
//
// One walk serves any folder, a note vault or a code project.
// Its
// skip rules keep a project from flooding the index with its dependencies
// and keep secrets out of it; its visited budget bounds the walk itself,
// separately from the cap on notes kept.

import type { Ignore } from 'ignore'

import { revisionOf } from '../../persistence/mirror/backends/fs-access.ts'
import type { RootMarkers } from './profile.ts'
import { isSecretFileName } from './secrets.ts'

/** Pasted logs and exports, not notes: indexing one would crowd every search. */
export const FOLDER_MAX_FILE_BYTES = 1024 * 1024
/**
 * PDF and Word files, whose bytes are mostly layout, fonts and images (about
 * 1% of a PDF's bytes are its text). Google Drive's download cap.
 */
export const FOLDER_MAX_DOCUMENT_BYTES = 20 * 1024 * 1024
/** A saved web page, which can inline its stylesheets, scripts and images. */
export const FOLDER_MAX_HTML_BYTES = 5 * 1024 * 1024
/** A bound on first-index time and at-rest size, over files of every kind; past it the walk stops. */
export const FOLDER_MAX_NOTES = 10_000
/**
 * Entries listed, files and folders alike, before the walk gives up: a bound
 * on the walk's own time in a folder too big to have picked (a home folder, a
 * monorepo). A skipped folder counts once, since it is never entered.
 */
export const FOLDER_MAX_VISITED = 50_000

export const NOTE_EXTENSIONS = ['.md', '.markdown', '.txt']

/** What an indexed file is: a note (read as text) or a document (extracted). */
export type FileKind = 'markdown' | 'text' | 'pdf' | 'docx' | 'html'

const KIND_BY_EXTENSION: Readonly<Record<string, FileKind>> = {
  md: 'markdown',
  markdown: 'markdown',
  txt: 'text',
  pdf: 'pdf',
  docx: 'docx',
  html: 'html',
  htm: 'html',
}

export function isDocumentKind(kind: FileKind): kind is 'pdf' | 'docx' | 'html' {
  return kind === 'pdf' || kind === 'docx' || kind === 'html'
}

/** The size past which a file of this kind is left out. */
export function maxFileBytes(kind: FileKind): number {
  switch (kind) {
    case 'pdf':
    case 'docx':
      return FOLDER_MAX_DOCUMENT_BYTES
    case 'html':
      return FOLDER_MAX_HTML_BYTES
    default:
      return FOLDER_MAX_FILE_BYTES
  }
}

/** Dependency, cache and build-tool folders that never hold the user's notes. */
export const ALWAYS_SKIP_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  'bower_components',
  '__pycache__',
  // Dot-folders are skipped before this is asked; listed so the set says
  // what it means.
  '.venv',
  'venv',
  '.next',
  '.nuxt',
  'DerivedData',
])

/**
 * Build output and vendored code in a project, but ordinary folder names in a
 * vault: skipped only below a project marker (isProjectFolder). Exact case,
 * as the tools that make them spell them. `Pods` (CocoaPods) also needs its
 * Podfile beside it: in a vault it could be a podcasts folder.
 */
export const PROJECT_SKIP_DIRS: ReadonlySet<string> = new Set([
  'build',
  'dist',
  'out',
  'target',
  'coverage',
  'vendor',
  'Pods',
])

const MANIFESTS: ReadonlySet<string> = new Set([
  'package.json',
  'go.mod',
  'Cargo.toml',
  'pyproject.toml',
])

/**
 * Whether a folder's own entries mark it as a project, which makes
 * PROJECT_SKIP_DIRS apply in it and everything below it. A manifest always
 * does. `.git` does only where there is no `.obsidian`: vaults are often kept
 * in git, and a vault's `build/` or `out/` is a notes folder.
 */
export function isProjectFolder(names: ReadonlySet<string>): boolean {
  if ([...MANIFESTS].some((m) => names.has(m))) return true
  return names.has('.git') && !names.has('.obsidian')
}

/** Counted for the folder's profile; not indexed until code search exists (phase 2). */
const CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'go',
  'rs',
  'java',
  'kt',
  'swift',
  'c',
  'h',
  'cc',
  'cpp',
  'hpp',
  'cs',
  'rb',
  'php',
  'scala',
  'sh',
  'sql',
  'vue',
  'svelte',
  'lua',
  'dart',
  'ex',
  'exs',
  'zig',
  'm',
  'mm',
])

// ─── Handles ────────────────────────────────────────────────────────

export interface FolderFile {
  readonly kind: 'file'
  readonly name: string
  getFile(): Promise<{
    size: number
    lastModified: number
    text(): Promise<string>
    arrayBuffer(): Promise<ArrayBuffer>
  }>
}

export interface FolderDirectory {
  readonly kind: 'directory'
  readonly name: string
  entries(): AsyncIterableIterator<[string, FolderDirectory | FolderFile]>
  getDirectoryHandle(name: string): Promise<FolderDirectory>
  getFileHandle(name: string): Promise<FolderFile>
}

// ─── Result ─────────────────────────────────────────────────────────

/** Why entries were left out. Counts only: never a name or a path. */
export interface SkipCounts {
  /** Dot-files and dot-folders (`.obsidian/`, `.git/`, `.env` …), each counted once. */
  hidden: number
  /** Matched by a `.gitignore` in the folder. */
  ignored: number
  /** Dependency and build folders (ALWAYS_SKIP_DIRS, PROJECT_SKIP_DIRS), each counted once. */
  dependency: number
  /** Key, keystore and credential files (secrets.ts), never opened. */
  secret: number
  /** Source code: counted for the profile, not indexed yet. */
  code: number
  /** Neither a note, a document nor code. */
  type: number
  /** Over its kind's size cap (maxFileBytes). */
  size: number
  /** Vanished between listing and stat. */
  gone: number
  /**
   * A name `folder__read` could not round-trip: a backslash, NUL or line break
   * (legal on macOS and Linux), or a second spelling of a path already walked
   * that is the same once Unicode-normalized.
   */
  name: number
  /**
   * The rest are set when a document is extracted (folder-index.ts), never by
   * the walk: only a file that passed every rule above can reach extraction.
   * A document with no text (a scanned PDF: we don't OCR).
   */
  notext: number
  /** A document the extractor couldn't read (damaged, encrypted, unsupported). */
  failed: number
  /** A document whose extraction ran past its time budget. */
  timeout: number
  /** A document left out once the documents' text budget was spent. */
  budget: number
}

export function emptySkipCounts(): SkipCounts {
  return {
    hidden: 0,
    ignored: 0,
    dependency: 0,
    secret: 0,
    code: 0,
    type: 0,
    size: 0,
    gone: 0,
    name: 0,
    notext: 0,
    failed: 0,
    timeout: 0,
    budget: 0,
  }
}

/** Where the walk stopped early: the note cap, or the visited budget. */
export type WalkStop = 'notes' | 'scan' | null

export interface WalkedNote {
  path: string
  kind: FileKind
  revision: string
  size: number
  lastModified: number
  text(): Promise<string>
  bytes(): Promise<ArrayBuffer>
}

export interface WalkResult {
  notes: WalkedNote[]
  skipped: SkipCounts
  stopped: WalkStop
  /** Entries listed, up to FOLDER_MAX_VISITED. */
  visited: number
  markers: RootMarkers
}

// ─── Names ──────────────────────────────────────────────────────────

export function isNoteName(name: string): boolean {
  const kind = fileKind(name)
  return kind === 'markdown' || kind === 'text'
}

/** The kind a file name says it is, or null for one that isn't indexed. */
export function fileKind(name: string): FileKind | null {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return null
  const ext = name.slice(dot + 1).toLowerCase()
  return Object.hasOwn(KIND_BY_EXTENSION, ext) ? KIND_BY_EXTENSION[ext] : null
}

export function isCodeName(name: string): boolean {
  const dot = name.lastIndexOf('.')
  return dot > 0 && CODE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase())
}

/**
 * A folder the walk never enters: always, or (for build-output names) inside a
 * project. `siblings`: the names beside it, for `Pods` and its Podfile.
 */
export function isSkippedDir(
  name: string,
  inProject: boolean,
  siblings: ReadonlySet<string>,
): boolean {
  if (ALWAYS_SKIP_DIRS.has(name)) return true
  if (!inProject || !PROJECT_SKIP_DIRS.has(name)) return false
  return name !== 'Pods' || siblings.has('Podfile')
}

/**
 * The lookup form of a path. macOS hands back decomposed (NFD) names and a
 * model echoes composed (NFC) text, so both sides compare composed; the
 * index keeps the original spelling for resolving the file.
 */
export function pathKey(path: string): string {
  return path.normalize('NFC')
}

/**
 * A name `folder__read` could not round-trip: a backslash or NUL (legal on
 * macOS and Linux), or a line break, since a path is one line of every tool's
 * output and one holding a break could forge an entry of its own.
 */
function unreadableName(name: string): boolean {
  return /[\\\0\n\r]/.test(name)
}

function isNotFound(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'NotFoundError'
}

// ─── .gitignore ─────────────────────────────────────────────────────

/** One `.gitignore`: its rules, and the folder (walk path) its patterns are relative to. */
interface IgnoreFile {
  base: string
  rules: Ignore
}

/**
 * Git's precedence: every `.gitignore` from the root down to the entry's own
 * folder is consulted, each against the path relative to where it lives, and
 * the deepest one with a verdict (a match, or a `!` re-include) wins. A folder
 * that is ignored is never entered, so nothing under it can be re-included,
 * which is git's rule too.
 */
export function isGitIgnored(
  files: readonly IgnoreFile[],
  path: string,
  isDirectory: boolean,
): boolean {
  let ignored = false
  for (const { base, rules } of files) {
    // Composed on both sides (the rules are, when read): macOS lists names
    // decomposed, and git (core.precomposeUnicode) matches them composed.
    const rel = pathKey(base === '' ? path : path.slice(base.length + 1))
    const verdict = rules.test(isDirectory ? `${rel}/` : rel)
    if (verdict.ignored) ignored = true
    else if (verdict.unignored) ignored = false
  }
  return ignored
}

// Loaded on the first `.gitignore` a walk meets, not imported at the top: the
// package runs code as it loads, so a static import would keep it in builds
// without connectors (the dev route reaches this module statically) after
// everything of ours around it was dropped. scripts/check-connectors-dce.mjs.
type Matcher = (options?: import('ignore').Options) => Ignore
let matcher: Promise<Matcher> | null = null
function loadMatcher(): Promise<Matcher> {
  matcher ??= import('ignore').then(
    (m) => m.default,
    (err: unknown) => {
      matcher = null
      throw err
    },
  )
  return matcher
}

async function readIgnoreFile(file: FolderFile, base: string): Promise<IgnoreFile | null> {
  // Outside the catch: a matcher that won't load (a stale tab after a deploy)
  // fails the walk, rather than building an index that ignores the rules.
  const ignore = await loadMatcher()
  let text: string
  try {
    const f = await file.getFile()
    // Not a real ignore file; better indexed with too much than walked on a guess.
    if (f.size > FOLDER_MAX_FILE_BYTES) return null
    text = await f.text()
  } catch (err) {
    if (isNotFound(err)) return null
    throw err
  }
  try {
    return { base, rules: ignore().add(text.normalize('NFC')) }
  } catch {
    // A pattern the matcher can't compile: same as having no file.
    return null
  }
}

// ─── Walk ───────────────────────────────────────────────────────────

interface Frame {
  dir: FolderDirectory
  prefix: string
  /** The `.gitignore` files that apply here, root first. */
  ignores: readonly IgnoreFile[]
  /** A project marker in this folder or an ancestor. */
  inProject: boolean
}

/** The walk's two bounds; tests lower them, everything else takes the defaults. */
export interface WalkLimits {
  maxNotes: number
  maxVisited: number
}

const DEFAULT_LIMITS: WalkLimits = { maxNotes: FOLDER_MAX_NOTES, maxVisited: FOLDER_MAX_VISITED }

export async function walkFolder(
  root: FolderDirectory,
  limits: WalkLimits = DEFAULT_LIMITS,
): Promise<WalkResult> {
  const notes: WalkedNote[] = []
  const skipped = emptySkipCounts()
  const seen = new Set<string>()
  const markers: RootMarkers = { obsidian: false, git: false, manifest: false }
  const stack: Frame[] = [{ dir: root, prefix: '', ignores: [], inProject: false }]
  let stopped: WalkStop = null
  let visited = 0
  walk: while (stack.length > 0) {
    const frame = stack.pop()!
    // Listed in full before any entry is judged: a folder's own `.gitignore`
    // and project markers apply to every entry beside them, whatever order
    // the browser lists them in.
    const listed: Array<[string, FolderDirectory | FolderFile]> = []
    for await (const pair of frame.dir.entries()) {
      if (++visited > limits.maxVisited) {
        // Nothing of a half-listed folder is kept: its `.gitignore` may be
        // among the entries not reached.
        visited = limits.maxVisited
        stopped = 'scan'
        break walk
      }
      listed.push(pair)
    }
    const names = new Set(listed.map(([name]) => name))
    const inProject = frame.inProject || isProjectFolder(names)
    if (frame.prefix === '') {
      markers.obsidian = listed.some(([n, e]) => n === '.obsidian' && e.kind === 'directory')
      markers.git = names.has('.git')
      markers.manifest = [...MANIFESTS].some((m) => names.has(m))
    }
    let ignores = frame.ignores
    const ignoreEntry = listed.find(([n, e]) => n === '.gitignore' && e.kind === 'file')
    if (ignoreEntry) {
      const file = await readIgnoreFile(ignoreEntry[1] as FolderFile, frame.prefix)
      if (file) ignores = [...ignores, file]
    }
    for (const [name, entry] of listed) {
      // Every dot-entry, not a list of known ones: vault config, trash, VCS,
      // env files and sync-client state all hide this way, and none of it is
      // a note.
      if (name.startsWith('.')) {
        skipped.hidden++
        continue
      }
      const path = frame.prefix === '' ? name : `${frame.prefix}/${name}`
      const isDirectory = entry.kind === 'directory'
      if (ignores.length > 0 && isGitIgnored(ignores, path, isDirectory)) {
        skipped.ignored++
        continue
      }
      if (isDirectory) {
        if (isSkippedDir(name, inProject, names)) {
          skipped.dependency++
          continue
        }
        if (unreadableName(name)) {
          skipped.name++
          continue
        }
        stack.push({ dir: entry, prefix: path, ignores, inProject })
        continue
      }
      if (isSecretFileName(name)) {
        skipped.secret++
        continue
      }
      // After every exclusion: a file left out on purpose is counted as that,
      // never as one that couldn't be read.
      if (unreadableName(name)) {
        skipped.name++
        continue
      }
      if (isCodeName(name)) {
        skipped.code++
        continue
      }
      const kind = fileKind(name)
      if (kind === null) {
        skipped.type++
        continue
      }
      if (notes.length >= limits.maxNotes) {
        stopped = 'notes'
        break walk
      }
      if (seen.has(pathKey(path))) {
        skipped.name++
        continue
      }
      let file: Awaited<ReturnType<FolderFile['getFile']>>
      try {
        file = await entry.getFile()
      } catch (err) {
        if (isNotFound(err)) {
          skipped.gone++
          continue
        }
        throw err
      }
      if (file.size > maxFileBytes(kind)) {
        skipped.size++
        continue
      }
      seen.add(pathKey(path))
      notes.push({
        path,
        kind,
        revision: revisionOf(file.size, file.lastModified),
        size: file.size,
        lastModified: file.lastModified,
        text: () => file.text(),
        bytes: () => file.arrayBuffer(),
      })
    }
  }
  notes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { notes, skipped, stopped, visited, markers }
}
