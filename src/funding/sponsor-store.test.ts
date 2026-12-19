import algosdk from 'algosdk'
import { afterEach, describe, expect, it } from 'vitest'

import {
  MIN_HASH_SECRET_LENGTH,
  makeHasher,
  resolveSponsorStore,
  resolveUpstashConfig,
  sponsorKeys,
} from './sponsor-store'

/**
 * Drop every var in the sponsor KV config surface so each case starts from a
 * known-clean slate. That includes the hash pepper: it is as much a part of
 * resolving a usable store as the connection is, and leaving it ambient would
 * let a case pass off whatever a previous test (or the developer's own env)
 * happened to leave behind.
 */
function clearKvEnv() {
  for (const k of Object.keys(process.env)) {
    if (/UPSTASH|KV_URL|KV_REST|REDIS_URL|SPONSOR_KV|SPONSOR_HASH/i.test(k)) delete process.env[k]
  }
}

describe('resolveUpstashConfig', () => {
  const snapshot = { ...process.env }
  afterEach(() => {
    for (const k of Object.keys(process.env)) delete process.env[k]
    Object.assign(process.env, snapshot)
  })

  it('picks the HTTPS REST url + read-WRITE token from the Vercel-Upstash integration vars', () => {
    clearKvEnv()
    // The exact set the Vercel Upstash integration injects.
    process.env.UPSTASH_REDIS_REST_KV_REST_API_READ_ONLY_TOKEN = 'ro-token'
    process.env.UPSTASH_REDIS_REST_KV_REST_API_TOKEN = 'rw-token'
    process.env.UPSTASH_REDIS_REST_KV_REST_API_URL = 'https://db.upstash.io'
    process.env.UPSTASH_REDIS_REST_KV_URL = 'rediss://db.upstash.io:6379'
    process.env.UPSTASH_REDIS_REST_REDIS_URL = 'rediss://db.upstash.io:6379'

    // Must be the HTTPS REST endpoint + the read-write token — never a rediss://
    // connection string and never the read-only token.
    expect(resolveUpstashConfig()).toEqual({ url: 'https://db.upstash.io', token: 'rw-token' })
  })

  it('returns null when no KV connection is configured', () => {
    clearKvEnv()
    expect(resolveUpstashConfig()).toBeNull()
  })

  it('honors the explicit SPONSOR_KV_REST_* override', () => {
    clearKvEnv()
    process.env.SPONSOR_KV_REST_URL = 'https://override.example/'
    process.env.SPONSOR_KV_REST_TOKEN = 'override-token'
    process.env.UPSTASH_REDIS_REST_KV_REST_API_URL = 'https://db.upstash.io'
    process.env.UPSTASH_REDIS_REST_KV_REST_API_TOKEN = 'rw-token'

    // Override wins, and the trailing slash is trimmed.
    expect(resolveUpstashConfig()).toEqual({
      url: 'https://override.example',
      token: 'override-token',
    })
  })

  it('falls back to a suffix scan for other store-prefixed REST names', () => {
    clearKvEnv()
    process.env.MYSTORE_REST_API_URL = 'https://scan.upstash.io'
    process.env.MYSTORE_REST_API_TOKEN = 'scan-token'
    process.env.MYSTORE_REST_API_READ_ONLY_TOKEN = 'scan-ro'
    process.env.MYSTORE_REDIS_URL = 'rediss://scan.upstash.io:6379'

    expect(resolveUpstashConfig()).toEqual({ url: 'https://scan.upstash.io', token: 'scan-token' })
  })
})

describe('sponsorKeys', () => {
  const SECRET = 'x'.repeat(MIN_HASH_SECRET_LENGTH)
  const keys = sponsorKeys(makeHasher(SECRET), '2026-01-01')

  // Real-shaped inputs: the whole point is that NONE of them survive into a key.
  const ADDR = algosdk.encodeAddress(new Uint8Array(32))
  const CRED = 'a1b2c3d4e5f6'
  const IP = '203.0.113.7'

  it('leaks no raw identifier into any key it persists', () => {
    const derived = [keys.acct(ADDR), keys.cred(CRED), keys.ip(IP), keys.budget()]
    for (const key of derived) {
      expect(key).not.toContain(ADDR)
      expect(key).not.toContain(CRED)
      expect(key).not.toContain(IP)
    }
    // …and what IS there is a hex digest, not some other encoding of the input.
    expect(keys.acct(ADDR)).toMatch(/^zs:sponsor:acct:[0-9a-f]{64}$/)
    expect(keys.cred(CRED)).toMatch(/^zs:sponsor:cred:[0-9a-f]{64}$/)
    expect(keys.ip(IP)).toMatch(/^zs:sponsor:ip:2026-01-01:[0-9a-f]{64}$/)
    expect(keys.budget()).toBe('zs:sponsor:budget:2026-01-01') // a counter, no identifier
  })

  it('derives different keys under a different pepper', () => {
    const other = sponsorKeys(makeHasher('y'.repeat(MIN_HASH_SECRET_LENGTH)), '2026-01-01')
    expect(other.acct(ADDR)).not.toBe(keys.acct(ADDR))
    expect(other.cred(CRED)).not.toBe(keys.cred(CRED))
    expect(other.ip(IP)).not.toBe(keys.ip(IP))
  })

  it('gives one IP a different pseudonym each day', () => {
    // Guards the day-scoped hash INPUT, not just the readable day segment: with
    // the day folded in, a KV dump can't link a visitor across the window.
    const digest = (key: string) => key.split(':').pop()
    const nextDay = sponsorKeys(makeHasher(SECRET), '2026-01-02')
    expect(digest(nextDay.ip(IP))).not.toBe(digest(keys.ip(IP)))
  })

  it('is stable for the same identifier, pepper and day', () => {
    expect(sponsorKeys(makeHasher(SECRET), '2026-01-01').acct(ADDR)).toBe(keys.acct(ADDR))
  })
})

describe('resolveSponsorStore', () => {
  const snapshot = { ...process.env }
  afterEach(() => {
    for (const k of Object.keys(process.env)) delete process.env[k]
    Object.assign(process.env, snapshot)
  })

  /** Connection configured, pepper NOT — `clearKvEnv` wipes that too, so a
   *  case that wants one sets it explicitly. */
  function withKv() {
    clearKvEnv()
    process.env.SPONSOR_KV_REST_URL = 'https://db.upstash.io'
    process.env.SPONSOR_KV_REST_TOKEN = 'rw-token'
  }

  it('returns null when no KV is configured (faucet simply off)', () => {
    clearKvEnv()
    expect(resolveSponsorStore()).toBeNull()
  })

  it('throws when KV is configured but the pepper is missing', () => {
    withKv()
    // Fails closed: an unpeppered fallback would silently defeat the privacy
    // property on exactly the deploy that got misconfigured.
    expect(() => resolveSponsorStore()).toThrow(/SPONSOR_HASH_SECRET/)
  })

  it('throws when the pepper is too short to be worth keying with', () => {
    withKv()
    process.env.SPONSOR_HASH_SECRET = 'x'.repeat(MIN_HASH_SECRET_LENGTH - 1)
    expect(() => resolveSponsorStore()).toThrow(/SPONSOR_HASH_SECRET/)
  })

  it('builds the store once KV and a valid pepper are both set', () => {
    withKv()
    process.env.SPONSOR_HASH_SECRET = 'x'.repeat(MIN_HASH_SECRET_LENGTH)
    expect(resolveSponsorStore()).not.toBeNull()
  })
})
