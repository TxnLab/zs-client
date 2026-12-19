import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  resetAlgodClient,
  defaultAlgodEndpoint,
  getAlgodClient,
  getAlgodClientNoRetry,
  resolveAlgodConfig,
} from './algod'

const ALGOD_ENDPOINT_KEY = 'hayai:algodEndpoint'
const ALGOD_TOKEN_KEY = 'hayai:algodToken'

beforeEach(() => {
  resetAlgodClient()
  // Clear any env stubs leaking from a prior test so each case starts clean.
  vi.unstubAllEnvs()
  // The runtime endpoint override lives in localStorage (device-wide); clear
  // it so env-only cases aren't perturbed by a prior override-case leak.
  localStorage.clear()
})

describe('resolveAlgodConfig', () => {
  it('defaults to testnet when no env is set', () => {
    // A local `.env` (loaded into import.meta.env by vite's loadEnv during the
    // test run — e.g. VITE_ALGOD_NETWORK=localnet for local image work) must
    // not change the code default this test asserts. Stub the relevant keys to
    // undefined so we exercise the no-env path regardless of the dev's .env.
    vi.stubEnv('VITE_ALGOD_NETWORK', undefined)
    vi.stubEnv('VITE_ALGOD_ENDPOINT', undefined)
    vi.stubEnv('VITE_ALGOD_TOKEN', undefined)
    const cfg = resolveAlgodConfig()
    expect(cfg).toEqual({
      network: 'testnet',
      endpoint: 'https://testnet-api.4160.nodely.dev',
      token: '',
    })
  })

  it('resolves the localnet preset', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    const cfg = resolveAlgodConfig()
    expect(cfg).toEqual({
      network: 'localnet',
      endpoint: 'http://localhost:4001',
      token: 'a'.repeat(64),
    })
  })

  it('resolves the mainnet preset', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    const cfg = resolveAlgodConfig()
    expect(cfg).toEqual({
      network: 'mainnet',
      endpoint: 'https://mainnet-api.4160.nodely.dev',
      token: '',
    })
  })

  it('accepts case-insensitive network names', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'MainNet')
    expect(resolveAlgodConfig().network).toBe('mainnet')
  })

  it('endpoint override wins over the preset and trailing slashes are stripped', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_ALGOD_ENDPOINT', 'https://my-private-node.example///')
    const cfg = resolveAlgodConfig()
    expect(cfg.endpoint).toBe('https://my-private-node.example')
    expect(cfg.network).toBe('mainnet')
  })

  it('token override wins over the preset', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    vi.stubEnv('VITE_ALGOD_TOKEN', 'my-secret')
    expect(resolveAlgodConfig().token).toBe('my-secret')
  })

  it('throws when the network value is invalid', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mars')
    expect(() => resolveAlgodConfig()).toThrow(/localnet\|testnet\|mainnet/)
  })

  it('VITE_ZS_ALGOD_ENDPOINT wins over VITE_ALGOD_ENDPOINT and the preset', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_ALGOD_ENDPOINT', 'https://legacy.example')
    vi.stubEnv('VITE_ZS_ALGOD_ENDPOINT', 'https://zs.example//')
    expect(resolveAlgodConfig().endpoint).toBe('https://zs.example')
  })

  it('runtime override wins over every env default', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_ZS_ALGOD_ENDPOINT', 'https://zs.example')
    localStorage.setItem(ALGOD_ENDPOINT_KEY, 'https://my-own-node.example')
    expect(resolveAlgodConfig().endpoint).toBe('https://my-own-node.example')
  })

  it('ignores a malformed runtime override and falls back to the default', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    localStorage.setItem(ALGOD_ENDPOINT_KEY, 'not-a-url')
    expect(resolveAlgodConfig().endpoint).toBe('https://mainnet-api.4160.nodely.dev')
  })

  it('allows a localhost runtime override (bring-your-own-node)', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    localStorage.setItem(ALGOD_ENDPOINT_KEY, 'http://localhost:4001')
    expect(resolveAlgodConfig().endpoint).toBe('http://localhost:4001')
  })

  it('runtime token override wins over VITE_ALGOD_TOKEN and the preset', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    vi.stubEnv('VITE_ALGOD_TOKEN', 'env-token')
    localStorage.setItem(ALGOD_TOKEN_KEY, 'my-token')
    expect(resolveAlgodConfig().token).toBe('my-token')
  })

  it('falls back to VITE_ALGOD_TOKEN when no runtime token override is set', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_ALGOD_TOKEN', 'env-token')
    expect(resolveAlgodConfig().token).toBe('env-token')
  })

  describe('the token follows the endpoint', () => {
    it('never sends the deployment token to a user-chosen endpoint', () => {
      // A deployment pointed at a private node (the endpoint+token pair
      // .env.example documents). The user types their own endpoint and leaves
      // the token blank: that credential is the deployment's, not theirs, and
      // must not leave on every request to a host they picked.
      vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
      vi.stubEnv('VITE_ALGOD_TOKEN', 'deployment-secret')
      localStorage.setItem(ALGOD_ENDPOINT_KEY, 'https://my-own-node.example')
      expect(resolveAlgodConfig().token).toBe('')
    })

    it('never sends the localnet preset token to a user-chosen endpoint', () => {
      vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
      localStorage.setItem(ALGOD_ENDPOINT_KEY, 'https://my-own-node.example')
      expect(resolveAlgodConfig().token).toBe('')
    })

    it('sends the user token with the user endpoint', () => {
      vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
      vi.stubEnv('VITE_ALGOD_TOKEN', 'deployment-secret')
      localStorage.setItem(ALGOD_ENDPOINT_KEY, 'https://my-own-node.example')
      localStorage.setItem(ALGOD_TOKEN_KEY, 'my-token')
      expect(resolveAlgodConfig()).toMatchObject({
        endpoint: 'https://my-own-node.example',
        token: 'my-token',
      })
    })

    it('still sends the deployment token to the deployment endpoint', () => {
      vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
      vi.stubEnv('VITE_ZS_ALGOD_ENDPOINT', 'https://private-node.internal')
      vi.stubEnv('VITE_ALGOD_TOKEN', 'deployment-secret')
      expect(resolveAlgodConfig()).toMatchObject({
        endpoint: 'https://private-node.internal',
        token: 'deployment-secret',
      })
    })
  })
})

