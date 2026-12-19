import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { receiptVerified, type ScriptedRound } from '../test/zs-stream.ts'

const { createMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
}))

vi.mock('./zs-client.ts', async () =>
  (await import('../test/zs-stream.ts')).zsClientModule((body, o) => createMock(body, o)),
)

import type { TokenUsage, TokenUsageSource, VerifiedReceiptValues } from './pipeline'
import { runTurn } from '../test/run-turn.ts'

async function run(round: ScriptedRound): Promise<{
  usages: Array<[TokenUsage, TokenUsageSource | undefined]>
  receipts: VerifiedReceiptValues[]
  incompletes: Array<{ reason: string }>
}> {
  createMock.mockResolvedValue(round)

  const usages: Array<[TokenUsage, TokenUsageSource | undefined]> = []
  const receipts: VerifiedReceiptValues[] = []
  const incompletes: Array<{ reason: string }> = []
  const controller = new AbortController()
  await runTurn({
    messages: [{ role: 'user', content: 'hi' }],
    signal: controller.signal,
    onItemOpened: () => {},
    onTextDelta: () => {},
    onReasoningDelta: () => {},
    onToolCallDelta: () => {},
    onItemClosed: () => {},
    onUsage: (u, source) => usages.push([u, source]),
    onReceipt: (v) => receipts.push(v),
    onIncomplete: (info) => incompletes.push(info),
  })
  return { usages, receipts, incompletes }
}

describe('runZsStream token-usage handling', () => {
  beforeEach(() => {
    createMock.mockReset()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('fires onUsage on response.completed with input/output tokens', async () => {
    const { usages } = await run({
      events: [
        {
          type: 'response.completed',
          response: {
            usage: { input_tokens: 12, output_tokens: 34, total_tokens: 46 },
          },
        },
      ],
    })
    expect(usages).toEqual([[{ promptTokens: 12, completionTokens: 34, totalTokens: 46 }, 'sdk']])
  })

  it('fires onIncomplete + onUsage on response.incomplete (max_output_tokens)', async () => {
    // A reasoning model that spent its whole output budget thinking ends the
    // turn with response.incomplete rather than response.completed. The client
    // must (a) still capture usage (the SDK figure feeds the context meter) and
    // (b) surface the truncation reason so the footer's "cut off" notice fires.
    const { usages, incompletes } = await run({
      events: [
        {
          type: 'response.incomplete',
          response: {
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            usage: { input_tokens: 50, output_tokens: 4096, total_tokens: 4146 },
          },
        },
      ],
    })

    expect(incompletes).toEqual([{ reason: 'max_output_tokens' }])
    expect(usages).toEqual([
      [{ promptTokens: 50, completionTokens: 4096, totalTokens: 4146 }, 'sdk'],
    ])
  })

  it('a verified receipt after response.completed overrides it and surfaces source=receipt', async () => {
    // The order the SDK delivers them: the response's own usage first, then the
    // receipt verified from the settlement tail. The receipt's authoritative
    // counts must replace (not append to) the earlier emission's authority.
    const { usages, receipts } = await run({
      events: [
        {
          type: 'response.completed',
          response: {
            status: 'completed',
            usage: { input_tokens: 11, output_tokens: 22, total_tokens: 33 },
          },
        },
      ],
      after: [
        receiptVerified({ ticketId: 'ticket-9', input: 99, output: 200, cached: 7, charged: 4500 }),
      ],
    })

    // Two emissions in source order: sdk first, then receipt — matches the
    // order the pipeline observes them. The listener treats both as distinct
    // dispatches and Redux idempotent-updates the slice.
    expect(usages).toEqual([
      [{ promptTokens: 11, completionTokens: 22, totalTokens: 33 }, 'sdk'],
      [{ promptTokens: 99, completionTokens: 200, totalTokens: 299 }, 'receipt'],
    ])
    expect(receipts).toEqual([
      {
        ticketId: 'ticket-9',
        actualInputTokens: 99,
        actualOutputTokens: 200,
        cachedInputTokens: 7,
        microUsdcCharged: 4500,
      },
    ])
  })

  it('receipt fires even if response.completed arrives later (source ordering still receipt)', async () => {
    const { usages } = await run({
      before: [receiptVerified({ input: 50, output: 60, charged: 1000 })],
      events: [
        {
          type: 'response.completed',
          response: {
            usage: { input_tokens: 5, output_tokens: 6, total_tokens: 11 },
          },
        },
      ],
    })

    // SDK fallback is suppressed once the receipt fires.
    expect(usages).toEqual([
      [{ promptTokens: 50, completionTokens: 60, totalTokens: 110 }, 'receipt'],
    ])
  })
})
