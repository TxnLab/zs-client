import { beforeEach, describe, expect, it, vi } from 'vitest'

import { __resetEscrowAppIdCacheForTests } from './escrow-app-id'
import { fetchEscrowUserCount, resolveGqlEndpoint } from './user-count'

const TESTNET_GQL = 'https://testnet-gql.4160.nodely.io/T7V2OIJUI5AYF5IRTJ4S3B6QJI/gql/v0'
const MAINNET_GQL = 'https://mainnet-gql.4160.nodely.io/T7V2OIJUI5AYF5IRTJ4S3B6QJI/gql/v0'

beforeEach(() => {
  // A local `.env` is loaded into import.meta.env during the test run, so every
  // key this module reads is stubbed explicitly rather than inherited.
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  __resetEscrowAppIdCacheForTests()
  vi.stubEnv('VITE_ZS_GQL_ENDPOINT', undefined)
  vi.stubEnv('VITE_ZS_ESCROW_APP_ID', '3628061142')
})

describe('resolveGqlEndpoint', () => {
  it('defaults to the mainnet endpoint when no network is set', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', undefined)
    expect(resolveGqlEndpoint()).toBe(MAINNET_GQL)
  })

  it('resolves the testnet endpoint', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
    expect(resolveGqlEndpoint()).toBe(TESTNET_GQL)
  })

  it('resolves the mainnet endpoint', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    expect(resolveGqlEndpoint()).toBe(MAINNET_GQL)
  })

  it('tracks the algod network rather than resolving its own', () => {
    // Same invariant indexer.ts holds: the network is normalized by
    // resolveAlgodConfig(), so this can never point at a different chain.
    vi.stubEnv('VITE_ALGOD_NETWORK', 'MainNet')
    expect(resolveGqlEndpoint()).toBe(MAINNET_GQL)
  })

  it('throws on localnet, which has no GraphQL indexer', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    expect(() => resolveGqlEndpoint()).toThrow(/no GraphQL endpoint for localnet/)
  })

  it('endpoint override wins over the preset and trailing slashes are stripped', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_ZS_GQL_ENDPOINT', 'https://my-gql.example/tok/gql/v0///')
    expect(resolveGqlEndpoint()).toBe('https://my-gql.example/tok/gql/v0')
  })

  it('override makes localnet usable', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    vi.stubEnv('VITE_ZS_GQL_ENDPOINT', 'http://localhost:5000/gql/v0')
    expect(resolveGqlEndpoint()).toBe('http://localhost:5000/gql/v0')
  })
})

interface Dialed {
  url: string
  init: RequestInit
}

/** Stub global fetch with a fixed response, recording the request issued. */
function stubFetch(body: unknown, init: ResponseInit = { status: 200 }): Dialed {
  const dialed: Dialed = { url: '', init: {} }
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, requestInit: RequestInit) => {
    dialed.url = String(input)
    dialed.init = requestInit
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      headers: { 'content-type': 'application/json' },
      ...init,
    })
  })
  return dialed
}

/** The `{ data: { accountApps: { totalCount } } }` envelope the endpoint returns. */
function gqlCount(totalCount: number) {
  return { data: { accountApps: { totalCount } } }
}

describe('fetchEscrowUserCount', () => {
  it('halves the opt-in row count — two accountApps rows per user', async () => {
    stubFetch(gqlCount(144))
    await expect(fetchEscrowUserCount()).resolves.toBe(72)
  })

  it('floors an odd row count rather than overstating the population', async () => {
    stubFetch(gqlCount(145))
    await expect(fetchEscrowUserCount()).resolves.toBe(72)
  })

  it('returns a real 0 for an empty app', async () => {
    // Distinct from the failure path below: the caller renders 0 as "0" and a
    // rejection as an em-dash, so these must not collapse into each other.
    stubFetch(gqlCount(0))
    await expect(fetchEscrowUserCount()).resolves.toBe(0)
  })

  it('POSTs the parameterized query with the app id as a string variable', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    const dialed = stubFetch(gqlCount(144))

    await fetchEscrowUserCount()

    expect(dialed.url).toBe(MAINNET_GQL)
    expect(dialed.init.method).toBe('POST')
    const body = JSON.parse(String(dialed.init.body)) as {
      query: string
      variables: { appId: string }
    }
    // BigInt travels as a JSON string — the endpoint rejects `String!` for this
    // argument and JSON has no bigint, so the wire form is load-bearing.
    expect(body.variables).toEqual({ appId: '3628061142' })
    expect(body.query).toContain('$appId: BigInt!')
    expect(body.query).toContain('deleted: false')
  })

  it('throws on a non-2xx response', async () => {
    stubFetch('nope', { status: 502, statusText: 'Bad Gateway' })
    await expect(fetchEscrowUserCount()).rejects.toThrow(/502 Bad Gateway/)
  })

  it('throws when GraphQL reports errors on a 200', async () => {
    // GraphQL signals query-level failure with 200 + `errors`, so res.ok alone
    // would happily hand back a garbage count.
    stubFetch({ errors: [{ message: 'Unknown field "accountApps"' }] })
    await expect(fetchEscrowUserCount()).rejects.toThrow(/Unknown field "accountApps"/)
  })

  it('throws when the payload is missing totalCount', async () => {
    stubFetch({ data: { accountApps: {} } })
    await expect(fetchEscrowUserCount()).rejects.toThrow(/missing accountApps.totalCount/)
  })

  it('propagates the localnet endpoint failure', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    stubFetch(gqlCount(144))
    await expect(fetchEscrowUserCount()).rejects.toThrow(/no GraphQL endpoint for localnet/)
  })
})
