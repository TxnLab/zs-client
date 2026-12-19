import type { ResponseCreateParamsStreaming } from 'openai/resources/responses/responses'
import { describe, expect, it } from 'vitest'

import { estimateProjectedTokens } from '../chat/context-window.ts'
import { inputTokenBoundVersion } from '../stream/reserve-sizing.ts'
import {
  ASSUMED_CONTEXT_WINDOW,
  BOUND_BYTES_PER_CHAR,
  BOUND_MARGIN_TOKENS,
  boundLimitTokens,
  TURN_READ_FLOOR_CHARS,
  CONNECTOR_TURN_MAX_CALLS,
  CONNECTOR_TURN_RESULT_SPEND_CAP_USD,
  CONNECTOR_VENDOR_MAX_CALLS,
  createConnectorTurnBudget,
  decisionFor,
  effectiveBudgetChars,
  fitToBytes,
  MIN_CALL_CHARS,
  PER_CALL_FLOOR_CHARS,
  PER_CALL_MAX_CHARS,
  RESULT_BUDGET_CEILING_CHARS,
  RESULT_BUDGET_FLOOR_CHARS,
  resultBudgetNumbers,
  TOOL_TIME_BUDGET_MS,
  type TurnSpend,
} from './turn-budget.ts'

const M = 32_768

// The plan's table: a fresh chat (about 3k estimator tokens and a 6k bound:
// system, status, four vendors' definitions, the question) and a long one,
// with history at 85% of the node's input cap (the bound reads about 2.1×
// the estimate for prose). Against a pre-9.11 node, which refuses past the cap.
function long(window: number) {
  const bound = Math.floor(0.85 * (window - M))
  return { estTokens: Math.round(bound / 2.1), boundTokens: bound, defersFit: false }
}
const FRESH = { estTokens: 3_000, boundTokens: 6_000, defersFit: false }

describe('the result budget formula', () => {
  it.each([
    ['128K fresh', 128_000, FRESH, 110_678],
    ['200K fresh', 200_000, FRESH, 197_078],
    ['1M fresh (ceiling)', 1_000_000, FRESH, RESULT_BUDGET_CEILING_CHARS],
    ['128K long (the bound binds)', 128_000, long(128_000), 23_308],
    ['200K long (the bound binds)', 200_000, long(200_000), 43_880],
    ['1M long (the bound binds)', 1_000_000, long(1_000_000), 272_451],
  ])('%s', (_name, window, size, chars) => {
    const n = resultBudgetNumbers({ contextWindow: window, maxOutputTokens: M, ...size })
    expect(effectiveBudgetChars(n)).toBe(chars)
  })

  it('is 30% of the free context, clamped to the floor and the ceiling', () => {
    const at = (window: number) =>
      resultBudgetNumbers({ contextWindow: window, maxOutputTokens: M, ...FRESH }).turnChars
    expect(at(128_000)).toBe(Math.floor(0.3 * (128_000 - 3_000 - M) * 4))
    // A small window still gets the floor as its turn budget …
    expect(at(64_000)).toBe(RESULT_BUDGET_FLOOR_CHARS)
    // … and a huge one no more than the ceiling.
    expect(at(2_000_000)).toBe(RESULT_BUDGET_CEILING_CHARS)
  })

  it('shrinks below the floor rather than overflow when the context is nearly full', () => {
    // 64K: the floor is the turn budget, but the node's cap leaves less.
    const n = resultBudgetNumbers({ contextWindow: 64_000, maxOutputTokens: M, ...FRESH })
    expect(n.turnChars).toBe(RESULT_BUDGET_FLOOR_CHARS)
    expect(n.estRoomChars).toBe(0.5 * (64_000 - 3_000 - M) * 4)
    expect(effectiveBudgetChars(n)).toBe(
      Math.floor(((64_000 - M - 6_000 - BOUND_MARGIN_TOKENS) * 2) / BOUND_BYTES_PER_CHAR),
    )
    expect(effectiveBudgetChars(n)).toBeLessThan(RESULT_BUDGET_FLOOR_CHARS)
  })

  // Estimator "near compaction" (projected + max output at 80% of the window):
  // the body already measures past the node's cap, so nothing more may be read.
  it('allows nothing when the request is already past what the node accepts', () => {
    const est = 0.8 * 128_000 - M
    const n = resultBudgetNumbers({
      contextWindow: 128_000,
      maxOutputTokens: M,
      estTokens: est,
      boundTokens: Math.round(est * 2.1),
      defersFit: false,
    })
    expect(effectiveBudgetChars(n)).toBe(0)
  })

  it('with no declared window: the floor, bounded by the estimate at the catalog floor, no bound check', () => {
    const n = resultBudgetNumbers({ contextWindow: null, maxOutputTokens: M, ...FRESH })
    expect(n.turnChars).toBe(RESULT_BUDGET_FLOOR_CHARS)
    expect(n.boundRoomChars).toBe(Infinity)
    expect(n.estRoomChars).toBe(0.5 * (ASSUMED_CONTEXT_WINDOW - 3_000 - M) * 4)
    // A long chat shrinks it by the estimate, but never below today's turn.
    const at = (estTokens: number) =>
      effectiveBudgetChars(
        resultBudgetNumbers({
          contextWindow: null,
          maxOutputTokens: M,
          estTokens,
          boundTokens: 1,
          defersFit: false,
        }),
      )
    expect(at(60_000)).toBe(Math.floor(0.5 * (128_000 - 60_000 - M) * 4))
    expect(at(80_000)).toBe(TURN_READ_FLOOR_CHARS)
  })
})

