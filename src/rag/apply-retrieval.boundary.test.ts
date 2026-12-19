// The determinism boundary: a rebuilt turn only matches its original selection
// while the chunker and the embedding precision are unchanged. Past that
// boundary the rebuild may select differently, but it must still produce a
// valid, labelled block — and never rank one precision's chunk vectors against
// another's query.
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { DocumentItem, SliceMessageForWire } from '../state/conversation/response-item'

// A getter, so a test can move CHUNKER_VERSION the way a release would.
const chunker = vi.hoisted(() => ({ version: 2 }))
vi.mock('./chunk.ts', async (importOriginal) => {
  const mod = await importOriginal<typeof import('./chunk.ts')>()
  return {
    ...mod,
    get CHUNKER_VERSION() {
      return chunker.version
    },
  }
})

const { applyDocumentRetrieval, EXCERPT_NOTE } = await import('./apply-retrieval')
const { __clearIndexCache } = await import('./index-cache')
const { __clearQueryVecCache } = await import('./retrieve')

function bigDoc(): string {
  const paras = Array.from(
    { length: 600 },
    (_, i) => `Paragraph number ${i} discusses assorted topic ${i} with filler words.`,
  )
  paras.splice(300, 0, 'The secret password is opensesame in this clause.')
  return paras.join('\n\n')
}

const doc: DocumentItem = {
  type: 'document',
  id: 'big',
  name: 'big.txt',
  mime: 'text/plain',
  text: bigDoc(),
  bytes: 0,
}
const messages: SliceMessageForWire[] = [
  {
    role: 'user',
    items: [{ type: 'text', id: 't1', text: 'secret password', annotations: [] }, doc],
  },
  { role: 'assistant', items: [{ type: 'text', id: 'a1', text: 'opensesame', annotations: [] }] },
  { role: 'user', items: [{ type: 'text', id: 't2', text: 'are you sure?', annotations: [] }] },
]

/** Embeds with vectors whose DIMENSION encodes the current dtype, and records
 *  every call as [dtype, texts]. A q8 vector ranked against an fp32 one would
 *  be a mixed-precision read; the call log shows whether that could happen. */
function precisionEmbedder() {
  const state = { dtype: 'q8' }
  const calls: { dtype: string; texts: string[] }[] = []
  const embed = async (texts: string[]) => {
    calls.push({ dtype: state.dtype, texts })
    const dim = state.dtype === 'q8' ? 4 : 8
    return texts.map((t) => {
      const v = new Float32Array(dim)
      v[t.length % dim] = 1
      return v
    })
  }
  return { state, calls, embed, embedDtype: async () => state.dtype }
}

function blocks(result: { messages: SliceMessageForWire[] }): DocumentItem[] {
  return result.messages
    .flatMap((m) => m.items)
    .filter((it): it is DocumentItem => it.type === 'document' && it.id.endsWith('#excerpts'))
}

beforeEach(() => {
  chunker.version = 2
  __clearIndexCache()
  __clearQueryVecCache()
})

describe('applyDocumentRetrieval — determinism boundary', () => {
  it('re-embeds chunks and queries after a dtype change instead of mixing precisions', async () => {
    const e = precisionEmbedder()
    await applyDocumentRetrieval(messages, e)
    e.state.dtype = 'fp32'
    const before = e.calls.length
    const result = await applyDocumentRetrieval(messages, e)
    const after = e.calls.slice(before)
    // Every vector the fp32 request ranked with was produced at fp32: the
    // chunk vectors and both turns' queries were embedded again.
    expect(after.every((c) => c.dtype === 'fp32')).toBe(true)
    expect(after.some((c) => c.texts.length > 1)).toBe(true)
    expect(after.filter((c) => c.texts.length === 1)).toHaveLength(2)
    // Still a valid, labelled block on both carried turns.
    for (const b of blocks(result)) {
      expect(b.view).toBe('excerpts')
      expect(b.text.startsWith(EXCERPT_NOTE)).toBe(true)
    }
    expect(result.docs[0].usedEmbeddings).toBe(true)
  })

  it('rebuilds a valid, labelled block after a CHUNKER_VERSION change', async () => {
    const e = precisionEmbedder()
    await applyDocumentRetrieval(messages, e)
    chunker.version = 3
    const before = e.calls.length
    const result = await applyDocumentRetrieval(messages, e)
    // The old version's cached index and query vectors are misses.
    const after = e.calls.slice(before)
    expect(after.some((c) => c.texts.length > 1)).toBe(true)
    expect(after.filter((c) => c.texts.length === 1)).toHaveLength(2)
    expect(blocks(result)).toHaveLength(2)
    for (const b of blocks(result)) {
      expect(b.view).toBe('excerpts')
      expect(b.text.startsWith(EXCERPT_NOTE)).toBe(true)
    }
  })
})
