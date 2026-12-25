import { MAX_GRANT_OPERATORS } from '@txnlab/zs-proto/grant'
import { describe, expect, it } from 'vitest'

import { fakeOperator, type FakeOperatorInit } from '../test/fake-discovery'
import {
  choiceNote,
  initialPick,
  operatorChoices,
  pickProblem,
  pickProblemCopy,
  type ChoiceInputs,
  type OperatorChoice,
} from './operator-choice'

const NOW = 1_700_000_000_000
// A model a grant can pay for has a price.
const PAID = { inputUsdPer1m: 1, outputUsdPer1m: 2, contextWindow: 100_000 }
const op = (id: number, over: Omit<FakeOperatorInit, 'id'> = {}, settled = 0) =>
  fakeOperator(
    {
      id,
      serves: { 'glm-5': PAID },
      metrics: { latencyEwmaMs: 0, tokensPerSecEwma: 0, ticketsSettled: settled },
      ...over,
    },
    NOW,
  )
const choices = (over: Partial<ChoiceInputs> = {}) =>
  operatorChoices({
    operators: [],
    models: [],
    favorites: new Set(),
    keep: [],
    allowStaging: false,
    nowMs: NOW,
    ...over,
  })
const ids = (list: readonly OperatorChoice[]) => list.map((c) => c.id)

describe('operatorChoices', () => {
  it('puts favorites first, then the ones paid for the most requests', () => {
    const operators = [op(1, {}, 5), op(2, {}, 50), op(3, {}, 1), op(4, {}, 9)]
    expect(ids(choices({ operators, favorites: new Set([3n, 1n]) }))).toEqual([1n, 3n, 2n, 4n])
  })

  it('counts an operator’s nodes together, and lists it once', () => {
    const operators = [op(1, { nodeId: 1 }, 5), op(2, {}, 8), op(1, { nodeId: 2 }, 5)]
    expect(ids(choices({ operators }))).toEqual([1n, 2n])
  })

  it('leaves out one with no node that answers, or none in production', () => {
    const operators = [
      op(1, { probed: true, reachable: false }),
      op(2, { staging: true }),
      op(3),
      op(4, { serves: {} }),
    ]
    expect(ids(choices({ operators }))).toEqual([3n])
    expect(ids(choices({ operators, allowStaging: true }))).toEqual([2n, 3n])
  })

  it('lists one with a node that answers beside one that does not', () => {
    const down = op(1, { nodeId: 1, probed: true, reachable: false })
    expect(ids(choices({ operators: [down, op(1, { nodeId: 2 })] }))).toEqual([1n])
  })

  it('keeps the ones it is told to, active or not', () => {
    const operators = [op(1), op(2, { probed: true, reachable: false, nfdAppId: 77 })]
    const list = choices({ operators, keep: [2n, 9n, 1n] })
    expect(list).toEqual([
      expect.objectContaining({ id: 1n, active: true }),
      expect.objectContaining({ id: 2n, active: false, nfdAppId: 77n }),
      { id: 9n, ownerAddr: '', nfdAppId: 0n, active: false, serves: true },
    ])
    expect(list[1].ownerAddr).toBe(operators[1].ownerAddr)
  })

  it('says which serve a model the app named', () => {
    const operators = [
      op(1, { serves: { 'glm-5': PAID } }),
      op(2, { serves: { other: PAID } }),
      op(3, { nodeId: 1, serves: { other: PAID } }),
      op(3, { nodeId: 2, serves: { 'glm-5': PAID } }),
      op(4, { nodeId: 1, serves: { 'glm-5': PAID } }),
      op(4, { nodeId: 2, serves: { other: PAID } }),
    ]
    const list = choices({ operators, models: ['glm-5', 'nowhere'], keep: [9n] })
    expect(list.map((c) => [c.id, c.serves])).toEqual([
      [1n, true],
      [2n, false],
      [3n, true],
      [4n, true],
      [9n, false],
    ])
    expect(choices({ operators }).every((c) => c.serves)).toBe(true)
  })

  // Operators serve one model under several ids, and the SDK routes to all of
  // them as one.
  it('takes another id of the same model as serving it', () => {
    const same = { ...PAID, canonicalId: 'zai/glm-5' }
    const operators = [
      op(1, { serves: { 'zai/glm-5': same } }),
      op(2, { serves: { 'glm-5-fp8': same } }),
      op(3, { serves: { 'glm-4': PAID } }),
    ]
    const list = choices({ operators, models: ['zai/glm-5'] })
    expect(list.map((c) => [c.id, c.serves])).toEqual([
      [1n, true],
      [2n, true],
      [3n, false],
    ])
  })

  it('takes no node’s word for that but one a grant can pay now', () => {
    const same = { ...PAID, canonicalId: 'zai/glm-5' }
    const both = { 'zai/glm-5': same, 'glm-5-fp8': same }
    const at = (reachable: boolean) =>
      choices({
        operators: [
          op(1, { serves: { 'zai/glm-5': same } }),
          op(2, { serves: { 'glm-5-fp8': PAID } }),
          op(3, { serves: both, probed: true, reachable }),
        ],
        models: ['zai/glm-5'],
      }).find((c) => c.id === 2n)?.serves
    expect(at(true)).toBe(true)
    expect(at(false)).toBe(false)
  })
})

