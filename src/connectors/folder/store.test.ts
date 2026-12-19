import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../../auth/age-identity.ts'
import { createAgeCodec } from '../../persistence/age-codec.ts'
import { DEFAULT_CHUNK_PARAMS } from '../../rag/config.ts'
import { contentKeyFor } from '../../rag/index-store.ts'
import type { ConnectorsKey } from '../codec-store.ts'
import { createFakeFs } from '../../persistence/mirror/test-helpers.ts'
import { connectorDbNames } from '../wipe.ts'
import { buildIndex } from './folder-index.ts'
import {
  deleteFolderDb,
  hasFolder,
  loadFolder,
  loadFolderIndex,
  loadFolderRev,
  loadFolderStats,
  FOLDER_INDEX_AAD,
  folderDbName,
  saveFolder,
  saveFolderIndex,
  saveFolderStats,
  type FolderStats,
} from './store.ts'
import { emptySkipCounts, type FolderDirectory } from './walk.ts'

let seq = 0
async function keyFor(seed = 1): Promise<ConnectorsKey> {
  seq += 1
  const identity = deriveAgeIdentityFromRootKey(new Uint8Array(32).fill(seed), 'dek.connectors')
  return { codec: await createAgeCodec(identity), credentialId: `cred-${seq}` }
}

const INDEX_JSON = JSON.stringify({ v: 1, notes: [{ path: 'Secret plans.md', chunks: [] }] })

const STATS: FolderStats = {
  notes: 1,
  chunks: 2,
  noteBytes: 30,
  indexBytes: 400,
  lastIndexedAt: 1,
  mode: 'full',
  stopped: null,
  visited: 3,
  skipped: emptySkipCounts(),
  redacted: 0,
  profile: 'vault',
  ms: { walk: 1, read: 1, chunk: 1, bm25: 1, seal: 1, total: 5 },
}

const HANDLE = { kind: 'directory', name: 'Vault' } as unknown as FileSystemDirectoryHandle

/** A profile with a picked folder: its key and the pick's generation. */
async function picked(seed = 1): Promise<{ key: ConnectorsKey; gen: string }> {
  const key = await keyFor(seed)
  return { key, gen: await saveFolder(key.credentialId, HANDLE) }
}

/** Raw access to one record, bypassing the store's own seal. */
function raw(credentialId: string, key: string, value?: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(folderDbName(credentialId), 1)
    open.onupgradeneeded = () => open.result.createObjectStore('meta')
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('meta', value === undefined ? 'readonly' : 'readwrite')
      const store = tx.objectStore('meta')
      const req = value === undefined ? store.get(key) : store.put(value, key)
      tx.oncomplete = () => {
        db.close()
        resolve(req.result)
      }
      tx.onerror = () => reject(tx.error)
    }
  })
}

describe('sealed notes index', () => {
  it('round-trips, and nothing of the notes is readable at rest', async () => {
    const { key, gen } = await picked()
    const { bytes, rev } = (await saveFolderIndex(key, INDEX_JSON, gen))!
    const sealed = (await raw(key.credentialId, 'index')) as Uint8Array
    expect(sealed.byteLength).toBe(bytes)
    expect(new TextDecoder('utf-8', { fatal: false }).decode(sealed)).not.toContain('Secret plans')
    expect(await loadFolderIndex(key)).toEqual({ json: INDEX_JSON, rev })
    expect(await loadFolderRev(key.credentialId)).toBe(rev)
  })

  it('gets a fresh revision on every save', async () => {
    const { key, gen } = await picked()
    const a = await saveFolderIndex(key, INDEX_JSON, gen)
    const b = await saveFolderIndex(key, INDEX_JSON, gen)
    expect(a!.rev).not.toBe(b!.rev)
  })

  it('will not open under another profile key', async () => {
    const { key, gen } = await picked(1)
    await saveFolderIndex(key, INDEX_JSON, gen)
    const other = { ...(await keyFor(2)), credentialId: key.credentialId }
    expect(await loadFolderIndex(other)).toBeNull()
  })

  it('is isolated by AAD from the document-support index, in both directions', async () => {
    const { key, gen } = await picked()
    const docAad = new TextEncoder().encode(
      contentKeyFor('some document', DEFAULT_CHUNK_PARAMS, 'q8'),
    )

    // A document-support record, sealed as index-store.ts seals it, planted in
    // the notes slot: same codec, different AAD, so it must not open.
    await raw(key.credentialId, 'index', await key.codec.encrypt(INDEX_JSON, docAad))
    expect(await loadFolderIndex(key)).toBeNull()

    // And the notes index cannot be opened as a document-support record.
    await saveFolderIndex(key, INDEX_JSON, gen)
    const sealed = (await raw(key.credentialId, 'index')) as Uint8Array
    await expect(key.codec.decrypt(sealed, docAad)).rejects.toThrow()
    await expect(
      key.codec.decrypt(sealed, new TextEncoder().encode(FOLDER_INDEX_AAD)),
    ).resolves.toBe(INDEX_JSON)
  })

  it('keeps the stats and the index in separate AAD slots', async () => {
    const { key, gen } = await picked()
    await saveFolderStats(key, STATS, gen)
    expect(await loadFolderStats(key)).toEqual(STATS)
    // The stats blob swapped into the index slot doesn't open as an index.
    await raw(key.credentialId, 'index', await raw(key.credentialId, 'stats'))
    expect(await loadFolderIndex(key)).toBeNull()
  })
})

