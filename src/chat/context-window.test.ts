import { describe, expect, it } from 'vitest'
import {
  AUTO_COMPACTION_TRIGGER_RATIO,
  ContextWindowExceededError,
  decideContextAction,
  estimateProjectedTokens,
  exceedsContextWindow,
  messageUsedServerSideTools,
  persistedContextTokens,
  projectContextUsage,
  projectedExceedsContextWindow,
  contextMeterStanding,
} from './context-window'
import {
  documentsWireText,
  type DocumentItem,
  type ResponseItem,
  type TextItem,
  type ZsToolCallItem,
} from '../state/conversation/response-item'

// One user message of N chars costs ceil((N + 4) / 4) projected tokens.
// A 96-char content is 25 projected tokens; a 396-char content is 100.
describe('projectedExceedsContextWindow', () => {
  it('returns false when projected + maxOutput is under the window', () => {
    const messages = [{ content: 'x'.repeat(96) }] // 25 projected tokens
    expect(projectedExceedsContextWindow(messages, 50, 200)).toBe(false)
  })

  it('returns true at exactly 100% of the window', () => {
    const messages = [{ content: 'x'.repeat(396) }] // 100 projected tokens
    expect(projectedExceedsContextWindow(messages, 100, 200)).toBe(true)
  })

  it('returns true when projected + maxOutput exceeds the window', () => {
    const messages = [{ content: 'x'.repeat(396) }] // 100 projected tokens
    expect(projectedExceedsContextWindow(messages, 200, 200)).toBe(true)
  })
})

describe('estimateProjectedTokens', () => {
  it('sums per-message overhead-adjusted char counts', () => {
    expect(estimateProjectedTokens([])).toBe(0)
    expect(estimateProjectedTokens([{ content: '' }])).toBe(1)
    expect(estimateProjectedTokens([{ content: 'abcd' }, { content: 'abcd' }])).toBe(4)
  })
})

describe('messageUsedServerSideTools', () => {
  const zsMarker: ZsToolCallItem = {
    type: 'zs_tool_call',
    id: 'z',
    callId: 'c',
    tool: 'zs_web_read',
    status: 'completed',
  }
  const cited: TextItem = {
    type: 'text',
    id: 't',
    text: 'answer',
    annotations: [{ url: 'https://x', title: 'X', startIndex: 0, endIndex: 6 }],
  }
  const plain: TextItem = { type: 'text', id: 't', text: 'answer', annotations: [] }

  it('is true when a zs_tool_call marker is present', () => {
    expect(messageUsedServerSideTools([plain, zsMarker])).toBe(true)
  })
  it('is true when a text item carries a citation annotation', () => {
    expect(messageUsedServerSideTools([cited])).toBe(true)
  })
  it('is false for a plain assistant turn (no markers, no citations)', () => {
    expect(messageUsedServerSideTools([plain])).toBe(false)
    expect(messageUsedServerSideTools([])).toBe(false)
  })
})

describe('persistedContextTokens', () => {
  const text = (s: string): TextItem => ({ type: 'text', id: 't', text: s, annotations: [] })

  it('estimates over stored items only (excludes nothing the items already omit)', () => {
    // Two 'abcd' text turns → ceil((4+4)/4) = 2 each → 4. This is the
    // persisted size; a server-side tool turn injects nothing extra into items,
    // so the huge transient web content never counts here.
    expect(persistedContextTokens([{ items: [text('abcd')] }, { items: [text('abcd')] }])).toBe(4)
  })

  it('excludes compaction-elided rows (compactedOut / compactionAnchor)', () => {
    const kept = { items: [text('abcd')] }
    const elided = { items: [text('x'.repeat(400))], compactedOut: true }
    const anchor = { items: [text('x'.repeat(400))], compactionAnchor: true }
    expect(persistedContextTokens([kept, elided, anchor])).toBe(2)
  })
})

