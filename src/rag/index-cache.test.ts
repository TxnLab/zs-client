import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'

import { createAgeCodec } from '../persistence/age-codec.ts'
import { deriveAgeIdentityFromRootKey } from '../auth/age-identity.ts'
import type { Chunk } from './chunk.ts'
import { __clearIndexCache, hydrateIndex } from './index-cache.ts'
import { dropSearchIndexCodec, installSearchIndexCodec, persistIndex } from './index-store.ts'

const params = { chunkTokens: 40, overlapTokens: 0, charsPerToken: 1 }
const TEXT = ['Dracula lived here.', 'Harker travelled far.'].join('\n\n')
const dtype = 'q8'

let credSeq = 0
async function installCodec(): Promise<string> {
  credSeq += 1
  const cid = `idx-cache-${credSeq}`
  const identity = deriveAgeIdentityFromRootKey(new Uint8Array(32).fill(7), 'dek.search_index')
  installSearchIndexCodec(await createAgeCodec(identity), cid)
  return cid
}

function persistedEntry(n: number, dim = 4) {
  const chunks: Chunk[] = Array.from({ length: n }, (_, i) => ({
    chunkIndex: i,
    title: `h${i}`,
    text: `persisted chunk ${i}`,
    charCount: 18,
    estTokens: 5,
  }))
  const chunkVecs = Array.from({ length: n }, (_, i) =>
    Float32Array.from({ length: dim }, (_, j) => i + j / 10),
  )
  return { chunks, chunkVecs }
}

afterEach(() => {
  dropSearchIndexCodec()
  __clearIndexCache()
})

describe('hydrateIndex', () => {
  it('builds fresh on a full miss (no codec): chunks + bm25, vectors unset', async () => {
    dropSearchIndexCodec()
    const entry = await hydrateIndex('doc-1', TEXT, params)
    expect(entry.chunks.length).toBeGreaterThan(0)
    expect(entry.bm25).toBeDefined()
    expect(entry.chunkVecs).toBeNull()
  })

  it('returns the same L1 object on repeat lookups (within-conversation hit)', async () => {
    dropSearchIndexCodec()
    const first = await hydrateIndex('doc-1', TEXT, params)
    const second = await hydrateIndex('doc-1', TEXT, params)
    expect(second).toBe(first)
  })

  it('hydrates from L2 under a FRESH docId and rebuilds BM25 (cross-conversation)', async () => {
    await installCodec()
    const persisted = persistedEntry(3)
    await persistIndex(TEXT, params, persisted, dtype)
    __clearIndexCache() // simulate a new conversation / fresh session L1

    // A different docId (the per-upload UUID changes) must still hit L2.
    const entry = await hydrateIndex('a-brand-new-uuid', TEXT, params, dtype)
    expect(entry.chunkVecs).not.toBeNull()
    expect(entry.chunkVecs!.length).toBe(persisted.chunks.length)
    expect(entry.chunks).toEqual(persisted.chunks)
    // BM25 is rebuilt from the persisted chunks (not serialised).
    expect(entry.bm25).toBeDefined()
  })

  it('rebuilds (does not hydrate) when the session dtype differs from the persisted one', async () => {
    await installCodec()
    await persistIndex(TEXT, params, persistedEntry(3), 'q8')
    __clearIndexCache()

    // A session whose embed resolves to fp32 must not reuse the q8 vectors —
    // it falls through to a fresh build with vectors unset (no precision mix).
    const entry = await hydrateIndex('uuid-fp32', TEXT, params, 'fp32')
    expect(entry.chunkVecs).toBeNull()
    expect(entry.chunks.length).toBeGreaterThan(0)
    expect(entry.bm25).toBeDefined()
  })

  it('caches the L2-hydrated entry into L1 for the next lookup', async () => {
    await installCodec()
    await persistIndex(TEXT, params, persistedEntry(2), dtype)
    __clearIndexCache()

    const hydrated = await hydrateIndex('uuid-x', TEXT, params, dtype)
    const again = await hydrateIndex('uuid-x', TEXT, params, dtype)
    expect(again).toBe(hydrated)
  })
})