// A body whose system text is `chars` long, with nothing else.
function body(chars: number): ResponseCreateParamsStreaming {
  return {
    model: 'm',
    stream: true,
    input: [{ role: 'system', content: 'x'.repeat(chars) }],
  } as unknown as ResponseCreateParamsStreaming
}
function sizes(b: ResponseCreateParamsStreaming) {
  return {
    estTokens:
      estimateProjectedTokens(b.input as Parameters<typeof estimateProjectedTokens>[0]) +
      Math.ceil(JSON.stringify(b.tools ?? []).length / 4),
    boundTokens: inputTokenBoundVersion(new TextEncoder().encode(JSON.stringify(b)), 1),
    defersFit: false,
  }
}

async function phase(
  window: number | null,
  b: ResponseCreateParamsStreaming,
  opts: { spend?: TurnSpend; round?: number; maxRounds?: number; defersFit?: boolean } = {},
) {
  const budget = createConnectorTurnBudget({
    contextWindow: window,
    maxOutputTokens: M,
    boundVersion: 1,
    defersFit: opts.defersFit ?? false,
    spend: opts.spend ?? null,
  })
  await budget.beginPhase(b, opts.round ?? 1, opts.maxRounds ?? 6)
  return budget
}

describe('a call’s allowance', () => {
  it('is the per-call ceiling while the budget is large', async () => {
    const b = await phase(1_000_000, body(1_000))
    expect(b.allowance()).toEqual({ ok: true, chars: PER_CALL_MAX_CHARS })
    expect(b.summary().bindingLimit).toBe('per-call')
  })

  it('shrinks as the budget is used, never below the per-call floor while budget remains', async () => {
    const b = await phase(128_000, body(1_000))
    const turn = b.summary().budgetChars!
    let used = 0
    while (turn - used > PER_CALL_MAX_CHARS) {
      b.record('r'.repeat(PER_CALL_MAX_CHARS))
      used += PER_CALL_MAX_CHARS
    }
    const left = turn - used
    expect(b.allowance()).toEqual({ ok: true, chars: Math.max(PER_CALL_FLOOR_CHARS, left) })
    // A sliver left: the floor still, not the sliver.
    b.record('r'.repeat(left - MIN_CALL_CHARS))
    expect(b.allowance()).toEqual({ ok: true, chars: PER_CALL_FLOOR_CHARS })
    // Under the minimum: refused, as the reading budget.
    b.record('r'.repeat(MIN_CALL_CHARS - 1 + 1))
    expect(b.allowance()).toEqual({ ok: false, reason: 'reading' })
    expect(decisionFor('reading')).toBe('budget')
  })

  it('never lets a phase pass what the node’s bound accepts', async () => {
    // A long chat on 128K: the bound leaves far less than the turn budget.
    const history = body(170_000)
    const n = resultBudgetNumbers({ contextWindow: 128_000, maxOutputTokens: M, ...sizes(history) })
    expect(n.boundRoomChars).toBeLessThan(n.estRoomChars)
    const b = await phase(128_000, history)
    const first = b.allowance()
    expect(first).toEqual({ ok: true, chars: Math.floor(n.boundRoomChars) })
    expect(b.summary().bindingLimit).toBe('bound')
    // Take every allowance in full until refused: the results, as the next
    // body carries them, never pass the bound's room.
    let bytes = 0
    for (let a = b.allowance(); a.ok; a = b.allowance()) {
      const sent = b.record('r"'.repeat(Math.ceil(a.chars / 2)).slice(0, a.chars))
      bytes += new TextEncoder().encode(JSON.stringify(sent)).length + 96
    }
    expect(b.allowance()).toEqual({ ok: false, reason: 'reading' })
    expect(bytes).toBeLessThanOrEqual(n.boundRoomChars * BOUND_BYTES_PER_CHAR)
  })

  it('cuts a result denser than its allowance assumed, so the bound still holds', async () => {
    const history = body(170_000)
    const n = resultBudgetNumbers({ contextWindow: 128_000, maxOutputTokens: M, ...sizes(history) })
    const b = await phase(128_000, history)
    const chars = Math.floor(n.boundRoomChars)
    // CJK: three bytes a character, where the allowance assumed about one.
    const sent = b.record('語'.repeat(chars))
    expect(sent.length).toBeLessThan(chars)
    expect(sent).toContain("[Output cut to fit this turn's reading budget")
    const bytes = new TextEncoder().encode(JSON.stringify(sent)).length
    expect(bytes).toBeLessThanOrEqual(n.boundRoomChars * BOUND_BYTES_PER_CHAR)
  })

  it('is recomputed each phase from the grown request', async () => {
    const b = createConnectorTurnBudget({
      contextWindow: 128_000,
      maxOutputTokens: M,
      boundVersion: 1,
      defersFit: false,
    })
    await b.beginPhase(body(1_000), 1, 6)
    const fresh = b.summary().budgetChars
    // The next phase's request carries 150k chars more: the turn budget stays
    // what it was, but the room left in the context now binds.
    await b.beginPhase(body(151_000), 2, 6)
    expect(b.summary().budgetChars).toBe(fresh)
    const n = resultBudgetNumbers({
      contextWindow: 128_000,
      maxOutputTokens: M,
      ...sizes(body(151_000)),
    })
    const a = b.allowance()
    expect(a).toEqual({
      ok: true,
      chars: Math.floor(Math.min(n.boundRoomChars, PER_CALL_MAX_CHARS)),
    })
  })
})