const choice = (id: bigint, over: Partial<OperatorChoice> = {}): OperatorChoice => ({
  id,
  ownerAddr: 'OWNER',
  nfdAppId: 0n,
  active: true,
  serves: true,
  ...over,
})
const range = (n: number) => Array.from({ length: n }, (_, i) => BigInt(i + 1))
const NONE = new Set<bigint>()

describe('initialPick', () => {
  const list = [choice(1n), choice(2n), choice(3n, { active: false })]
  const pick = (favorites: bigint[], approved: bigint[] = [], from = list) => [
    ...initialPick(from, new Set(favorites), approved),
  ]

  it('is what the grant pays now, whatever the favorites are', () => {
    expect(pick([1n], [3n, 9n])).toEqual([3n, 9n])
    // As many as a grant can name: one left out would be taken off it.
    expect(pick([], range(8))).toEqual(range(8))
  })

  it('is the favorites that are active', () => {
    expect(pick([3n, 2n])).toEqual([2n])
  })

  // The user keeps favorites to say whom to pay: with none active, another
  // operator is theirs to choose.
  it('is none when there are favorites and none is active', () => {
    expect(pick([3n, 9n])).toEqual([])
  })

  it('is every active one with no favorites set', () => {
    expect(pick([])).toEqual([1n, 2n])
  })

  it('takes the ones that serve what the app needs first, up to what a grant can name', () => {
    expect(MAX_GRANT_OPERATORS).toBe(8)
    const many = range(10).map((id) => choice(id, { serves: id > 8n }))
    expect(pick([], [], many)).toEqual([9n, 10n, 1n, 2n, 3n, 4n, 5n, 6n])
    expect(pick(range(10), [], many)).toEqual(range(8))
  })

  it('takes the favorites in the user’s order, not the list’s', () => {
    const last = range(10).reverse()
    expect(
      pick(
        last,
        [],
        range(10).map((id) => choice(id)),
      ),
    ).toEqual(last.slice(0, 8))
  })
})

describe('pickProblem', () => {
  // The contract reads an empty list as any operator, one of the site's own
  // included.
  it('needs at least one', () => {
    expect(pickProblem([choice(1n)], NONE)).toBe('none')
  })

  it('takes eight and not nine', () => {
    const list = range(9).map((id) => choice(id))
    expect(pickProblem(list, new Set(range(8)))).toBeNull()
    expect(pickProblem(list, new Set(range(9)))).toBe('too-many')
  })

  it('needs one that serves what the app needs', () => {
    const list = [choice(1n, { serves: false }), choice(2n)]
    expect(pickProblem(list, new Set([1n]))).toBe('serves-none')
    expect(pickProblem(list, new Set([1n, 2n]))).toBeNull()
  })

  it.each([
    ['none', [], 'Pick at least one operator.'],
    ['too-many', [], 'Pick at most 8 operators.'],
    ['serves-none', ['a'], 'This app needs a. Pick an operator that serves it.'],
    ['serves-none', ['a', 'b'], 'This app needs a or b. Pick an operator that serves it.'],
    ['serves-none', ['a', 'b', 'c'], 'This app needs a, b or c. Pick an operator that serves it.'],
    [
      'serves-none',
      ['a', 'b', 'c', 'd', 'e'],
      'This app needs a, b, c or 2 more. Pick an operator that serves it.',
    ],
  ] as const)('words %s with models %j', (problem, models, copy) => {
    expect(pickProblemCopy(problem, models)).toBe(copy)
  })
})

describe('choiceNote', () => {
  it('says why one may not be the pick', () => {
    expect(choiceNote(choice(1n))).toBeNull()
    expect(choiceNote(choice(1n, { serves: false }))).toBe(
      'Doesn’t serve the models this app needs',
    )
    expect(choiceNote(choice(1n, { active: false, serves: false }))).toBe('Not active now')
  })
})
