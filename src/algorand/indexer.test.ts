import { beforeEach, describe, expect, it, vi } from 'vitest'

import { resetAlgodClient } from './algod'
import { __resetIndexerClientForTests, getIndexerClient, resolveIndexerConfig } from './indexer'

beforeEach(() => {
  // The indexer resolver reads the network through resolveAlgodConfig(), whose
  // own cache must be cleared too or a stale network leaks between cases.
  resetAlgodClient()
  __resetIndexerClientForTests()
  vi.unstubAllEnvs()
})

describe('resolveIndexerConfig', () => {
  it('defaults to mainnet when no env is set', () => {
    // A local `.env` is loaded into import.meta.env during the test run, so
    // stub the relevant keys to undefined to exercise the no-env path.
    vi.stubEnv('VITE_ALGOD_NETWORK', undefined)
    vi.stubEnv('VITE_INDEXER_ENDPOINT', undefined)
    vi.stubEnv('VITE_INDEXER_TOKEN', undefined)
    expect(resolveIndexerConfig()).toEqual({
      network: 'mainnet',
      endpoint: 'https://mainnet-idx.4160.nodely.dev',
      token: '',
    })
  })

  it('resolves the localnet preset', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    vi.stubEnv('VITE_INDEXER_ENDPOINT', undefined)
    vi.stubEnv('VITE_INDEXER_TOKEN', undefined)
    expect(resolveIndexerConfig()).toEqual({
      network: 'localnet',
      endpoint: 'http://localhost:8980',
      token: 'a'.repeat(64),
    })
  })

  it('resolves the mainnet preset', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_INDEXER_ENDPOINT', undefined)
    vi.stubEnv('VITE_INDEXER_TOKEN', undefined)
    expect(resolveIndexerConfig()).toEqual({
      network: 'mainnet',
      endpoint: 'https://mainnet-idx.4160.nodely.dev',
      token: '',
    })
  })

  it('endpoint override wins over the preset and trailing slashes are stripped', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_INDEXER_ENDPOINT', 'https://my-private-indexer.example///')
    const cfg = resolveIndexerConfig()
    expect(cfg.endpoint).toBe('https://my-private-indexer.example')
    expect(cfg.network).toBe('mainnet')
  })

  it('token override wins over the preset', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    vi.stubEnv('VITE_INDEXER_TOKEN', 'my-secret')
    expect(resolveIndexerConfig().token).toBe('my-secret')
  })

  it('tracks the algod network rather than resolving its own', () => {
    // The whole point of deriving `network` from resolveAlgodConfig(): the
    // indexer can never end up pointed at a different chain than algod.
    vi.stubEnv('VITE_ALGOD_NETWORK', 'MainNet')
    vi.stubEnv('VITE_INDEXER_ENDPOINT', undefined)
    expect(resolveIndexerConfig().endpoint).toBe('https://mainnet-idx.4160.nodely.dev')
  })
})

// Issue one real request through the constructed client against a stubbed
// global fetch, and return the URL it actually dialed. Asserting on the wire
// URL (rather than on the client's internals) is what makes the port cases
// below meaningful — a test that mocks the client away can't see them.
async function dialedUrl(): Promise<string> {
  let dialed = ''
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    dialed = String(input)
    return new Response(JSON.stringify({ accounts: [], 'current-round': 1 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  try {
    await getIndexerClient().searchAccounts().applicationID(1n).do()
    return dialed
  } finally {
    vi.unstubAllGlobals()
  }
}

describe('getIndexerClient', () => {
  it('returns the same instance across calls', () => {
    expect(getIndexerClient()).toBe(getIndexerClient())
  })

  it('rebuilds the client after __resetIndexerClientForTests', () => {
    const before = getIndexerClient()
    __resetIndexerClientForTests()
    expect(getIndexerClient()).not.toBe(before)
  })

  it('dials the endpoint without injecting a port', async () => {
    // Regression: algosdk's Indexer constructor defaults `port` to 8080 (unlike
    // Algodv2, which defaults to ''), so constructing it with just
    // (token, endpoint) silently rewrites https://…nodely.dev into
    // https://…nodely.dev:8080 and every request fails with
    // ERR_SSL_PROTOCOL_ERROR. Only an assertion on the real outbound URL catches
    // this — a test that mocks the client cannot. Its twin below covers the
    // opposite failure: a hardcoded '' clearing a port the endpoint carried.
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_INDEXER_ENDPOINT', undefined)

    const url = new URL(await dialedUrl())
    expect(url.origin).toBe('https://mainnet-idx.4160.nodely.dev')
    expect(url.port).toBe('')
    expect(url.pathname).toBe('/v2/accounts')
  })

  it('preserves a port carried by the endpoint itself (localnet)', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    vi.stubEnv('VITE_INDEXER_ENDPOINT', undefined)

    expect(new URL(await dialedUrl()).origin).toBe('http://localhost:8980')
  })
})