describe('calls', () => {
  it(`admits ${CONNECTOR_VENDOR_MAX_CALLS} a vendor and ${CONNECTOR_TURN_MAX_CALLS} a turn, counting a phase’s held slots`, async () => {
    const b = await phase(1_000_000, body(1_000))
    for (let i = 0; i < CONNECTOR_VENDOR_MAX_CALLS; i++) expect(b.admit('folder')).toBeNull()
    expect(b.admit('folder')).toBe('vendor-calls')
    for (let i = 0; i < CONNECTOR_TURN_MAX_CALLS - CONNECTOR_VENDOR_MAX_CALLS; i++) {
      expect(b.admit('notion')).toBeNull()
    }
    expect(b.admit('linear')).toBe('calls')
    expect(decisionFor('calls')).toBe('limit')
  })

  it('a declined call frees its slot', async () => {
    const b = await phase(1_000_000, body(1_000))
    for (let i = 0; i < CONNECTOR_VENDOR_MAX_CALLS; i++) b.admit('drive')
    expect(b.admit('drive')).toBe('vendor-calls')
    b.release('drive')
    expect(b.admit('drive')).toBeNull()
  })

  it('calls that ran count across phases; a slot held but never run does not', async () => {
    const b = await phase(1_000_000, body(1_000))
    for (let i = 0; i < CONNECTOR_VENDOR_MAX_CALLS - 1; i++) {
      b.admit('drive')
      expect(b.startCall('drive')).toBeNull()
    }
    b.admit('drive')
    await b.beginPhase(body(2_000), 2, 6)
    expect(b.admit('drive')).toBeNull()
    expect(b.startCall('drive')).toBeNull()
    expect(b.admit('drive')).toBe('vendor-calls')
    expect(b.available('drive')).toBe(false)
    expect(b.available('notion')).toBe(true)
  })

  it('a rate-limited vendor is refused and withdrawn for the rest of the turn', async () => {
    const b = await phase(1_000_000, body(1_000))
    b.markRateLimited('linear')
    expect(b.admit('linear')).toBe('rate-limited')
    expect(b.available('linear')).toBe(false)
    expect(b.available('notion')).toBe(true)
  })
})

describe('tool time', () => {
  it(`stops offering and refuses once ${TOOL_TIME_BUDGET_MS / 1000} s of vendor calls are spent`, async () => {
    const b = await phase(1_000_000, body(1_000))
    b.addToolMs(TOOL_TIME_BUDGET_MS - 1)
    expect(b.available('folder')).toBe(true)
    expect(b.allowance().ok).toBe(true)
    b.addToolMs(1)
    expect(b.available('folder')).toBe(false)
    expect(b.admit('folder')).toBe('time')
    expect(b.allowance()).toEqual({ ok: false, reason: 'time' })
  })
})

// A model priced at `inputUsdPer1m`, whose rounds cost `perToken` µUSDC per
// bound token plus a fixed output term.
function spendAt(
  spendable: bigint | null,
  opts: { inputUsdPer1m?: number; perToken?: number } = {},
) {
  const perToken = opts.perToken ?? 1
  const spend: TurnSpend = {
    spendable: async () => spendable,
    roundCost: (bound) => BigInt(Math.ceil(bound * perToken)) + 1_000n,
    inputMicroUsdcPerToken: () => opts.inputUsdPer1m ?? 0,
  }
  return spend
}

