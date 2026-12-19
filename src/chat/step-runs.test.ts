import { describe, expect, it } from 'vitest'

import {
  countedRows,
  FOLD_ROW_THRESHOLD,
  runDurationMs,
  runFolds,
  splitRuns,
  summaryIconSteps,
  summaryLabel,
  type Placement,
  type RunStepModel,
} from './step-runs'
import { mergeSteps, resolveTool } from './tool-vocabulary'

const at = (s: number) => new Date(Date.UTC(2026, 9, 8, 12, 0, s)).toISOString()

describe('splitRuns', () => {
  // Items by letter: T text (answer), w whitespace-only text, I image,
  // s a step, k a call with no row.
  const place = (c: string): Placement =>
    c === 'T' || c === 'I' ? 'block' : c === 's' ? 'step' : 'skip'
  const parts = (items: string) =>
    splitRuns([...items], place).map((p) => (p.type === 'run' ? p.items.join('') : `[${p.item}]`))

  it('ends a run at answer text and images, never inside one', () => {
    expect(parts('ssTsssIs')).toEqual(['ss', '[T]', 'sss', '[I]', 's'])
  })

  it('runs between the turn’s start or end and text', () => {
    expect(parts('Tss')).toEqual(['[T]', 'ss'])
    expect(parts('ssT')).toEqual(['ss', '[T]'])
    expect(parts('TT')).toEqual(['[T]', '[T]'])
  })

  it('keeps text with nothing to show, and calls with no row, inside the run', () => {
    expect(parts('swsks')).toEqual(['swsks'])
    // A run of nothing but such items is kept, for its live line.
    expect(parts('wTk')).toEqual(['w', '[T]', 'k'])
  })

  it('passes each item’s index to the placement', () => {
    const seen: number[] = []
    splitRuns(['a', 'b', 'c'], (_, i) => (seen.push(i), 'step'))
    expect(seen).toEqual([0, 1, 2])
  })
})

describe('merge, then count', () => {
  // As AssistantBody does: consecutive items of one kind are one row; a skip
  // (null) parts them.
  const rows = (kinds: Array<string | null>) => mergeSteps(kinds, (k) => k).length

  it('three reads in a row are one row', () => {
    expect(rows(['zs_web_read', 'zs_web_read', 'zs_web_read'])).toBe(1)
  })

  it('an alternating search/read run is a row per call', () => {
    expect(rows(['zs_web_search', 'zs_web_read', 'zs_web_search', 'zs_web_read'])).toBe(4)
  })

  it('an item with no row parts the rows either side and joins none', () => {
    expect(mergeSteps(['a', null, 'a', 'a'], (k) => k)).toEqual([['a'], ['a', 'a']])
  })
})

// A row as the run sees it: `kind` null is a thought.
function step(kind: string | null, over: Partial<RunStepModel> = {}): RunStepModel {
  const entry = kind ? resolveTool(kind) : null
  return {
    key: `${kind}-${Math.random()}`,
    kind,
    phrase: entry?.phrase,
    count: 1,
    spans: [{ startedAt: at(0), endedAt: at(1) }],
    ...over,
  }
}
const thought = (over: Partial<RunStepModel> = {}) => step(null, over)

describe('the fold threshold', () => {
  it('is 3', () => {
    expect(FOLD_ROW_THRESHOLD).toBe(3)
  })

  it('keeps 3 rows open and folds 4, thoughts counting as rows', () => {
    const three = [step('zs_web_search'), thought(), step('zs_web_read')]
    expect(runFolds(three)).toBe(false)
    expect(runFolds([...three, thought()])).toBe(true)
  })

  it('counts rows, not the calls merged into them', () => {
    expect(runFolds([step('zs_web_read', { count: 4 })])).toBe(false)
    expect(countedRows([step('zs_web_read', { count: 5 }), thought({ count: 2 })])).toBe(2)
  })

  it('counts neither outcome rows nor waiting cards', () => {
    const run = [
      step('zs_web_search'),
      thought(),
      step('zs_web_read'),
      step('x', { outcome: true, spans: [] }),
      step('x', { decision: true, spans: [] }),
    ]
    expect(countedRows(run)).toBe(3)
    expect(runFolds(run)).toBe(false)
  })
})