describe('folder record and deletion', () => {
  it('stores the handle, drops the old index on a new pick, and deletes by exact name', async () => {
    const { key, gen } = await picked()
    await saveFolderIndex(key, INDEX_JSON, gen)
    await saveFolderStats(key, STATS, gen)
    const again = await saveFolder(key.credentialId, HANDLE)
    expect(again).not.toBe(gen)
    expect(await hasFolder(key.credentialId)).toBe(true)
    expect(await loadFolder(key.credentialId)).toEqual({
      handle: expect.objectContaining({ name: 'Vault' }),
      gen: again,
    })
    expect(await loadFolderIndex(key)).toBeNull()
    expect(await loadFolderStats(key)).toBeNull()
    expect(await loadFolderRev(key.credentialId)).toBeNull()

    await deleteFolderDb(key.credentialId)
    expect(await hasFolder(key.credentialId)).toBe(false)
  })

  // A walk that finishes after another tab re-picked must not write the old
  // folder's notes under the new pick.
  it('refuses an index or stats write for a folder that was re-picked since', async () => {
    const { key, gen } = await picked()
    await saveFolder(key.credentialId, HANDLE)
    expect(await saveFolderIndex(key, INDEX_JSON, gen)).toBeNull()
    expect(await saveFolderStats(key, STATS, gen)).toBe(false)
    expect(await raw(key.credentialId, 'index')).toBeUndefined()
    expect(await raw(key.credentialId, 'stats')).toBeUndefined()
  })

  // …nor bring a disconnected (or account-moved) profile's database back.
  it('refuses a write after the database was deleted, without recreating it', async () => {
    const { key, gen } = await picked()
    await deleteFolderDb(key.credentialId)
    expect(await saveFolderIndex(key, INDEX_JSON, gen)).toBeNull()
    const names = (await indexedDB.databases()).map((d) => d.name)
    expect(names).not.toContain(folderDbName(key.credentialId))
  })

  it('names the database so no zs-connectors- prefix scan can match it', () => {
    expect(folderDbName('abc')).toBe('zs-folder-index-abc')
    expect(folderDbName('abc').startsWith('zs-connectors-')).toBe(false)
    expect(connectorDbNames('abc')).toEqual(['zs-connectors-abc', 'zs-folder-index-abc'])
  })
})

// The index is an encrypted copy of the notes; a key pasted into one must not
// be in it, sealed or opened.
describe('secrets in the sealed index', () => {
  const AWS = 'AKIA' + 'IOSFODNN7EXAMPLE'
  const PEM_BODY = 'MIIEpAIBAAKCAQEA1c7+9z5Pad7OejecsQ0bu3aumJSODRqwTzgmr2oWyTqgWQ8y'

  it('holds the redaction marker, never the raw secret', async () => {
    const fs = createFakeFs('Vault')
    fs.write(
      'Servers.md',
      `# Servers\nprod key id ${AWS}\n-----BEGIN PRIVATE KEY-----\n${PEM_BODY}\n` +
        '-----END PRIVATE KEY-----\nrotate quarterly',
    )
    const { data, report } = await buildIndex(fs.root as unknown as FolderDirectory, null)
    expect(report.redacted).toBe(2)
    const json = JSON.stringify(data)
    expect(json).not.toContain(AWS)
    expect(json).not.toContain(PEM_BODY)
    expect(json).toContain('[redacted secret]')
    expect(json).toContain('rotate quarterly')

    const { key, gen } = await picked()
    await saveFolderIndex(key, json, gen)
    const sealed = (await raw(key.credentialId, 'index')) as Uint8Array
    const asText = new TextDecoder('latin1').decode(sealed)
    expect(asText).not.toContain(AWS)
    const opened = await loadFolderIndex(key)
    expect(opened?.json).not.toContain(AWS)
    expect(opened?.json).not.toContain(PEM_BODY)
    expect(opened?.json).toContain('[redacted secret]')
  })
})
