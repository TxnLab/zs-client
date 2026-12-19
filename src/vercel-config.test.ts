import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

interface HeaderEntry {
  source: string
  has?: unknown
  missing?: unknown
  headers: Array<{ key: string; value: string }>
}

const config = JSON.parse(readFileSync(resolve(__dirname, '../vercel.json'), 'utf8')) as {
  headers?: Array<HeaderEntry>
}

describe('vercel.json', () => {
  // Nothing the app serves belongs in a search index; marketing owns every
  // indexable page. Path-keyed headers here reach zerosignal.ai through the
  // marketing proxy, so the rule must stay unconditional on every path.
  // Exactly one entry: a later matching entry setting the same key wins on
  // Vercel, so a second one could quietly undo the noindex on some paths.
  it('sets X-Robots-Tag: noindex on every path, unconditionally', () => {
    const entries = (config.headers ?? []).filter((h) =>
      h.headers.some((kv) => kv.key.toLowerCase() === 'x-robots-tag'),
    )
    expect(entries).toHaveLength(1)
    const [entry] = entries
    expect(entry.source).toBe('/(.*)')
    expect(entry.has).toBeUndefined()
    expect(entry.missing).toBeUndefined()
    expect(entry.headers).toContainEqual({ key: 'X-Robots-Tag', value: 'noindex' })
  })
})