describe('estimateProjectedTokens prices injected document text', () => {
  const textItem: TextItem = { type: 'text', id: 't', text: 'prose', annotations: [] }
  const doc: DocumentItem = {
    type: 'document',
    id: 'd',
    name: 'a.pdf',
    mime: 'application/pdf',
    text: 'x'.repeat(400),
    bytes: 1000,
  }

  it('counts the framed document text on an items-shaped message', () => {
    const items: ResponseItem[] = [textItem, doc]
    // The estimate must equal char-length of (display text + framed doc text).
    const chars = 'prose'.length + documentsWireText(items).length
    expect(estimateProjectedTokens([{ items }])).toBe(Math.ceil((chars + 4) / 4))
  })

  it('a document-bearing turn projects higher than the same turn without it', () => {
    const withoutDoc = estimateProjectedTokens([{ items: [textItem] }])
    const withDoc = estimateProjectedTokens([{ items: [textItem, doc] }])
    expect(withDoc).toBeGreaterThan(withoutDoc)
  })
})

describe('ContextWindowExceededError', () => {
  it('is a named Error subclass', () => {
    const err = new ContextWindowExceededError()
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('ContextWindowExceededError')
  })
})

describe('projectContextUsage', () => {
  it('reports the actual floor plus post-floor char-estimate when actuals are pinned', () => {
    const result = projectContextUsage({
      lastActualTokens: 500,
      // 96-char user message → 25 projected tokens
      postActualMessages: [{ content: 'x'.repeat(96) }],
      fallbackMessages: [],
    })
    expect(result).toEqual({ projected: 525, source: 'actual' })
  })

  it('reports just the actual floor when there are no post-floor messages', () => {
    const result = projectContextUsage({
      lastActualTokens: 800,
      postActualMessages: [],
      fallbackMessages: [{ content: 'irrelevant' }],
    })
    expect(result).toEqual({ projected: 800, source: 'actual' })
  })

  it('falls back to char-walk over fallbackMessages when no actuals are pinned', () => {
    const result = projectContextUsage({
      lastActualTokens: null,
      postActualMessages: [],
      fallbackMessages: [{ content: 'x'.repeat(396) }], // 100 projected tokens
    })
    expect(result).toEqual({ projected: 100, source: 'estimate' })
  })
})

describe('exceedsContextWindow', () => {
  it('returns false when projected + maxOutput is under the window', () => {
    expect(exceedsContextWindow(50, 50, 200)).toBe(false)
  })

  it('returns true at exactly 100% of the window', () => {
    expect(exceedsContextWindow(100, 100, 200)).toBe(true)
  })

  it('returns true when projected + maxOutput exceeds the window', () => {
    expect(exceedsContextWindow(150, 100, 200)).toBe(true)
  })
})