describe('the balance', () => {
  it('limits results to what the next round can carry and still be paid for', async () => {
    const b0 = body(1_000)
    const { boundTokens } = sizes(b0)
    // Room for 10,000 more bound tokens in the next round, and no more.
    const spendable = BigInt(boundTokens + 10_000) + 1_000n
    const b = await phase(1_000_000, b0, { spend: spendAt(spendable) })
    expect(b.allowance()).toEqual({
      ok: true,
      chars: Math.floor((10_000 * 2) / BOUND_BYTES_PER_CHAR),
    })
    expect(b.summary().bindingLimit).toBe('balance')
  })

  it('offers another lookup round only while the round after it can be paid too', async () => {
    const b0 = body(1_000)
    const { boundTokens } = sizes(b0)
    // Two rounds of this size and a floor-sized lookup more, just.
    const lookup = Math.ceil((PER_CALL_FLOOR_CHARS * BOUND_BYTES_PER_CHAR) / 2)
    const two = 2n * (BigInt(boundTokens) + 1_000n) + BigInt(lookup)
    const b = await phase(1_000_000, b0, { spend: spendAt(two) })
    expect(b.available('folder')).toBe(true)
    b.record('r')
    expect(b.available('folder')).toBe(false)
  })

  it('refuses every call when even an empty next round can’t be paid', async () => {
    const b = await phase(1_000_000, body(1_000), { spend: spendAt(0n) })
    expect(b.admit('folder')).toBe('balance')
    expect(decisionFor('balance')).toBe('limit')
  })

  it('fails open when the balance can’t be read', async () => {
    const b = await phase(1_000_000, body(1_000), { spend: spendAt(null) })
    expect(b.allowance()).toEqual({ ok: true, chars: PER_CALL_MAX_CHARS })
    expect(b.available('folder')).toBe(true)
  })
})

describe(`the spend cap ($${CONNECTOR_TURN_RESULT_SPEND_CAP_USD.toFixed(2)} of re-billed results a turn)`, () => {
  it('binds on a $15/M model, and its refusal is the reading budget', async () => {
    const b = await phase(1_000_000, body(1_000), {
      spend: spendAt(10_000_000_000n, { inputUsdPer1m: 15 }),
      round: 1,
      maxRounds: 6,
    })
    // 15 µUSDC a token ÷ 4 chars a token × 5 rounds left.
    const capChars = Math.floor(1_000_000 / ((15 / 4) * 5))
    let used = 0
    while (capChars - used > PER_CALL_MAX_CHARS) {
      const a = b.allowance()
      expect(a).toEqual({ ok: true, chars: PER_CALL_MAX_CHARS })
      b.record('r'.repeat(PER_CALL_MAX_CHARS))
      used += PER_CALL_MAX_CHARS
    }
    expect(b.allowance()).toEqual({ ok: true, chars: capChars - used })
    expect(b.summary().bindingLimit).toBe('spend')
    b.record('r'.repeat(capChars - used))
    expect(b.allowance()).toEqual({ ok: false, reason: 'spend' })
    expect(decisionFor('spend')).toBe('budget')
    expect(b.summary().projectedResultSpendMicroUsdc).toBe(Math.round(capChars * (15 / 4) * 5))
  })

  it('never binds on a flash model', async () => {
    const b = await phase(1_000_000, body(1_000), {
      spend: spendAt(10_000_000_000n, { inputUsdPer1m: 0.1 }),
    })
    // The whole 400k turn budget read, at 0.1 µUSDC a token over 5 rounds: 5 cents.
    for (let i = 0; i < 9; i++) b.record('r'.repeat(PER_CALL_MAX_CHARS))
    expect(b.allowance()).toEqual({ ok: true, chars: PER_CALL_MAX_CHARS })
    expect(b.summary().bindingLimit).toBe('per-call')
    expect(b.summary().projectedResultSpendMicroUsdc).toBe(Math.round(360_000 * (0.1 / 4) * 5))
  })
})

describe('fitToBytes', () => {
  it('keeps as much as fits, says so, and never splits a surrogate pair', () => {
    const text = '😀'.repeat(100)
    const out = fitToBytes(text, 200)
    expect(new TextEncoder().encode(JSON.stringify(out)).length).toBeLessThanOrEqual(200)
    expect(out).toContain('of 200 characters')
    const kept = out.slice(0, out.indexOf('\n\n'))
    expect(kept.length % 2).toBe(0)
  })
})

describe('the rest of the next body', () => {
  it('a rate limit met after admission stops a held slot too', async () => {
    const b = await phase(1_000_000, body(1_000))
    expect(b.admit('linear')).toBeNull()
    expect(b.admit('linear')).toBeNull()
    expect(b.startCall('linear')).toBeNull()
    b.markRateLimited('linear')
    expect(b.startCall('linear')).toBe('rate-limited')
    expect(b.summary().calls).toBe(1)
  })

  it('counts other texts against the bound, not the reading budget', async () => {
    const history = body(170_000)
    const b = await phase(128_000, history)
    const before = b.allowance()
    b.account('x'.repeat(4_000))
    const after = b.allowance()
    expect(before.ok && after.ok).toBe(true)
    if (before.ok && after.ok) {
      // The text's JSON bytes and its item's framing, in allowance characters.
      expect(
        Math.abs(before.chars - after.chars - (4_002 + 96) / BOUND_BYTES_PER_CHAR),
      ).toBeLessThanOrEqual(1)
    }
    expect(b.summary().resultChars).toBe(0)
  })

  it('holds room for an output still to come, and gives it back', async () => {
    const history = body(170_000)
    const b = await phase(128_000, history)
    const before = b.allowance()
    b.reserve(6_000)
    const held = b.allowance()
    b.reserve(-6_000)
    expect(b.allowance()).toEqual(before)
    expect(before.ok && held.ok).toBe(true)
    if (before.ok && held.ok) expect(before.chars - held.chars).toBeGreaterThanOrEqual(6_000)
  })
})

