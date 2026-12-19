import 'fake-indexeddb/auto'
import { base64 } from '@scure/base'
import { afterEach, describe, expect, it } from 'vitest'

import { createAgeCodec } from '../persistence/age-codec.ts'
import { deriveAgeIdentityFromRootKey } from '../auth/age-identity.ts'
import type { EncryptionCodec } from '../persistence/codec.ts'
import { CHUNKER_VERSION, type Chunk } from './chunk.ts'
import {
  contentKeyFor,
  dropSearchIndexCodec,
  installSearchIndexCodec,
  loadPersistedIndex,
  persistIndex,
} from './index-store.ts'

const params = { chunkTokens: 750, overlapTokens: 100, charsPerToken: 4 }
const dtype = 'q8'

let credSeq = 0
function freshCredentialId(): string {
  credSeq += 1
  return `cred-${credSeq}`
}

function rootKey(fill: number): Uint8Array {
  return new Uint8Array(32).fill(fill)
}

async function codecFor(seed: number): Promise<EncryptionCodec> {
  const identity = deriveAgeIdentityFromRootKey(rootKey(seed), 'dek.search_index')
  return createAgeCodec(identity)
}

function makeEntry(n: number, dim = 4): { chunks: Chunk[]; chunkVecs: Float32Array[] } {
  const chunks: Chunk[] = Array.from({ length: n }, (_, i) => ({
    chunkIndex: i,
    title: `heading ${i}`,
    text: `chunk number ${i} body text`,
    charCount: 26,
    estTokens: 7,
  }))
  const chunkVecs = Array.from({ length: n }, (_, i) =>
    Float32Array.from({ length: dim }, (_, j) => i * dim + j + 0.25),
  )
  return { chunks, chunkVecs }
}

afterEach(() => {
  dropSearchIndexCodec()
})

describe('contentKeyFor', () => {
  it('is deterministic and independent of docId (only text + params + dtype)', () => {
    const a = contentKeyFor('hello world', params, dtype)
    const b = contentKeyFor('hello world', params, dtype)
    expect(a).toBe(b)
  })

  it('changes when text changes', () => {
    expect(contentKeyFor('hello world', params, dtype)).not.toBe(
      contentKeyFor('hello earth', params, dtype),
    )
  })

  it('changes when chunk params change', () => {
    expect(contentKeyFor('hello world', params, dtype)).not.toBe(
      contentKeyFor('hello world', { ...params, chunkTokens: 500 }, dtype),
    )
  })

  it('changes when the embedding dtype changes (no precision mixing)', () => {
    expect(contentKeyFor('hello world', params, 'q8')).not.toBe(
      contentKeyFor('hello world', params, 'fp32'),
    )
  })

  it('carries the chunker version, so old chunk boundaries miss and rebuild', () => {
    expect(contentKeyFor('hello world', params, dtype)).toContain(`:c${CHUNKER_VERSION}:`)
  })

  it('appends the dtype as the final key segment', () => {
    expect(contentKeyFor('hello world', params, 'fp32').endsWith(':fp32')).toBe(true)
  })
})

describe('persist + load round-trip', () => {
  it('round-trips chunks and bit-exact float vectors', async () => {
    const cid = freshCredentialId()
    installSearchIndexCodec(await codecFor(1), cid)
    const text = 'the quick brown fox'
    const entry = makeEntry(3)

    await persistIndex(text, params, entry, dtype)
    const loaded = await loadPersistedIndex(text, params, dtype)

    expect(loaded).not.toBeNull()
    expect(loaded!.chunks).toEqual(entry.chunks)
    expect(loaded!.chunkVecs.length).toBe(entry.chunkVecs.length)
    loaded!.chunkVecs.forEach((vec, i) => {
      expect(Array.from(vec)).toEqual(Array.from(entry.chunkVecs[i]))
    })
  })

  it('returns null for an unknown document (L2 miss)', async () => {
    installSearchIndexCodec(await codecFor(1), freshCredentialId())
    expect(await loadPersistedIndex('never persisted', params, dtype)).toBeNull()
  })

  it('is keyed by content, so a fresh docId still hits (cross-conversation)', async () => {
    const cid = freshCredentialId()
    installSearchIndexCodec(await codecFor(1), cid)
    const text = 'shared document body'
    // persistIndex/loadPersistedIndex take no docId — the key is content-only,
    // which is the whole point: a re-upload under a new UUID still resolves.
    await persistIndex(text, params, makeEntry(2), dtype)
    expect(await loadPersistedIndex(text, params, dtype)).not.toBeNull()
  })

  it('misses across dtypes — a q8-built entry is not read by an fp32 query', async () => {
    const cid = freshCredentialId()
    installSearchIndexCodec(await codecFor(1), cid)
    const text = 'precision-sensitive document body'
    // Persist under q8 (the current production dtype)...
    await persistIndex(text, params, makeEntry(3), 'q8')
    // ...a WebGPU session embedding the query as fp32 must NOT reuse those
    // vectors (mixed-precision read). Different dtype → cache miss → rebuild.
    expect(await loadPersistedIndex(text, params, 'fp32')).toBeNull()
    // The same dtype still hits — round-trip is not regressed by the keying.
    expect(await loadPersistedIndex(text, params, 'q8')).not.toBeNull()
  })
})