describe('summaryLabel', () => {
  it('one kind, counted across the whole run', () => {
    expect(summaryLabel([step('zs_web_read'), thought(), step('zs_web_read', { count: 2 })])).toBe(
      'Read 3 pages',
    )
    expect(summaryLabel([step('zs_web_read')])).toBe('Read a page')
  })

  it('two kinds join with "and", the second verb lower case', () => {
    const run = [step('zs_web_search'), thought(), step('zs_web_read', { count: 3 }), thought()]
    expect(summaryLabel(run)).toBe('Searched the web and read 3 pages')
  })

  it('says a shared verb once', () => {
    const issues = { verb: 'Read', object: '3 Linear issues' }
    const page = { verb: 'Read', object: 'a Notion page' }
    const run = [
      step('linear__get_issue', { phrase: () => issues }),
      step('notion__fetch', { phrase: () => page }),
    ]
    expect(summaryLabel(run)).toBe('Read 3 Linear issues and a Notion page')
  })

  it('three or more kinds: two, then how many more', () => {
    const three = [
      step('zs_web_search'),
      step('zs_web_read', { count: 2 }),
      step('zs_image_generation'),
    ]
    expect(summaryLabel(three)).toBe('Searched the web, read 2 pages and 1 more')
    expect(summaryLabel([...three, step('zs_get_time')])).toBe(
      'Searched the web, read 2 pages and 2 more',
    )
  })

  it('drops a shared verb with three or more kinds too', () => {
    const run = [step('zs_web_search'), step('zerosignal_docs'), step('zs_web_read', { count: 2 })]
    expect(summaryLabel(run)).toBe('Searched the web, the ZeroSignal docs and 1 more')
  })

  it('reads well when the verb changes but the object would follow on', () => {
    expect(summaryLabel([step('zs_web_search'), step('zs_image_search')])).toBe(
      'Searched the web and found images',
    )
  })

  it('keeps kinds whose objects match but verbs differ', () => {
    const run = [
      step('src__list', { phrase: () => ({ verb: 'Listed', object: 'your folder' }) }),
      step('src__search', { phrase: () => ({ verb: 'Searched', object: 'your folder' }) }),
    ]
    expect(summaryLabel(run)).toBe('Listed your folder and searched your folder')
  })

  it('a phrase with no object is its verb, and keeps it after a shared verb', () => {
    const synced = () => ({ verb: 'Synced', object: '' })
    expect(summaryLabel([step('a', { phrase: synced })])).toBe('Synced')
    const run = [
      step('b', { phrase: () => ({ verb: 'Synced', object: 'the web' }) }),
      step('a', { phrase: synced }),
    ]
    expect(summaryLabel(run)).toBe('Synced the web and synced')
  })

  it('says kinds that read the same once', () => {
    const used = () => ({ verb: 'Used', object: 'a source' })
    const run = [step('src__a', { phrase: used }), step('src__b', { phrase: used })]
    expect(summaryLabel(run)).toBe('Used a source')
  })

  it('orders kinds by first appearance', () => {
    const run = [step('zs_web_read'), step('zs_web_search'), step('zs_web_read')]
    expect(summaryLabel(run)).toBe('Read 2 pages and searched the web')
  })

  it('leaves out outcome rows and cards', () => {
    const run = [
      step('zs_web_search'),
      step('zs_web_read', { outcome: true }),
      step('zs_image_generation', { decision: true }),
    ]
    expect(summaryLabel(run)).toBe('Searched the web')
  })

  it('is null when only thoughts ran', () => {
    expect(summaryLabel([thought(), thought()])).toBeNull()
  })
})

describe('summaryIconSteps', () => {
  it('one per kind, in order of first appearance, at most 3', () => {
    const run = [
      step('zs_web_search'),
      step('zs_web_read'),
      step('zs_web_search'),
      step('zs_image_generation'),
      step('zs_get_time'),
    ]
    expect(summaryIconSteps(run).map((s) => s.kind)).toEqual([
      'zs_web_search',
      'zs_web_read',
      'zs_image_generation',
    ])
  })

  it('adds none for thoughts, outcome rows or cards', () => {
    const run = [
      thought(),
      step('zs_web_read', { outcome: true }),
      step('zs_image_generation', { decision: true }),
      step('zs_web_search'),
    ]
    expect(summaryIconSteps(run).map((s) => s.kind)).toEqual(['zs_web_search'])
  })

  it('shows a shared look once', () => {
    const run = [
      step('linear__search_issues', { iconKey: 'linear' }),
      step('linear__get_issue', { iconKey: 'linear' }),
      step('notion__fetch', { iconKey: 'notion' }),
    ]
    expect(summaryIconSteps(run).map((s) => s.kind)).toEqual([
      'linear__search_issues',
      'notion__fetch',
    ])
  })
})

describe('runDurationMs', () => {
  it('counts overlapping calls once and gaps not at all', () => {
    const run = [
      step('zs_web_search', { spans: [{ startedAt: at(0), endedAt: at(2) }] }),
      // A round's parallel reads: 2s of wall time, not 6.
      step('zs_web_read', {
        count: 3,
        spans: [0, 1, 2].map(() => ({ startedAt: at(5), endedAt: at(7) })),
      }),
      thought({ spans: [{ startedAt: at(10), endedAt: at(13) }] }),
    ]
    expect(runDurationMs(run)).toBe(7000)
  })

  it('counts every call in a merged row', () => {
    const two = [
      { startedAt: at(0), endedAt: at(1) },
      { startedAt: at(3), endedAt: at(5) },
    ]
    expect(runDurationMs([step('zs_web_read', { count: 2, spans: two })])).toBe(3000)
    const second = [{ startedAt: at(0), endedAt: at(1) }, {}]
    expect(runDurationMs([step('zs_web_read', { count: 2, spans: second })])).toBeNull()
  })

  it('is null when any call that ran lacks a stamp', () => {
    expect(runDurationMs([step('zs_web_search'), step('zs_web_read', { spans: [{}] })])).toBeNull()
    expect(runDurationMs([thought({ spans: [{ startedAt: at(0) }] })])).toBeNull()
  })

  it('skips outcome rows and cards, whose lookups never ran', () => {
    const run = [
      step('zs_web_search', { spans: [{ startedAt: at(0), endedAt: at(4) }] }),
      step('x', { outcome: true, spans: [{}] }),
      step('x', { decision: true, spans: [{}] }),
    ]
    expect(runDurationMs(run)).toBe(4000)
  })

  it('is null when nothing in the run ran', () => {
    expect(runDurationMs([step('x', { outcome: true, spans: [] })])).toBeNull()
    expect(runDurationMs([])).toBeNull()
  })
})
