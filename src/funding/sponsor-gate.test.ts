import { beforeEach, describe, expect, it } from 'vitest'

import {
  clientIpFromHeaders,
  evaluateGate,
  UNKNOWN_IP,
  type SponsorGateConfig,
} from './sponsor-gate'
import { InMemorySponsorStore } from './sponsor-store'

const GRANT = 900_000n
const CFG: SponsorGateConfig = {
  grantMicroalgos: GRANT,
  dailyBudgetMicroalgos: 3_000_000n, // room for 3 grants + change
  perIpDaily: 2,
}

const REQ = { credentialId: 'cred-abc', ip: '203.0.113.7' }

describe('evaluateGate', () => {
  let store: InMemorySponsorStore

  beforeEach(() => {
    store = new InMemorySponsorStore()
  })

  it('allows a clean request', async () => {
    expect(await evaluateGate(store, REQ, CFG)).toEqual({ allow: true })
  })

  it('denies a credential that already received a grant', async () => {
    await store.markCredential(REQ.credentialId, 1)
    expect(await evaluateGate(store, REQ, CFG)).toEqual({
      allow: false,
      reason: 'duplicate_credential',
    })
  })

  it('denies once the IP hits its daily limit', async () => {
    await store.incrIpGrant(REQ.ip, 1) // 1
    await store.incrIpGrant(REQ.ip, 1) // 2 == perIpDaily
    expect(await evaluateGate(store, REQ, CFG)).toEqual({
      allow: false,
      reason: 'ip_rate_limited',
    })
  })

  it('still allows the IP below its daily limit', async () => {
    await store.incrIpGrant(REQ.ip, 1) // 1 < perIpDaily
    expect(await evaluateGate(store, REQ, CFG)).toEqual({ allow: true })
  })

  it('denies when the next grant would exceed the daily budget', async () => {
    // 3_000_000 cap, 900k grant: after 2_200_000 spent, a 900k grant overshoots.
    await store.addDayBudgetSpent(2_200_000n, 1)
    expect(await evaluateGate(store, REQ, CFG)).toEqual({
      allow: false,
      reason: 'budget_exhausted',
    })
  })

  it('allows a grant that exactly reaches the budget', async () => {
    await store.addDayBudgetSpent(2_100_000n, 1) // + 900k == 3_000_000 cap exactly
    expect(await evaluateGate(store, REQ, CFG)).toEqual({ allow: true })
  })

  it('checks credential before IP and budget (cheapest, most specific first)', async () => {
    await store.markCredential(REQ.credentialId, 1)
    await store.incrIpGrant(REQ.ip, 1)
    await store.incrIpGrant(REQ.ip, 1)
    await store.addDayBudgetSpent(3_000_000n, 1)
    expect(await evaluateGate(store, REQ, CFG)).toEqual({
      allow: false,
      reason: 'duplicate_credential',
    })
  })
})

// Every case here builds a REAL `Headers`, never an object literal: bracket
// access into a `Headers` yields undefined for every name, which is exactly the
// bug that disabled the IP-velocity check in production. An object-literal
// fixture would pass against that broken code and re-create the blind spot.
describe('clientIpFromHeaders', () => {
  it('reads a single x-forwarded-for value', () => {
    expect(clientIpFromHeaders(new Headers({ 'x-forwarded-for': '203.0.113.7' }))).toBe(
      '203.0.113.7',
    )
  })

  it('takes the first hop of an x-forwarded-for chain, trimmed', () => {
    const h = new Headers({ 'x-forwarded-for': ' 203.0.113.7 , 198.51.100.4, 10.0.0.1' })
    expect(clientIpFromHeaders(h)).toBe('203.0.113.7')
  })

  it('falls back to x-real-ip', () => {
    expect(clientIpFromHeaders(new Headers({ 'x-real-ip': '198.51.100.4' }))).toBe('198.51.100.4')
  })

  it('falls back to x-vercel-forwarded-for', () => {
    const h = new Headers({ 'x-vercel-forwarded-for': '198.51.100.9, 10.0.0.1' })
    expect(clientIpFromHeaders(h)).toBe('198.51.100.9')
  })

  it('prefers x-forwarded-for over the fallbacks', () => {
    const h = new Headers({
      'x-forwarded-for': '203.0.113.7',
      'x-real-ip': '198.51.100.4',
      'x-vercel-forwarded-for': '198.51.100.9',
    })
    expect(clientIpFromHeaders(h)).toBe('203.0.113.7')
  })

  it('is case-insensitive about header names', () => {
    expect(clientIpFromHeaders(new Headers({ 'X-Forwarded-For': '203.0.113.7' }))).toBe(
      '203.0.113.7',
    )
  })

  it('returns UNKNOWN_IP when no IP header is present', () => {
    expect(clientIpFromHeaders(new Headers())).toBe(UNKNOWN_IP)
  })

  it('returns UNKNOWN_IP for a blank x-forwarded-for rather than an empty string', () => {
    expect(clientIpFromHeaders(new Headers({ 'x-forwarded-for': '  ' }))).toBe(UNKNOWN_IP)
  })
})
