import type { ChatMessage } from './slice.ts'
import type { ResponseItem, TextItem } from './response-item.ts'
import type { Message } from '../../persistence/index.ts'

export function makeTextMessage(
  role: 'user' | 'assistant',
  text: string,
  overrides: Partial<ChatMessage> = {},
): ChatMessage {
  const textItem: TextItem = {
    type: 'text',
    id: overrides.id ? `${overrides.id}-text` : 'text-0',
    text,
    annotations: [],
  }
  return {
    id: 'm1',
    conversationId: 'c1',
    role,
    createdAt: '2026-04-21T00:00:01.000Z',
    terminalReason: null,
    dirty: false,
    items: [textItem] as ResponseItem[],
    microUsdcCharged: null,
    cachedInputCount: null,
    proxyCost: null,
    model: null,
    usageTokens: null,
    contextTokens: null,
    contextWindow: null,
    incompleteReason: null,
    compactedOut: false,
    compactionAnchor: false,
    ...overrides,
  }
}

export function makeTextPersistedMessage(
  role: 'user' | 'assistant',
  text: string,
  overrides: Partial<Message> = {},
): Message {
  const textItem: TextItem = {
    type: 'text',
    id: overrides.id ? `${overrides.id}-text` : 'text-0',
    text,
    annotations: [],
  }
  return {
    id: 'm1',
    conversationId: 'c1',
    role,
    createdAt: '2026-04-21T00:00:01.000Z',
    terminalReason: null,
    dirty: false,
    items: [textItem] as ResponseItem[],
    microUsdcCharged: null,
    cachedInputCount: null,
    proxyCost: null,
    model: null,
    usageTokens: null,
    contextTokens: null,
    contextWindow: null,
    incompleteReason: null,
    compactedOut: false,
    compactionAnchor: false,
    ...overrides,
  }
}
