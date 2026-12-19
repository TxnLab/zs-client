// Per-profile local-folder state: `zs-folder-index-<credentialId>`.
//
// A standalone database like its siblings (`zs-connectors-<cred>`,
// `zs-mirror-<cred>`), deleted by exact name on disconnect and when an account
// move discards the source profile (connectors/wipe.ts). Its prefix is not an
// extension of `zs-connectors-` on purpose, so nothing scanning for that one can
// mistake `folder-<cred>` for a credential id.
//
// Five records:
// - `folder`: the picked FileSystemDirectoryHandle. Plaintext, because a handle
//   is a structured-clone object with no serialized form to seal, as with the
//   folder mirror's handle (persistence/mirror/bookkeeping.ts). Its only
//   readable identity is the folder's leaf name.
// - `index`: every indexed note's chunks, sealed under `dek.connectors`. This
//   is an encrypted copy of every note the walk kept, with secrets redacted
//   (secrets.ts); note text exists at rest only here and in the user's own
//   folder.
// - `stats`: counts and timings, sealed separately so the dev card can show
//   them without opening the index.
// - `rev`: a random nonce rewritten with every index, so a tab can tell
//   whether the index it has loaded is still the stored one without opening
//   it. It says nothing about the notes.
// - `gen`: a random nonce rewritten with every pick. An index or stats write
//   commits only if `gen` is still the one it was built for, checked inside
//   the write's own transaction: a walk that finishes after another tab
//   re-picked or disconnected (or an account move deleted the database) must
//   not put the old folder's notes back.

import type { ConnectorsKey } from '../codec-store.ts'
import type { FolderProfile } from './profile.ts'
import type { FileKind, SkipCounts, WalkStop } from './walk.ts'

const DB_NAME_PREFIX = 'zs-folder-index'
const DB_VERSION = 1
const STORE = 'meta'
const FOLDER = 'folder'
const INDEX = 'index'
const STATS = 'stats'
const REV = 'rev'
const GEN = 'gen'

export function folderDbName(credentialId: string): string {
  return `${DB_NAME_PREFIX}-${credentialId}`
}

// Bound as AAD, so the index can't be opened as a connection record (or the
// document-support index, which lives under another key and AAD), nor
// swapped with the stats record.
export const FOLDER_INDEX_AAD = 'connectors:folder-index:v1'
export const FOLDER_STATS_AAD = 'connectors:folder-stats:v1'

const encoder = new TextEncoder()

export interface FolderStats {
  /** Indexed files of every kind (the name is phase 1's). */
  notes: number
  /** Indexed files by kind; absent in stats saved before documents were indexed. */
  byKind?: Record<FileKind, number>
  chunks: number
  /** Plaintext bytes of the indexed notes. */
  noteBytes: number
  /** The sealed index as stored: the at-rest footprint. */
  indexBytes: number
  lastIndexedAt: number
  mode: 'full' | 'incremental'
  /** The walk stopped early: at the note cap, or at the visited budget. */
  stopped: WalkStop
  /** Entries the walk listed. */
  visited: number
  skipped: SkipCounts
  /** Secrets redacted from the indexed notes. */
  redacted: number
  profile: FolderProfile
  ms: { walk: number; read: number; chunk: number; bm25: number; seal: number; total: number }
}

