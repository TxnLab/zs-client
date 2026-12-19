// Emitter for the `document:context-fit` breadcrumb journal event — the
// on-device signal feeding the rung-2 (BM25 retrieval) go/no-go: how often do
// real attachments push a turn near or over the model's context window?
//
// Content-free by construction: the payload carries only numbers and enums.
// The DocumentItem's `name` (filename) and `text` (extracted body) are never
// read into the event — only its derived `format`, estimated `tokens`, and
// `bytes`. Turn outcome is NOT captured here; it correlates to the existing
// `request:finish` event by `messageId`.

import { recordJournalEvent } from './journal'
import { CHARS_PER_TOKEN } from '../chat/context-window'
import { DOCUMENT_MIME_FORMAT } from '../chat/attachments'
import type { DocumentItem } from '../state/conversation/response-item'

export interface DocumentContextFitGate {
  // `decision.totalProjected` from the context gate (projected prompt + max
  // output). 0 sentinel for bypass turns where no gate decision was computed.
  totalProjected: number
  // `decision.contextWindow`. 0 sentinel for bypass turns (image-output
  // binding or probe-silent window) — analysts filter `contextWindow > 0` for
  // the measurable-fit subset.
  contextWindow: number
  gateDecision: 'allow' | 'compact' | 'block'
  cutAvailable: boolean
}

export function recordDocumentContextFit(args: {
  documents: DocumentItem[]
  gate: DocumentContextFitGate
  messageId: string
  conversationId: string | null
}): void {
  const documents = args.documents.map((d) => ({
    format: DOCUMENT_MIME_FORMAT[d.mime],
    tokens: Math.ceil(d.text.length / CHARS_PER_TOKEN),
    bytes: d.bytes,
  }))
  const documentTokensTotal = documents.reduce((sum, d) => sum + d.tokens, 0)
  const { totalProjected, contextWindow, gateDecision, cutAvailable } = args.gate
  const fitRatio =
    contextWindow > 0 ? Math.round((totalProjected / contextWindow) * 1000) / 1000 : 0
  recordJournalEvent({
    category: 'document',
    type: 'document:context-fit',
    conversationId: args.conversationId,
    payload: {
      documentCount: documents.length,
      documents,
      documentTokensTotal,
      projectedTotal: totalProjected,
      contextWindow,
      fitRatio,
      gateDecision,
      cutAvailable,
      messageId: args.messageId,
    },
  })
}
