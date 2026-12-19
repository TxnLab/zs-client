import { beforeEach, describe, expect, it } from 'vitest'

import { recordDocumentContextFit } from './document-context-fit.ts'
import { journalStore } from './journal.ts'
import type { DocumentItem } from '../state/conversation/response-item.ts'

function doc(overrides: Partial<DocumentItem> = {}): DocumentItem {
  return {
    type: 'document',
    id: overrides.id ?? 'doc-1',
    name: overrides.name ?? 'secret-quarterly-report.pdf',
    mime: overrides.mime ?? 'application/pdf',
    text: overrides.text ?? 'x'.repeat(40),
    bytes: overrides.bytes ?? 1234,
  }
}

// Recursively collect every object key in a value tree.
function allKeys(value: unknown, acc: Set<string> = new Set()): Set<string> {
  if (value === null || typeof value !== 'object') return acc
  if (Array.isArray(value)) {
    for (const v of value) allKeys(v, acc)
    return acc
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    acc.add(k)
    allKeys(v, acc)
  }
  return acc
}

describe('recordDocumentContextFit', () => {
  beforeEach(() => {
    journalStore.clear()
  })

  it('emits one numeric document:context-fit event for a gate turn', () => {
    recordDocumentContextFit({
      documents: [
        doc({ id: 'a', mime: 'application/pdf', text: 'x'.repeat(40), bytes: 1000 }),
        doc({
          id: 'b',
          mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          text: 'y'.repeat(10),
          bytes: 2000,
        }),
      ],
      gate: {
        totalProjected: 90_000,
        contextWindow: 128_000,
        gateDecision: 'compact',
        cutAvailable: true,
      },
      messageId: 'msg-42',
      conversationId: 'conv-7',
    })

    const events = journalStore.snapshot().filter((e) => e.type === 'document:context-fit')
    expect(events).toHaveLength(1)
    const e = events[0]
    expect(e.category).toBe('document')
    expect(e.conversationId).toBe('conv-7')
    expect(e.payload).toEqual({
      documentCount: 2,
      documents: [
        { format: 'pdf', tokens: 10, bytes: 1000 }, // ceil(40 / 4)
        { format: 'xlsx', tokens: 3, bytes: 2000 }, // ceil(10 / 4)
      ],
      documentTokensTotal: 13,
      projectedTotal: 90_000,
      contextWindow: 128_000,
      fitRatio: 0.703, // round(90000 / 128000, 3 dp)
      gateDecision: 'compact',
      cutAvailable: true,
      messageId: 'msg-42',
    })
  })

  it('uses 0 fitRatio for a bypass turn (no divide-by-zero)', () => {
    recordDocumentContextFit({
      documents: [doc({ mime: 'text/markdown', text: 'z'.repeat(8) })],
      gate: { totalProjected: 0, contextWindow: 0, gateDecision: 'allow', cutAvailable: false },
      messageId: 'msg-1',
      conversationId: null,
    })

    const e = journalStore.snapshot().find((ev) => ev.type === 'document:context-fit')
    expect(e?.payload).toMatchObject({
      documentCount: 1,
      documents: [{ format: 'md', tokens: 2, bytes: 1234 }],
      documentTokensTotal: 2,
      contextWindow: 0,
      fitRatio: 0,
      gateDecision: 'allow',
    })
  })

  it('never leaks document name or text into the payload', () => {
    recordDocumentContextFit({
      documents: [doc({ name: 'private.pdf', text: 'sensitive contents here' })],
      gate: {
        totalProjected: 100,
        contextWindow: 1000,
        gateDecision: 'allow',
        cutAvailable: false,
      },
      messageId: 'msg-9',
      conversationId: 'conv-9',
    })

    const e = journalStore.snapshot().find((ev) => ev.type === 'document:context-fit')
    const keys = allKeys(e?.payload)
    expect(keys.has('name')).toBe(false)
    expect(keys.has('text')).toBe(false)
    // And nothing in the serialized payload carries the raw strings.
    const serialized = JSON.stringify(e?.payload)
    expect(serialized).not.toContain('private.pdf')
    expect(serialized).not.toContain('sensitive contents here')
  })
})