describe('defaultAlgodEndpoint', () => {
  it('returns the network preset when no override env is set', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_ALGOD_ENDPOINT', undefined)
    vi.stubEnv('VITE_ZS_ALGOD_ENDPOINT', undefined)
    expect(defaultAlgodEndpoint()).toBe('https://mainnet-api.4160.nodely.dev')
  })

  it('reflects VITE_ZS_ALGOD_ENDPOINT and ignores the runtime override', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_ZS_ALGOD_ENDPOINT', 'https://zs.example')
    // The runtime override must NOT leak into the "default" the placeholder shows.
    localStorage.setItem(ALGOD_ENDPOINT_KEY, 'https://my-own-node.example')
    expect(defaultAlgodEndpoint()).toBe('https://zs.example')
  })
})

describe('getAlgodClient', () => {
  it('returns the same instance across calls', () => {
    const a = getAlgodClient()
    const b = getAlgodClient()
    expect(a).toBe(b)
  })

  it('rebuilds the client after resetAlgodClient', () => {
    const before = getAlgodClient()
    resetAlgodClient()
    const after = getAlgodClient()
    expect(after).not.toBe(before)
  })
})

describe('getAlgodClientNoRetry', () => {
  function stubFetch(status: number, body: string) {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
      return new Response(body, { status })
    })
    vi.stubGlobal('fetch', fetch)
    return fetch
  }

  // What a submit's answer must be: the answer to its only attempt. The
  // retrying client resends this POST, and the resend's answer stands in for
  // an attempt a node may have taken.
  it('sends a submit once on a 503, where getAlgodClient() sends it again', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    try {
      const plain = stubFetch(503, JSON.stringify({ message: 'upstream timed out' }))
      await expect(
        getAlgodClientNoRetry()
          .sendRawTransaction(new Uint8Array([1]))
          .do(),
      ).rejects.toMatchObject({ status: 503 })
      expect(plain).toHaveBeenCalledTimes(1)

      vi.useFakeTimers()
      // algokit logs each retry.
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.spyOn(console, 'error').mockImplementation(() => {})
      vi.spyOn(console, 'log').mockImplementation(() => {})
      vi.spyOn(console, 'info').mockImplementation(() => {})
      const retrying = stubFetch(503, JSON.stringify({ message: 'upstream timed out' }))
      const sent = getAlgodClient()
        .sendRawTransaction(new Uint8Array([1]))
        .do()
        .catch((e: unknown) => e)
      await vi.runAllTimersAsync()
      await sent
      expect(retrying.mock.calls.length).toBeGreaterThan(1)
    } finally {
      vi.restoreAllMocks()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it('reaches the endpoint and sends the token the setting names', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    localStorage.setItem(ALGOD_ENDPOINT_KEY, 'https://my-own-node.example')
    localStorage.setItem(ALGOD_TOKEN_KEY, 'my-token')
    try {
      const fetch = stubFetch(200, JSON.stringify({ txId: 'X' }))
      await getAlgodClientNoRetry()
        .sendRawTransaction(new Uint8Array([1]))
        .do()
      const [url, init] = fetch.mock.calls[0]
      expect(String(url)).toBe('https://my-own-node.example/v2/transactions')
      expect(new Headers(init?.headers).get('X-Algo-API-Token')).toBe('my-token')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // The two clients are one setting: a submit through one and a read through
  // the other must reach the same node, on the port the endpoint names.
  it('reaches an endpoint’s own port, as getAlgodClient() does', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    vi.stubEnv('VITE_ZS_ALGOD_ENDPOINT', undefined)
    vi.stubEnv('VITE_ALGOD_ENDPOINT', undefined)
    try {
      const urls: string[] = []
      for (const client of [getAlgodClientNoRetry(), getAlgodClient()]) {
        const fetch = stubFetch(200, JSON.stringify({ txId: 'X' }))
        await client.sendRawTransaction(new Uint8Array([1])).do()
        urls.push(String(fetch.mock.calls[0][0]))
      }
      expect(urls).toEqual([
        'http://localhost:4001/v2/transactions',
        'http://localhost:4001/v2/transactions',
      ])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
