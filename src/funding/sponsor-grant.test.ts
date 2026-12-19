import algosdk from 'algosdk'
import { describe, expect, it, vi } from 'vitest'

import { executeSponsorGrant, type SponsorGrantDeps } from './sponsor-grant'
import type { SponsorGateConfig } from './sponsor-gate'
import { InMemorySponsorStore } from './sponsor-store'

const ADDR = algosdk.encodeAddress(new Uint8Array(32)) // valid 58-char zero address
const GRANT = 900_000n
const CFG: SponsorGateConfig = {
  grantMicroalgos: GRANT,
  dailyBudgetMicroalgos: 100n * GRANT,
  perIpDaily: 3,
}

function makeDeps(over: Partial<SponsorGrantDeps> = {}): SponsorGrantDeps & {
  store: InMemorySponsorStore
} {
  const store = (over.store as InMemorySponsorStore) ?? new InMemorySponsorStore()
  const base: SponsorGrantDeps = {
    store,
    cfg: CFG,
    ip: '203.0.113.7',
    input: { account: ADDR, credentialId: 'cred-1', turnstileToken: 'tok' },
    verifyTurnstile: async () => true,
    accountAlgoBalance: async () => 0n,
    fund: async () => ({ txid: 'TX', explorerUrl: 'https://x/TX' }),
  }
  return { ...base, ...over, store }
}

describe('executeSponsorGrant', () => {
  it('funds a clean request and commits dedup/velocity/budget state', async () => {
    const deps = makeDeps()
    const res = await executeSponsorGrant(deps)
    expect(res).toEqual({ funded: true, txid: 'TX', explorerUrl: 'https://x/TX' })
    // Account reserved (can't re-reserve), credential + ip + budget committed.
    expect(await deps.store.reserveAccount(ADDR, 1)).toBe(false)
    expect(await deps.store.ipGrantCount('203.0.113.7')).toBe(1)
    expect(await deps.store.dayBudgetSpent()).toBe(GRANT)
  })

  it('rejects an invalid address before any side effect', async () => {
    const fund = vi.fn()
    await expect(
      executeSponsorGrant(
        makeDeps({
          input: { account: 'not-an-address', credentialId: 'c', turnstileToken: 't' },
          fund,
        }),
      ),
    ).rejects.toThrow(/invalid Algorand address/)
    expect(fund).not.toHaveBeenCalled()
  })

  it('declines on a failed Turnstile without reserving', async () => {
    const deps = makeDeps({ verifyTurnstile: async () => false })
    const res = await executeSponsorGrant(deps)
    expect(res).toEqual({ funded: false, reason: 'turnstile_failed' })
    expect(await deps.store.reserveAccount(ADDR, 1)).toBe(true) // never reserved
  })

  it('reports already_provisioned when the account already holds the grant', async () => {
    const fund = vi.fn()
    const res = await executeSponsorGrant(makeDeps({ accountAlgoBalance: async () => GRANT, fund }))
    expect(res).toEqual({ funded: false, reason: 'already_provisioned' })
    expect(fund).not.toHaveBeenCalled()
  })

  it('reports duplicate_account when the account is already reserved', async () => {
    const store = new InMemorySponsorStore()
    await store.reserveAccount(ADDR, 1) // someone else is mid-flight
    const fund = vi.fn()
    const res = await executeSponsorGrant(makeDeps({ store, fund }))
    expect(res).toEqual({ funded: false, reason: 'duplicate_account' })
    expect(fund).not.toHaveBeenCalled()
  })

  it('releases the reservation when the gate declines (duplicate credential)', async () => {
    const store = new InMemorySponsorStore()
    await store.markCredential('cred-1', 1) // already granted → gate declines
    const res = await executeSponsorGrant(makeDeps({ store }))
    expect(res).toEqual({ funded: false, reason: 'duplicate_credential' })
    // Reservation must be released so a different credential could retry.
    expect(await store.reserveAccount(ADDR, 1)).toBe(true)
  })

  it('releases the reservation and rethrows when funding fails', async () => {
    const store = new InMemorySponsorStore()
    const fund = vi.fn(async () => {
      throw new Error('algod down')
    })
    await expect(executeSponsorGrant(makeDeps({ store, fund }))).rejects.toThrow('algod down')
    expect(await store.reserveAccount(ADDR, 1)).toBe(true) // released for retry
    expect(await store.dayBudgetSpent()).toBe(0n) // nothing committed
  })

  it('skips the IP counter when the IP is unknown', async () => {
    const deps = makeDeps({ ip: 'unknown' })
    const res = await executeSponsorGrant(deps)
    expect(res).toMatchObject({ funded: true })
    expect(await deps.store.ipGrantCount('unknown')).toBe(0) // never incremented
  })
})