describe('graceful degradation (skip-on-fail)', () => {
  it('load returns null when no codec is installed', async () => {
    dropSearchIndexCodec()
    expect(await loadPersistedIndex('anything', params, dtype)).toBeNull()
  })

  it('persist is a silent no-op when no codec is installed', async () => {
    dropSearchIndexCodec()
    await expect(persistIndex('anything', params, makeEntry(1), dtype)).resolves.toBeUndefined()
  })

  it('persist is a no-op when chunkVecs is null', async () => {
    installSearchIndexCodec(await codecFor(1), freshCredentialId())
    const text = 'no vectors here'
    await persistIndex(text, params, { chunks: makeEntry(2).chunks, chunkVecs: null }, dtype)
    expect(await loadPersistedIndex(text, params, dtype)).toBeNull()
  })
})

describe('profile / codec isolation', () => {
  it('a record sealed under one DEK does not decrypt under a sibling DEK', async () => {
    const cid = freshCredentialId()
    const text = 'profile A private document'
    // Seal under DEK A...
    installSearchIndexCodec(await codecFor(1), cid)
    await persistIndex(text, params, makeEntry(2), dtype)
    // ...then install a different DEK against the SAME store: decrypt fails,
    // so the read degrades to a miss rather than leaking or throwing.
    installSearchIndexCodec(await codecFor(2), cid)
    expect(await loadPersistedIndex(text, params, dtype)).toBeNull()
  })
})

// The at-rest bytes migration tolerates this site for COST, not
// correctness: `loadPersistedIndex` returns null on failure and the caller
// re-embeds every chunk of every attached document on the device's own CPU.
describe('legacy string-shaped ciphertext', () => {
  function rewriteAsLegacyString(cid: string, contentKey: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(`hayai-rag-${cid}`, 1)
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const tx = db.transaction('index', 'readwrite')
        const store = tx.objectStore('index')
        const get = store.get(contentKey)
        get.onsuccess = () => {
          // The write flip: what a fresh save stores is the ciphertext itself.
          // Without these assertions the helper can be neutered to put the
          // bytes back unchanged and the whole legacy-shape suite stays green.
          expect(ArrayBuffer.isView(get.result)).toBe(true)
          const text = base64.encode(get.result as Uint8Array)
          expect(typeof text).toBe('string')
          store.put(text, contentKey)
        }
        tx.oncomplete = () => {
          db.close()
          resolve()
        }
        tx.onerror = () => reject(tx.error)
      }
    })
  }

  it('hydrates a string-shaped persisted index rather than re-embedding', async () => {
    const cid = freshCredentialId()
    const text = 'a document worth indexing exactly once'
    installSearchIndexCodec(await codecFor(3), cid)
    const entry = makeEntry(3)
    await persistIndex(text, params, entry, dtype)
    await rewriteAsLegacyString(cid, contentKeyFor(text, params, dtype))

    const loaded = await loadPersistedIndex(text, params, dtype)
    expect(loaded).not.toBeNull()
    expect(loaded!.chunks.map((c) => c.text)).toEqual(entry.chunks.map((c) => c.text))
    expect(Array.from(loaded!.chunkVecs[1])).toEqual(Array.from(entry.chunkVecs[1]))
  })
})
