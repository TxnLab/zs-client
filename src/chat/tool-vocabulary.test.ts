import { describe, expect, it } from 'vitest'

import {
  canonicalToolId,
  capChips,
  humanizeToolId,
  KNOWN_TOOL_IDS,
  LEGACY_TOOL_ALIASES,
  mergeSteps,
  resolveTool,
  thoughtDurationMs,
  thoughtLabel,
  unfinishedLabel,
} from './tool-vocabulary'

// Every phrase a row can show for a tool: none may carry the raw id.
function phrases(id: string): string[] {
  const e = resolveTool(id)
  const ctx = { query: 'q', host: 'example.com', table: 'sales.csv' }
  return [
    e.inFlight({}),
    e.inFlight(ctx),
    e.done({}),
    e.done(ctx),
    e.doneMany(3),
    unfinishedLabel(e, {}),
  ]
}

describe('the tool table', () => {
  it('maps every built-in and client tool the app knows', () => {
    expect([...KNOWN_TOOL_IDS].sort()).toEqual(
      [
        'query_table',
        'zerosignal_docs',
        'zs_get_time',
        'zs_image_edit',
        'zs_image_generation',
        'zs_image_search',
        'zs_web_read',
        'zs_web_search',
      ].sort(),
    )
    for (const id of KNOWN_TOOL_IDS) {
      const e = resolveTool(id)
      expect(e.unmapped, id).toBeUndefined()
      expect(e.kind).toBe(id)
      for (const p of phrases(id)) expect(p, id).not.toContain(id)
    }
  })

  it('reads every legacy pre-rename id as its zs_ tool', () => {
    expect(Object.keys(LEGACY_TOOL_ALIASES).sort()).toEqual(
      [
        'hayai_get_time',
        'hayai_image_edit',
        'hayai_image_generation',
        'hayai_image_search',
        'hayai_web_read',
        'hayai_web_search',
      ].sort(),
    )
    for (const [legacy, current] of Object.entries(LEGACY_TOOL_ALIASES)) {
      expect(KNOWN_TOOL_IDS).toContain(current)
      expect(canonicalToolId(legacy)).toBe(current)
      // Same entry, so a legacy and a current round merge into one row.
      expect(resolveTool(legacy)).toBe(resolveTool(current))
    }
  })

  it('quotes the query and names the host where it knows them', () => {
    const search = resolveTool('zs_web_search')
    expect(search.inFlight({ query: 'tides' })).toBe('Searching for “tides”…')
    expect(search.done({ query: 'tides' })).toBe('Searched for “tides”')
    expect(search.done({})).toBe('Searched the web')
    const read = resolveTool('zs_web_read')
    expect(read.inFlight({ host: 'apnews.com' })).toBe('Reading apnews.com…')
    expect(read.done({ host: 'apnews.com' })).toBe('Read apnews.com')
    expect(read.doneMany(3)).toBe('Read 3 pages')
    expect(resolveTool('zs_image_generation').done({})).toBe('Generated an image')
    expect(resolveTool('zs_image_edit').inFlight({})).toBe('Editing the image…')
    expect(resolveTool('query_table').done({ table: 'sales.csv' })).toBe('Queried sales.csv')
    expect(resolveTool('zerosignal_docs').done({})).toBe('Searched the ZeroSignal docs')
  })

  it('falls back to Blocks and a humanised name, never the raw id', () => {
    const e = resolveTool('zs_image_upscale')
    expect(e.unmapped).toBe(true)
    expect(e.Icon.displayName ?? '').toMatch(/Blocks/)
    expect(e.inFlight({})).toBe('Using a tool…')
    expect(e.done({})).toBe('Used image upscale')
    for (const p of phrases('zs_image_upscale')) expect(p).not.toContain('zs_image_upscale')
    // Its kind is its own id, so two of them share a row and nothing else does.
    expect(e.kind).toBe('zs_image_upscale')
  })

  it('humanises ids by dropping who-runs-it prefixes', () => {
    expect(humanizeToolId('zs_image_generation')).toBe('image generation')
    expect(humanizeToolId('hayai_get_time')).toBe('get time')
    expect(humanizeToolId('linear__list_cycles')).toBe('list cycles')
    expect(humanizeToolId('Some-Tool.v2')).toBe('some tool v2')
    expect(humanizeToolId('zs_')).toBe('a tool')
  })

  it('an unfinished round says what it was doing, without the ellipsis', () => {
    expect(unfinishedLabel(resolveTool('zs_web_search'), { query: 'news' })).toBe(
      'Searching for “news”',
    )
  })
})

describe('reasoning', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 9, 8, 10, 0, 0) + s * 1000).toISOString()

  it('reads "Thought for Ns", at least a second, or "Thought" with no stamps', () => {
    expect(thoughtLabel(3200)).toBe('Thought for 3s')
    expect(thoughtLabel(64_000)).toBe('Thought for 1m 4s')
    expect(thoughtLabel(200)).toBe('Thought for 1s')
    expect(thoughtLabel(null)).toBe('Thought')
  })

  it('sums each thought’s own span, so the gaps between them don’t count', () => {
    expect(
      thoughtDurationMs([
        { startedAt: at(0), endedAt: at(2) },
        { startedAt: at(10), endedAt: at(11) },
      ]),
    ).toBe(3000)
  })

  it('counts overlapping thoughts once (an upstream that skips close events)', () => {
    expect(
      thoughtDurationMs([
        { startedAt: at(0), endedAt: at(5) },
        { startedAt: at(2), endedAt: at(5) },
        { startedAt: at(9), endedAt: at(10) },
      ]),
    ).toBe(6000)
  })

  it('is null when any thought lacks a stamp, or the stamps are impossible', () => {
    expect(thoughtDurationMs([{ startedAt: at(0), endedAt: at(2) }, { startedAt: at(3) }])).toBe(
      null,
    )
    expect(thoughtDurationMs([{}])).toBeNull()
    expect(thoughtDurationMs([{ startedAt: at(5), endedAt: at(1) }])).toBeNull()
    expect(thoughtDurationMs([{ startedAt: 'nope', endedAt: at(1) }])).toBeNull()
    expect(thoughtDurationMs([])).toBeNull()
  })
})

describe('merging and chips', () => {
  it('groups consecutive items of one kind, in order', () => {
    const kinds = ['a', 'a', 'b', 'a', 'a', 'a', 'c']
    expect(mergeSteps(kinds, (k) => k)).toEqual([['a', 'a'], ['b'], ['a', 'a', 'a'], ['c']])
    expect(mergeSteps([], (k: string) => k)).toEqual([])
  })

  it('shows five chips, then counts the rest', () => {
    const six = [1, 2, 3, 4, 5, 6]
    expect(capChips(six)).toEqual({ shown: [1, 2, 3, 4, 5], more: 1 })
    expect(capChips(six.slice(0, 5))).toEqual({ shown: [1, 2, 3, 4, 5], more: 0 })
    expect(capChips([])).toEqual({ shown: [], more: 0 })
  })
})
