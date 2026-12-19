import { describe, expect, it } from 'vitest'
import { groupModelsByFamily, type UniqueModelRow } from './catalog.ts'
import type { ModelCoordinates } from '../stream/operator-details.ts'

// Minimal row: groupModelsByFamily reads only modelId + defaultModelInfo.
function row(modelId: string, coords?: ModelCoordinates): UniqueModelRow {
  const defaultModelInfo = coords
    ? { inputModalities: [], outputModalities: [], coordinates: coords }
    : null
  return { modelId, defaultModelInfo } as unknown as UniqueModelRow
}

describe('groupModelsByFamily', () => {
  it('clusters base + finetunes + cross-org siblings without merging rows', () => {
    const rows = [
      row('google/gemma-4-26b-a4b'),
      row('Qwen/Qwen2.5-7B'),
      row('belt/gemma-4-26b-a4b-uncensored'),
      row('Qwen/Qwen2.5-7B-Instruct'),
    ]
    const fams = groupModelsByFamily(rows)
    const byKey = new Map(fams.map((f) => [f.key, f]))

    // gemma family: google base + belt uncensored (different orgs) — one family,
    // two distinct rows (NOT merged).
    const gemma = byKey.get('gemma-4-26b')
    expect(gemma).toBeDefined()
    expect(gemma!.rows.map((r) => r.modelId)).toEqual([
      'google/gemma-4-26b-a4b',
      'belt/gemma-4-26b-a4b-uncensored',
    ])

    // qwen family: base + instruct cluster.
    const qwen = byKey.get('qwen2.5-7b')
    expect(qwen!.rows.map((r) => r.modelId)).toEqual([
      'Qwen/Qwen2.5-7B',
      'Qwen/Qwen2.5-7B-Instruct',
    ])

    // Two families total; family order follows first appearance.
    expect(fams.map((f) => f.key)).toEqual(['gemma-4-26b', 'qwen2.5-7b'])
  })

  it('declared coordinates drive grouping over the parsed id', () => {
    // A renamed id whose DECLARED family pins it to the gemma base.
    const rows = [
      row('google/gemma-4-26b-a4b'),
      row('myorg/custom-name', { family: 'google/gemma-4-26b' }),
    ]
    const fams = groupModelsByFamily(rows)
    expect(fams).toHaveLength(1)
    expect(fams[0].key).toBe('gemma-4-26b')
    expect(fams[0].rows).toHaveLength(2)
  })

  it('an unkeyable id forms its own singleton family (nothing dropped)', () => {
    const fams = groupModelsByFamily([row('gpt-4o-mini'), row('claude-opus')])
    expect(fams.map((f) => f.key)).toEqual(['gpt-4o-mini', 'claude-opus'])
    expect(fams.every((f) => f.rows.length === 1)).toBe(true)
  })
})