// Mutation round 1 found these unpinned: the budget as a turn actually spends
// it, not just the formula's numbers.
describe('the budget a turn actually reads', () => {
  // 1.05 bytes a character once JSON-escaped: what the allowance assumes.
  const dense = (chars: number) =>
    `${'a'.repeat(19)}"`.repeat(Math.ceil(chars / 20)).slice(0, chars)
  async function readAll(window: number | null, b: ResponseCreateParamsStreaming) {
    const budget = await phase(window, b)
    let total = 0
    for (let a = budget.allowance(); a.ok; a = budget.allowance()) {
      total += budget.record(dense(a.chars)).length
    }
    return total
  }

  it.each([
    ['128K, a short chat', 128_000, 4_000],
    ['200K, a short chat', 200_000, 4_000],
    ['1M, a short chat', 1_000_000, 4_000],
    ['128K, a long chat', 128_000, 150_000],
    ['200K, a long chat', 200_000, 270_000],
  ])(
    '%s: what the formula says, less framing, never more than a floor over',
    async (_n, window, chars) => {
      const b = body(chars)
      const expected = effectiveBudgetChars(
        resultBudgetNumbers({ contextWindow: window, maxOutputTokens: M, ...sizes(b) }),
      )
      const total = await readAll(window, b)
      expect(total).toBeGreaterThan(expected - 3 * MIN_CALL_CHARS)
      expect(total).toBeLessThanOrEqual(expected + PER_CALL_FLOOR_CHARS)
    },
  )

  it('with no declared window, a long chat still reads today’s turn, and no more', async () => {
    const b = body(320_000)
    const n = resultBudgetNumbers({ contextWindow: null, maxOutputTokens: M, ...sizes(b) })
    expect(n.estRoomChars).toBeLessThan(TURN_READ_FLOOR_CHARS)
    const budget = await phase(null, b)
    let total = 0
    for (let a = budget.allowance(); a.ok; a = budget.allowance()) {
      total += budget.record('r'.repeat(a.chars)).length
    }
    expect(total).toBe(TURN_READ_FLOOR_CHARS)
    expect(budget.allowance()).toEqual({ ok: false, reason: 'reading' })
  })

  it('counts what it recorded, after any cut', async () => {
    const history = body(170_000)
    const b = await phase(128_000, history)
    const sent = b.record('語'.repeat(20_000))
    expect(b.summary().resultChars).toBe(sent.length)
  })

  it('a result is charged its bytes and its item’s framing', async () => {
    const b = await phase(128_000, body(170_000))
    const before = b.allowance()
    b.record('r'.repeat(1_000))
    const after = b.allowance()
    if (!before.ok || !after.ok) throw new Error('expected room')
    expect(
      Math.abs(before.chars - after.chars - (1_002 + 96) / BOUND_BYTES_PER_CHAR),
    ).toBeLessThanOrEqual(1)
  })

  it('a hold is its characters plus the item’s framing, and a cut respects it', async () => {
    const history = body(170_000)
    const n = resultBudgetNumbers({ contextWindow: 128_000, maxOutputTokens: M, ...sizes(history) })
    const b = await phase(128_000, history)
    const before = b.allowance()
    b.reserve(6_000)
    const held = b.allowance()
    if (!before.ok || !held.ok) throw new Error('expected room')
    expect(
      Math.abs(before.chars - held.chars - (6_000 + 96 / BOUND_BYTES_PER_CHAR)),
    ).toBeLessThanOrEqual(1)
    const sent = b.record('語'.repeat(20_000))
    const bytes = new TextEncoder().encode(JSON.stringify(sent)).length + 96
    expect(bytes + 6_000 * BOUND_BYTES_PER_CHAR + 96).toBeLessThanOrEqual(
      n.boundRoomChars * BOUND_BYTES_PER_CHAR + 1,
    )
  })
})

