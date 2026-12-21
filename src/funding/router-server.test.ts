// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { FREE_TIER_ROUTER_API_KEY } from './router-wire'

const m = vi.hoisted(() => ({ keys: [] as string[] }))

vi.mock('@txnlab/haystack-router', () => ({
  RouterClient: class {
    constructor(config: { apiKey: string }) {
      m.keys.push(config.apiKey)
    }
    newQuote = () => Promise.resolve({ quote: 1n, amount: 1n })
  },
}))

// The server function as its bare handler: no request, no serialization.
vi.mock('@tanstack/react-start', () => ({
  createServerFn: () => {
    const builder = { validator: () => builder, handler: (fn: unknown) => fn }
    return builder
  },
}))

beforeEach(() => {
  m.keys.length = 0
  // The module keeps its client, and so its key, for the process.
  vi.resetModules()
})

describe('the server router’s API key', () => {
  it.each([
    // .env.example ships the line blank, so a copied file sets ''.
    ['the free key when blank', '', FREE_TIER_ROUTER_API_KEY],
    ['the free key when unset', undefined, FREE_TIER_ROUTER_API_KEY],
    ['the deployment’s own when set', 'own-key', 'own-key'],
  ])('is %s', async (_name, set, used) => {
    vi.stubEnv('HAY_ROUTER_API_KEY', set)
    const { fetchSwapQuote } = await import('./router-server')
    await fetchSwapQuote({ data: { fromASAID: '0', toASAID: '31566704', amount: '1000000' } })
    expect(m.keys).toEqual([used])
  })
})