describe('decideContextAction', () => {
  // Threshold is 80% of the window. For a 1000-token window the gate
  // flips to `compact` at total ≥ 800 *when a cut is available*; if no
  // cut is available the request passes through (allow) until the
  // existing 100% hard-block fires (block).
  it('returns allow when total projection is comfortably below the threshold', () => {
    const decision = decideContextAction({
      projected: 500,
      maxOutputTokens: 100,
      contextWindow: 1000,
      cutAvailable: true,
    })
    expect(decision.action).toBe('allow')
    expect(decision.totalProjected).toBe(600)
  })

  it('returns compact at the 80% threshold when a cut is available', () => {
    const decision = decideContextAction({
      projected: 700,
      maxOutputTokens: 100,
      contextWindow: 1000,
      cutAvailable: true,
    })
    expect(decision.action).toBe('compact')
    expect(decision.totalProjected).toBe(800)
  })

  it('returns compact between 80% and 100% when a cut is available', () => {
    const decision = decideContextAction({
      projected: 850,
      maxOutputTokens: 100,
      contextWindow: 1000,
      cutAvailable: true,
    })
    expect(decision.action).toBe('compact')
    expect(decision.totalProjected).toBe(950)
  })

  it('PREFERS compact over block at the ≥100% band when a cut is available', () => {
    // Regression: the original gate picked block before compact, so
    // a conversation that crossed 100% (typical when the per-turn
    // meter is ~85%+ and max_output reservation pushes total over)
    // got Send disabled and could never trigger compaction. Now
    // compaction wins whenever a cut exists.
    const decision = decideContextAction({
      projected: 900,
      maxOutputTokens: 100,
      contextWindow: 1000,
      cutAvailable: true,
    })
    expect(decision.action).toBe('compact')
  })

  it('falls back to block at ≥100% when no cut is available', () => {
    const decision = decideContextAction({
      projected: 1100,
      maxOutputTokens: 100,
      contextWindow: 1000,
      cutAvailable: false,
    })
    expect(decision.action).toBe('block')
  })

  it('returns allow in the 80–100% band when no cut is available (pipeline gate backstops)', () => {
    const decision = decideContextAction({
      projected: 850,
      maxOutputTokens: 100,
      contextWindow: 1000,
      cutAvailable: false,
    })
    expect(decision.action).toBe('allow')
  })

  it('exposes the trigger ratio as a stable module constant', () => {
    expect(AUTO_COMPACTION_TRIGGER_RATIO).toBe(0.8)
  })
})

describe('contextMeterStanding', () => {
  // A 128k window with a negligible reserve: the design's 50% / 80% points.
  it('appears at half the window and summarizes at 80% when the reserve is negligible', () => {
    const at = (occupied: number) =>
      contextMeterStanding({ occupied, contextWindow: 100_000, maxOutputTokens: 0 })
    expect(at(49_999)).toEqual({ visible: false, compactsOnNextSend: false })
    expect(at(50_000)).toEqual({ visible: true, compactsOnNextSend: false })
    expect(at(79_999)).toEqual({ visible: true, compactsOnNextSend: false })
    expect(at(80_000)).toEqual({ visible: true, compactsOnNextSend: true })
  })

  it('moves both points earlier when the output reserve pulls the trigger forward', () => {
    // floor(0.8 × 128,000) − 32,768 = 69,632 occupied tokens compacts an empty
    // send; the meter appears 5/8 of the way there, at 43,520.
    const at = (occupied: number) =>
      contextMeterStanding({ occupied, contextWindow: 128_000, maxOutputTokens: 32_768 })
    expect(at(43_519).visible).toBe(false)
    expect(at(43_520)).toEqual({ visible: true, compactsOnNextSend: false })
    expect(at(69_631).compactsOnNextSend).toBe(false)
    expect(at(69_632)).toEqual({ visible: true, compactsOnNextSend: true })
  })

  it('agrees with the gate: summarizes exactly when an empty send would compact', () => {
    for (const occupied of [500, 543, 544, 545, 700]) {
      const gate = decideContextAction({
        projected: occupied,
        maxOutputTokens: 256,
        contextWindow: 1000,
        cutAvailable: true,
      })
      expect(
        contextMeterStanding({ occupied, contextWindow: 1000, maxOutputTokens: 256 })
          .compactsOnNextSend,
      ).toBe(gate.action === 'compact')
    }
  })

  it('shows nothing for an empty or unknown window', () => {
    expect(contextMeterStanding({ occupied: 0, contextWindow: 1000, maxOutputTokens: 0 })).toEqual({
      visible: false,
      compactsOnNextSend: false,
    })
    expect(contextMeterStanding({ occupied: 10, contextWindow: 0, maxOutputTokens: 0 })).toEqual({
      visible: false,
      compactsOnNextSend: false,
    })
  })

  it('treats a reserve past the trigger as compacting on any send', () => {
    expect(
      contextMeterStanding({ occupied: 1, contextWindow: 1000, maxOutputTokens: 900 }),
    ).toEqual({ visible: true, compactsOnNextSend: true })
  })
})