describe('the balance, as results arrive', () => {
  it('shrinks with each result until the next round can’t carry more', async () => {
    const b0 = body(1_000)
    const { boundTokens } = sizes(b0)
    const spendable = BigInt(boundTokens + 10_000) + 1_000n
    const b = await phase(1_000_000, b0, { spend: spendAt(spendable) })
    const first = b.allowance()
    if (!first.ok) throw new Error('expected room')
    b.record('aaa"'.repeat(1_000))
    const second = b.allowance()
    if (!second.ok) throw new Error('expected room')
    expect(
      Math.abs(first.chars - second.chars - (5_002 + 96) / BOUND_BYTES_PER_CHAR),
    ).toBeLessThanOrEqual(1)
    b.record('aaa"'.repeat(Math.floor(second.chars / 4)))
    expect(b.allowance()).toEqual({ ok: false, reason: 'balance' })
  })

  it('with no declared window, a readable balance still allows reading', async () => {
    const b = await phase(null, body(1_000), { spend: spendAt(10_000_000_000n) })
    expect(b.allowance()).toEqual({ ok: true, chars: PER_CALL_MAX_CHARS })
    expect(b.admit('folder')).toBeNull()
  })

  it('offers no further lookup round when only one more round can be paid', async () => {
    const b0 = body(1_000)
    const { boundTokens } = sizes(b0)
    const b = await phase(1_000_000, b0, { spend: spendAt(BigInt(boundTokens) + 1_000n) })
    expect(b.available('folder')).toBe(false)
    expect(b.allowance()).toEqual({ ok: false, reason: 'balance' })
  })

  it('offers another lookup round while the results leave two rounds payable', async () => {
    const b0 = body(1_000)
    const { boundTokens } = sizes(b0)
    const lookup = Math.ceil((PER_CALL_FLOOR_CHARS * BOUND_BYTES_PER_CHAR) / 2)
    const k = 3_000
    // Two rounds of this size plus k tokens, and a floor lookup more.
    const two = 2n * (BigInt(boundTokens + k) + 1_000n) + BigInt(lookup)
    const b = await phase(1_000_000, b0, { spend: spendAt(two) })
    // 2k bytes of room: under it, still offered; past it, not.
    b.record('r'.repeat(2 * k - 96 - 2 - 10))
    expect(b.available('folder')).toBe(true)
    b.record('r'.repeat(20))
    expect(b.available('folder')).toBe(false)
  })
})

describe('the turn’s last admitted call', () => {
  it(`all ${CONNECTOR_TURN_MAX_CALLS} admitted calls run`, async () => {
    const b = await phase(1_000_000, body(1_000))
    for (let i = 0; i < CONNECTOR_VENDOR_MAX_CALLS; i++) expect(b.admit('folder')).toBeNull()
    for (let i = 0; i < CONNECTOR_VENDOR_MAX_CALLS; i++) expect(b.admit('notion')).toBeNull()
    for (let i = 0; i < CONNECTOR_VENDOR_MAX_CALLS; i++) {
      expect(b.startCall('folder')).toBeNull()
      expect(b.startCall('notion')).toBeNull()
    }
    expect(b.summary().calls).toBe(CONNECTOR_TURN_MAX_CALLS)
  })
})

