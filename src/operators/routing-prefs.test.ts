import { beforeEach, describe, expect, it } from 'vitest'

import { SORT_LATENCY, SORT_PRICE, SORT_THROUGHPUT } from '@txnlab/zs-proto/selection'

import {
  ALLOW_STAGING_STORAGE_KEY,
  UNIFY_EQUIVALENT_MODELS_STORAGE_KEY,
  FAVORITE_OPERATORS_STORAGE_KEY,
  favoriteOperatorRefs,
  favoriteSelectionConstraints,
  getAllowStaging,
  getUnifyEquivalentModels,
  getFavoriteOperators,
  getOnlyFavorites,
  getRoutingSort,
  setAllowStaging,
  setUnifyEquivalentModels,
  setFavoriteOperators,
  setOnlyFavorites,
  setRoutingSort,
  toggleFavoriteOperator,
} from './routing-prefs.ts'

beforeEach(() => {
  localStorage.clear()
})

describe('routing sort', () => {
  it('defaults to Balanced (empty string)', () => {
    expect(getRoutingSort()).toBe('')
  })

  it('round-trips the named axes', () => {
    setRoutingSort(SORT_PRICE)
    expect(getRoutingSort()).toBe(SORT_PRICE)
    setRoutingSort(SORT_LATENCY)
    expect(getRoutingSort()).toBe(SORT_LATENCY)
    setRoutingSort(SORT_THROUGHPUT)
    expect(getRoutingSort()).toBe(SORT_THROUGHPUT)
  })

  it('round-trips Balanced back to empty string', () => {
    setRoutingSort(SORT_PRICE)
    setRoutingSort('')
    expect(getRoutingSort()).toBe('')
  })

  it('falls back to Balanced for a garbage stored value', () => {
    localStorage.setItem('hayai:routingSort', 'nonsense')
    expect(getRoutingSort()).toBe('')
  })
})

describe('favorite operators', () => {
  it('defaults to an empty set', () => {
    expect(getFavoriteOperators().size).toBe(0)
  })

  it('round-trips a set of bigint operator ids', () => {
    setFavoriteOperators(new Set([1n, 42n, 7n]))
    const got = getFavoriteOperators()
    expect([...got].sort((a, b) => (a < b ? -1 : 1))).toEqual([1n, 7n, 42n])
  })

  it('serializes as a JSON array of base-10 id strings', () => {
    setFavoriteOperators(new Set([3n, 10n]))
    const raw = localStorage.getItem(FAVORITE_OPERATORS_STORAGE_KEY)
    expect(raw).not.toBeNull()
    expect(JSON.parse(raw as string)).toEqual(['3', '10'])
  })

  it('toggle adds then removes an operator', () => {
    toggleFavoriteOperator(5n)
    expect(getFavoriteOperators().has(5n)).toBe(true)
    toggleFavoriteOperator(5n)
    expect(getFavoriteOperators().has(5n)).toBe(false)
  })

  it('falls back to an empty set for a malformed blob', () => {
    localStorage.setItem(FAVORITE_OPERATORS_STORAGE_KEY, '{not json')
    expect(getFavoriteOperators().size).toBe(0)
  })

  it('skips non-numeric entries rather than dropping the whole set', () => {
    localStorage.setItem(FAVORITE_OPERATORS_STORAGE_KEY, JSON.stringify(['1', 'abc', '2']))
    const got = getFavoriteOperators()
    expect([...got].sort((a, b) => (a < b ? -1 : 1))).toEqual([1n, 2n])
  })
})

describe('only-favorites toggle', () => {
  it('defaults to off', () => {
    expect(getOnlyFavorites()).toBe(false)
  })

  it('round-trips true / false', () => {
    setOnlyFavorites(true)
    expect(getOnlyFavorites()).toBe(true)
    setOnlyFavorites(false)
    expect(getOnlyFavorites()).toBe(false)
  })
})

describe('allow-staging toggle', () => {
  it('defaults to off', () => {
    expect(getAllowStaging()).toBe(false)
  })

  it('round-trips true / false', () => {
    setAllowStaging(true)
    expect(getAllowStaging()).toBe(true)
    expect(localStorage.getItem(ALLOW_STAGING_STORAGE_KEY)).toBe('1')
    setAllowStaging(false)
    expect(getAllowStaging()).toBe(false)
  })
})

describe('unify-equivalent-models toggle', () => {
  it('defaults to ON when unset, so duplicate spellings collapse out of the box', () => {
    expect(localStorage.getItem(UNIFY_EQUIVALENT_MODELS_STORAGE_KEY)).toBeNull()
    expect(getUnifyEquivalentModels()).toBe(true)
  })

  it('keeps an existing explicit opt-out off (absent-reads-on must not flip it)', () => {
    localStorage.setItem(UNIFY_EQUIVALENT_MODELS_STORAGE_KEY, '0')
    expect(getUnifyEquivalentModels()).toBe(false)
  })

  it('round-trips true / false', () => {
    setUnifyEquivalentModels(true)
    expect(getUnifyEquivalentModels()).toBe(true)
    expect(localStorage.getItem(UNIFY_EQUIVALENT_MODELS_STORAGE_KEY)).toBe('1')
    setUnifyEquivalentModels(false)
    expect(getUnifyEquivalentModels()).toBe(false)
    expect(localStorage.getItem(UNIFY_EQUIVALENT_MODELS_STORAGE_KEY)).toBe('0')
  })
})

describe('favoriteOperatorRefs', () => {
  it('maps bigint ids to operator-level (match_all_nodes) refs', () => {
    const refs = favoriteOperatorRefs([4n, 9n])
    expect(refs).toEqual([
      { operator_id: 4, node_id: 0, match_all_nodes: true },
      { operator_id: 9, node_id: 0, match_all_nodes: true },
    ])
  })

  it('returns an empty array for no favorites', () => {
    expect(favoriteOperatorRefs([])).toEqual([])
  })
})

describe('favoriteSelectionConstraints', () => {
  const refs = favoriteOperatorRefs([1n, 2n])

  it('is empty (no-op) when there are no favorites', () => {
    expect(favoriteSelectionConstraints([], true)).toEqual({})
    expect(favoriteSelectionConstraints([], false)).toEqual({})
  })

  it('emits an `only` allowlist when onlyFavorites is on', () => {
    expect(favoriteSelectionConstraints(refs, true)).toEqual({
      only: refs,
      allow_fallbacks: true,
    })
  })

  it('emits an `order` preference (with fallbacks) when onlyFavorites is off', () => {
    expect(favoriteSelectionConstraints(refs, false)).toEqual({
      order: refs,
      allow_fallbacks: true,
    })
  })
})