function openDb(credentialId: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(folderDbName(credentialId), DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

// `fn` queues its requests and returns how to read the result once the
// transaction has committed, so several requests share one transaction.
async function withStore<T>(
  credentialId: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => () => T,
): Promise<T> {
  const db = await openDb(credentialId)
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode)
      const result = fn(tx.objectStore(STORE))
      tx.oncomplete = () => resolve(result())
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

const done = () => undefined

/** Store a newly picked folder, dropping the last one's index. Returns its generation. */
export async function saveFolder(
  credentialId: string,
  handle: FileSystemDirectoryHandle,
): Promise<string> {
  const gen = crypto.randomUUID()
  await withStore(credentialId, 'readwrite', (s) => {
    s.put({ handle }, FOLDER)
    s.put(gen, GEN)
    s.delete(INDEX)
    s.delete(STATS)
    s.delete(REV)
    return done
  })
  return gen
}

export interface StoredFolder {
  handle: FileSystemDirectoryHandle
  gen: string | null
}

export async function loadFolder(credentialId: string): Promise<StoredFolder | null> {
  const { row, gen } = await withStore(credentialId, 'readonly', (s) => {
    const a = s.get(FOLDER)
    const b = s.get(GEN)
    return () => ({
      row: a.result as { handle?: FileSystemDirectoryHandle } | undefined,
      gen: b.result as string | undefined,
    })
  })
  return row?.handle ? { handle: row.handle, gen: gen ?? null } : null
}

export async function hasFolder(credentialId: string): Promise<boolean> {
  const n = await withStore(credentialId, 'readonly', (s) => {
    const r = s.count(FOLDER)
    return () => r.result
  })
  return n > 0
}

async function databaseExists(name: string): Promise<boolean> {
  // Absent in older engines: then assume it exists, and the gen check below
  // still refuses the write (leaving at most an empty database).
  if (typeof indexedDB.databases !== 'function') return true
  return (await indexedDB.databases()).some((d) => d.name === name)
}

/**
 * Put `records` only if the stored folder generation is still `gen`. False,
 * with nothing written, when the folder was re-picked or disconnected since;
 * a deleted database is not recreated.
 */
async function putForFolder(
  credentialId: string,
  gen: string,
  records: ReadonlyArray<[string, unknown]>,
): Promise<boolean> {
  if (!(await databaseExists(folderDbName(credentialId)))) return false
  const db = await openDb(credentialId)
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite')
      const store = tx.objectStore(STORE)
      let refused = false
      const current = store.get(GEN)
      current.onsuccess = () => {
        if (current.result !== gen) {
          refused = true
          tx.abort()
          return
        }
        for (const [k, v] of records) store.put(v, k)
      }
      tx.oncomplete = () => resolve(true)
      tx.onabort = () => (refused ? resolve(false) : reject(tx.error))
    })
  } finally {
    db.close()
  }
}

/**
 * Seal and store the index built for folder generation `gen`. Its sealed
 * size and new revision, or null when the folder changed underneath it.
 */
export async function saveFolderIndex(
  key: ConnectorsKey,
  json: string,
  gen: string,
): Promise<{ bytes: number; rev: string } | null> {
  const sealed = await key.codec.encrypt(json, encoder.encode(FOLDER_INDEX_AAD))
  const rev = crypto.randomUUID()
  const ok = await putForFolder(key.credentialId, gen, [
    [INDEX, sealed],
    [REV, rev],
  ])
  return ok ? { bytes: sealed.byteLength, rev } : null
}

export async function saveFolderStats(
  key: ConnectorsKey,
  stats: FolderStats,
  gen: string,
): Promise<boolean> {
  const sealed = await key.codec.encrypt(JSON.stringify(stats), encoder.encode(FOLDER_STATS_AAD))
  return putForFolder(key.credentialId, gen, [[STATS, sealed]])
}

/** The opened index JSON and its revision, or null when absent or it doesn't authenticate. */
export async function loadFolderIndex(
  key: ConnectorsKey,
): Promise<{ json: string; rev: string | null } | null> {
  const { sealed, rev } = await withStore(key.credentialId, 'readonly', (s) => {
    const a = s.get(INDEX)
    const b = s.get(REV)
    return () => ({
      sealed: a.result as Uint8Array | undefined,
      rev: b.result as string | undefined,
    })
  })
  if (!sealed) return null
  try {
    const json = await key.codec.decrypt(sealed, encoder.encode(FOLDER_INDEX_AAD))
    return { json, rev: rev ?? null }
  } catch {
    return null
  }
}

export async function loadFolderRev(credentialId: string): Promise<string | null> {
  const rev = await withStore(credentialId, 'readonly', (s) => {
    const r = s.get(REV)
    return () => r.result as string | undefined
  })
  return rev ?? null
}

export async function loadFolderStats(key: ConnectorsKey): Promise<FolderStats | null> {
  const sealed = await withStore(key.credentialId, 'readonly', (s) => {
    const r = s.get(STATS)
    return () => r.result as Uint8Array | undefined
  })
  if (!sealed) return null
  try {
    return JSON.parse(await key.codec.decrypt(sealed, encoder.encode(FOLDER_STATS_AAD)))
  } catch {
    return null
  }
}

export function deleteFolderDb(credentialId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(folderDbName(credentialId))
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
    // Another tab holding it open delays deletion until it closes; the
    // request still completes then, so don't wait on it here.
    req.onblocked = () => resolve()
  })
}