// Mutation round 2: the budget's own numbers, and edges it must keep.
describe('the budget’s numbers', () => {
  it('are the ones decided', () => {
    expect(RESULT_BUDGET_FLOOR_CHARS).toBe(100_000)
    expect(RESULT_BUDGET_CEILING_CHARS).toBe(400_000)
    expect(PER_CALL_MAX_CHARS).toBe(40_000)
    expect(PER_CALL_FLOOR_CHARS).toBe(12_000)
    expect(MIN_CALL_CHARS).toBe(2_000)
    expect(TOOL_TIME_BUDGET_MS).toBe(180_000)
    expect(CONNECTOR_TURN_MAX_CALLS).toBe(16)
    expect(CONNECTOR_VENDOR_MAX_CALLS).toBe(8)
    expect(CONNECTOR_TURN_RESULT_SPEND_CAP_USD).toBe(1)
    expect(ASSUMED_CONTEXT_WINDOW).toBe(128_000)
  })

  it('a window of 0 is no declared window', () => {
    const args = { maxOutputTokens: M, ...FRESH }
    expect(resultBudgetNumbers({ contextWindow: 0, ...args })).toEqual(
      resultBudgetNumbers({ contextWindow: null, ...args }),
    )
  })

  it('an overfull context leaves no room, never negative room', () => {
    const n = resultBudgetNumbers({
      contextWindow: 128_000,
      maxOutputTokens: M,
      estTokens: 200_000,
      boundTokens: 400_000,
      defersFit: false,
    })
    expect(n.estRoomChars).toBe(0)
    expect(n.boundRoomChars).toBe(0)
  })

  it('refuses at one character under the minimum, not at it', async () => {
    const b = await phase(1_000_000, body(1_000))
    const turn = b.summary().budgetChars!
    b.record('r'.repeat(turn - MIN_CALL_CHARS))
    expect(b.allowance().ok).toBe(true)
    b.record('r')
    expect(b.allowance()).toEqual({ ok: false, reason: 'reading' })
  })

  it('time runs out at the budget, not a millisecond before', async () => {
    const b = await phase(1_000_000, body(1_000))
    b.addToolMs(TOOL_TIME_BUDGET_MS - 1)
    expect(b.admit('folder')).toBeNull()
    b.addToolMs(1)
    expect(b.admit('folder')).toBe('time')
  })

  it('counts every refusal, at admission or at the call', async () => {
    const b = await phase(1_000_000, body(1_000))
    b.admit('linear')
    b.markRateLimited('linear')
    expect(b.startCall('linear')).toBe('rate-limited')
    for (let i = 0; i < CONNECTOR_VENDOR_MAX_CALLS; i++) b.startCall('drive')
    expect(b.startCall('drive')).toBe('vendor-calls')
    expect(b.summary().refused).toEqual({ 'rate-limited': 1, 'vendor-calls': 1 })
  })

  it('a call run outside the loop still counts the phase’s held slots', async () => {
    const b = await phase(1_000_000, body(1_000))
    for (let i = 0; i < CONNECTOR_VENDOR_MAX_CALLS; i++) b.admit('folder')
    for (let i = 0; i < CONNECTOR_VENDOR_MAX_CALLS; i++) b.admit('notion')
    expect(b.startCall('linear')).toBe('calls')
  })

  it('an unreadable balance, even a failing one, never binds', async () => {
    const failing: TurnSpend = {
      spendable: () => Promise.reject(new Error('algod down')),
      roundCost: () => 1n,
      inputMicroUsdcPerToken: () => 0,
    }
    const b = await phase(1_000_000, body(1_000), { spend: failing })
    expect(b.allowance()).toEqual({ ok: true, chars: PER_CALL_MAX_CHARS })
  })

  it('holds and frees without drifting, and a hold can end another lookup round', async () => {
    const b0 = body(1_000)
    const { boundTokens } = sizes(b0)
    const lookup = Math.ceil((PER_CALL_FLOOR_CHARS * BOUND_BYTES_PER_CHAR) / 2)
    const k = 3_000
    const two = 2n * (BigInt(boundTokens + k) + 1_000n) + BigInt(lookup)
    const b = await phase(1_000_000, b0, { spend: spendAt(two) })
    const fresh = b.allowance()
    b.reserve(1_000)
    b.reserve(-1_000)
    expect(b.allowance()).toEqual(fresh)
    // Over-freeing never makes room that isn't there.
    b.reserve(-5_000)
    expect(b.allowance()).toEqual(fresh)
    b.reserve(6_000)
    expect(b.available('folder')).toBe(false)
  })

  it('a next round that can be paid, when the one after can’t, offers no more lookups', async () => {
    const b0 = body(1_000)
    const { boundTokens } = sizes(b0)
    const b = await phase(1_000_000, b0, { spend: spendAt(BigInt(boundTokens) + 6_000n) })
    expect(b.allowance().ok).toBe(true)
    expect(b.available('folder')).toBe(false)
  })

  it('prices the spend cap at the rate for this request’s size', async () => {
    const tiered: TurnSpend = {
      spendable: async () => 10_000_000_000n,
      roundCost: () => 1n,
      inputMicroUsdcPerToken: (bound) => (bound > 0 ? 15 : 1),
    }
    const b = await phase(1_000_000, body(1_000), { spend: tiered, round: 1, maxRounds: 6 })
    b.record('r'.repeat(4_000))
    expect(b.summary().projectedResultSpendMicroUsdc).toBe(Math.round(4_000 * (15 / 4) * 5))
  })

  it('records outside any phase without trouble, spend or not', () => {
    const b = createConnectorTurnBudget({
      contextWindow: 128_000,
      maxOutputTokens: M,
      boundVersion: 1,
      defersFit: false,
      spend: spendAt(1n),
    })
    expect(b.record('x')).toBe('x')
    expect(b.summary().resultChars).toBe(1)
  })
})

// Ruling (a): today's turn is the floor wherever the node's limit takes it,
// and the exact byte check still holds when text is denser than assumed.
describe('the floor and the exact check', () => {
  // The ruling's table: history at 70% of the node's limit on 128K still
  // reads today's turn (about 51k with these margins, 39k with the old ones).
  it('a late chat on 128K still reads today’s 48k', async () => {
    const b = body(Math.floor(0.7 * (128_000 - M) * 2 - 200))
    const n = resultBudgetNumbers({ contextWindow: 128_000, maxOutputTokens: M, ...sizes(b) })
    expect(n.boundRoomChars).toBeGreaterThan(TURN_READ_FLOOR_CHARS)
    const budget = await phase(128_000, b)
    let total = 0
    for (let a = budget.allowance(); a.ok; a = budget.allowance()) {
      total += budget.record('r'.repeat(a.chars)).length
    }
    expect(total).toBeGreaterThanOrEqual(TURN_READ_FLOOR_CHARS)
  })

  it('never lets the floor pass the node’s limit', async () => {
    const history = body(170_000)
    const n = resultBudgetNumbers({ contextWindow: 128_000, maxOutputTokens: M, ...sizes(history) })
    expect(n.boundRoomChars).toBeLessThan(TURN_READ_FLOOR_CHARS)
    const budget = await phase(128_000, history)
    expect(budget.allowance()).toEqual({ ok: true, chars: Math.floor(n.boundRoomChars) })
  })

  // JSON escaping doubles a newline or a quote: twice the bytes the allowance assumed.
  it.each([
    ['newline', '\n'],
    ['quote', '"'],
    ['short-line', 'ab\n'],
  ])('cuts a %s-dense result to fit the node’s limit', async (_name, unit) => {
    const history = body(170_000)
    const n = resultBudgetNumbers({ contextWindow: 128_000, maxOutputTokens: M, ...sizes(history) })
    const budget = await phase(128_000, history)
    const a = budget.allowance()
    if (!a.ok) throw new Error('expected room')
    const sent = budget.record(unit.repeat(Math.ceil(a.chars / unit.length)).slice(0, a.chars))
    expect(sent).toContain("[Output cut to fit this turn's reading budget")
    const bytes = new TextEncoder().encode(JSON.stringify(sent)).length + 96
    expect(bytes).toBeLessThanOrEqual(n.boundRoomChars * BOUND_BYTES_PER_CHAR)
  })
})

// A 9.11 node forwards a body up to CEILING_FORWARD_FACTOR × its input ceiling
// and leaves fit to the upstream, so the bound stops binding where it used to.
describe('a node that defers fit to its upstream', () => {
  const CEIL = 128_000 - M

  it('accepts a bound up to three times the input ceiling', () => {
    expect(boundLimitTokens(128_000, M, false)).toBe(CEIL)
    expect(boundLimitTokens(128_000, M, true)).toBe(3 * CEIL)
    // No input room at all is none at any factor.
    expect(boundLimitTokens(M, M, true)).toBe(0)
    expect(boundLimitTokens(M - 1, M, true)).toBe(0)
  })

  it('a long chat on 128K is sized by the estimator, not the bound', () => {
    const size = { ...long(128_000), defersFit: true }
    const n = resultBudgetNumbers({ contextWindow: 128_000, maxOutputTokens: M, ...size })
    expect(n.boundRoomChars).toBe(
      ((3 * CEIL - size.boundTokens - BOUND_MARGIN_TOKENS) * 2) / BOUND_BYTES_PER_CHAR,
    )
    expect(effectiveBudgetChars(n)).toBe(RESULT_BUDGET_FLOOR_CHARS)
  })

  it('still leaves no room once the bound reaches the forward cap', () => {
    const at = (boundTokens: number) =>
      resultBudgetNumbers({
        contextWindow: 128_000,
        maxOutputTokens: M,
        estTokens: 1_000,
        boundTokens,
        defersFit: true,
      }).boundRoomChars
    expect(at(3 * CEIL - BOUND_MARGIN_TOKENS - 1)).toBe(2 / BOUND_BYTES_PER_CHAR)
    expect(at(3 * CEIL - BOUND_MARGIN_TOKENS)).toBe(0)
    expect(at(3 * CEIL)).toBe(0)
  })

  // A body whose bound is 1.2× the ceiling: an old node refuses it, a new one
  // forwards it, and the estimator still has room.
  const past = () => body(Math.floor(2.4 * CEIL))

  it('reads past the old ceiling only on a deferring node', async () => {
    expect(sizes(past()).boundTokens).toBeGreaterThan(CEIL)
    expect((await phase(128_000, past())).allowance()).toEqual({ ok: false, reason: 'reading' })
    expect((await phase(128_000, past(), { defersFit: true })).allowance()).toEqual({
      ok: true,
      chars: PER_CALL_MAX_CHARS,
    })
  })

  it('sizes what the next round can afford against the same limit', async () => {
    const spend = spendAt(10_000_000_000n)
    expect((await phase(128_000, past(), { spend, defersFit: true })).allowance()).toEqual({
      ok: true,
      chars: PER_CALL_MAX_CHARS,
    })
  })

  // 85k estimator tokens on 128K: the bound is well inside three times the
  // ceiling, but the estimator leaves about 20k characters. The read floor
  // would read 48k and carry the next round over the window.
  it('reads no further than the estimator allows: no read floor', async () => {
    const b = body(340_000)
    const n = resultBudgetNumbers({
      contextWindow: 128_000,
      maxOutputTokens: M,
      ...sizes(b),
      defersFit: true,
    })
    expect(n.readFloorChars).toBe(0)
    expect(n.estRoomChars).toBeLessThan(TURN_READ_FLOOR_CHARS)
    expect(n.boundRoomChars).toBeGreaterThan(TURN_READ_FLOOR_CHARS)
    expect(effectiveBudgetChars(n)).toBe(Math.floor(n.estRoomChars))
    const budget = await phase(128_000, b, { defersFit: true })
    let total = 0
    for (let a = budget.allowance(); a.ok; a = budget.allowance()) {
      total += budget.record('r'.repeat(a.chars)).length
    }
    expect(total).toBeGreaterThan(0)
    expect(total).toBeLessThanOrEqual(n.estRoomChars)
  })

  it('keeps the read floor when no window is declared', () => {
    const n = resultBudgetNumbers({
      contextWindow: null,
      maxOutputTokens: M,
      estTokens: 80_000,
      boundTokens: 1,
      defersFit: true,
    })
    expect(n.readFloorChars).toBe(TURN_READ_FLOOR_CHARS)
    expect(effectiveBudgetChars(n)).toBe(TURN_READ_FLOOR_CHARS)
  })
})
