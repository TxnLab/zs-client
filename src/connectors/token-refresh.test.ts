import type { StoredOAuthTokens } from '@modelcontextprotocol/client'
import { describe, expect, it, vi } from 'vitest'

import type { ConnectorConnection } from './connection-store.ts'
import {
  REFRESH_SKEW_MS,
  applyRefreshedTokens,
  isExpiring,
  refreshLockName,
  refreshUnderLock,
  type RefreshDeps,
} from './token-refresh.ts'

// Web Locks stand-in: exclusive per name, FIFO, and — like the real API —
// resolving to the callback's own result.
function fakeLocks() {
  const tails = new Map<string, Promise<unknown>>()
  const names: string[] = []
  const modes: unknown[] = []
  const locks = {
    request: (name: string, opts: { mode?: string }, fn: () => Promise<unknown>) => {
      names.push(name)
      modes.push(opts?.mode)
      const prev = tails.get(name) ?? Promise.resolve()
      const run = prev.then(fn)
      tails.set(
        name,
        run.catch(() => {}),
      )
      return run
    },
  } as unknown as LockManager
  return { locks, names, modes }
}

const NOW = 1_000_000

function connection(access: string, refresh: string | undefined, expiresAt = NOW + 3_600_000) {
  return {
    vendorId: 'notion',
    serverUrl: 'https://mcp.notion.test/mcp',
    client: { client_id: 'c' },
    tokens: {
      access_token: access,
      token_type: 'bearer',
      ...(refresh ? { refresh_token: refresh } : {}),
    },
    expiresAt,
    discovery: {} as ConnectorConnection['discovery'],
    savedAt: 0,
  } as ConnectorConnection
}

// One sealed record shared by every "tab", and a vendor that rotates: each
// refresh spends the presented refresh token and a spent one is refused.
function world(start: ConnectorConnection) {
  let stored: ConnectorConnection | null = start
  const spent = new Set<string>()
  let seq = 0
  const refresh = vi.fn(async (c: ConnectorConnection): Promise<StoredOAuthTokens> => {
    const rt = c.tokens.refresh_token!
    if (spent.has(rt)) throw new Error('invalid_grant')
    spent.add(rt)
    seq += 1
    await Promise.resolve()
    return {
      access_token: `AT-${seq}`,
      token_type: 'bearer',
      expires_in: 3600,
      refresh_token: `RT-${seq}`,
    }
  })
  // Writes after a tick, as IndexedDB does: a refresh that released the lock
  // before its save landed would let the next tab read the spent token.
  const save = vi.fn(async (c: ConnectorConnection) => {
    await new Promise((r) => setTimeout(r, 0))
    stored = structuredClone(c)
  })
  const deps = (locks: LockManager | null): RefreshDeps => ({
    credentialId: 'cred',
    vendorId: 'notion',
    load: async () => (stored ? structuredClone(stored) : null),
    save,
    refresh,
    locks,
    now: () => NOW,
  })
  return {
    deps,
    refresh,
    save,
    stored: () => stored,
    drop: () => {
      stored = null
    },
  }
}

describe('refreshUnderLock', () => {
  it('two tabs refreshing at once make ONE network refresh and both get the new token', async () => {
    const w = world(connection('AT-0', 'RT-0'))
    const { locks, names, modes } = fakeLocks()
    const [a, b] = await Promise.all([
      refreshUnderLock('AT-0', w.deps(locks)),
      refreshUnderLock('AT-0', w.deps(locks)),
    ])
    expect(w.refresh).toHaveBeenCalledTimes(1)
    expect(a).toMatchObject({ ok: true, refreshed: true })
    expect(b).toMatchObject({ ok: true, refreshed: false })
    for (const r of [a, b]) {
      if (!r.ok) throw new Error('refresh failed')
      expect(r.connection.tokens.access_token).toBe('AT-1')
      expect(r.connection.tokens.refresh_token).toBe('RT-1')
    }
    // Re-sealed inside the lock, before the second tab looked.
    expect(w.save).toHaveBeenCalledTimes(1)
    expect(w.stored()?.tokens.refresh_token).toBe('RT-1')
    expect(names).toEqual([refreshLockName('cred', 'notion'), refreshLockName('cred', 'notion')])
    // Shared mode would let both tabs in at once.
    expect(modes).toEqual(['exclusive', 'exclusive'])
  })

  it('without the lock, the same race spends the rotated token twice (why the lock exists)', async () => {
    const w = world(connection('AT-0', 'RT-0'))
    const unlocked = { request: (_n: string, _o: unknown, fn: () => Promise<unknown>) => fn() }
    const results = await Promise.all([
      refreshUnderLock('AT-0', w.deps(unlocked as unknown as LockManager)),
      refreshUnderLock('AT-0', w.deps(unlocked as unknown as LockManager)),
    ])
    expect(results.map((r) => r.ok)).toEqual([true, false])
  })

  it('serializes within the tab when the browser has no Web Locks', async () => {
    const w = world(connection('AT-0', 'RT-0'))
    const [a, b] = await Promise.all([
      refreshUnderLock('AT-0', w.deps(null)),
      refreshUnderLock('AT-0', w.deps(null)),
    ])
    expect(w.refresh).toHaveBeenCalledTimes(1)
    expect([a.ok, b.ok]).toEqual([true, true])
  })

  it('adopts another tab’s fresh token without a request, but refreshes one about to expire', async () => {
    const fresh = world(connection('AT-other', 'RT-other'))
    expect(await refreshUnderLock('AT-0', fresh.deps(fakeLocks().locks))).toMatchObject({
      ok: true,
      refreshed: false,
    })
    expect(fresh.refresh).not.toHaveBeenCalled()

    const expiring = world(connection('AT-other', 'RT-other', NOW + REFRESH_SKEW_MS - 1))
    expect(await refreshUnderLock('AT-0', expiring.deps(fakeLocks().locks))).toMatchObject({
      ok: true,
      refreshed: true,
    })
  })

  it('maps each failure without throwing', async () => {
    const refused = world(connection('AT-0', 'RT-0'))
    refused.refresh.mockRejectedValueOnce(new Error('invalid_grant'))
    expect(await refreshUnderLock('AT-0', refused.deps(null))).toEqual({
      ok: false,
      reason: 'reauthorize',
    })

    const offline = world(connection('AT-0', 'RT-0'))
    offline.refresh.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    expect(await refreshUnderLock('AT-0', offline.deps(null))).toEqual({
      ok: false,
      reason: 'network',
    })

    const gone = world(connection('AT-0', 'RT-0'))
    gone.drop()
    expect(await refreshUnderLock('AT-0', gone.deps(null))).toEqual({
      ok: false,
      reason: 'disconnected',
    })

    const unreadable = world(connection('AT-0', 'RT-0'))
    const failingLoad = { ...unreadable.deps(null), load: () => Promise.reject(new Error('idb')) }
    expect(await refreshUnderLock('AT-0', failingLoad)).toEqual({ ok: false, reason: 'network' })
    expect(unreadable.refresh).not.toHaveBeenCalled()

    const noRefresh = world(connection('AT-0', undefined))
    expect(await refreshUnderLock('AT-0', noRefresh.deps(null))).toEqual({
      ok: false,
      reason: 'reauthorize',
    })
    expect(noRefresh.refresh).not.toHaveBeenCalled()
  })
})

describe('applyRefreshedTokens', () => {
  it('keeps a rotated refresh token, keeps the old one when the response omits it, and re-dates expiry', () => {
    const c = {
      ...connection('AT-0', 'RT-0'),
      tokens: { ...connection('AT-0', 'RT-0').tokens, issuer: 'https://as' },
    }
    const rotated = applyRefreshedTokens(
      c,
      { access_token: 'AT-1', token_type: 'bearer', expires_in: 60, refresh_token: 'RT-1' },
      NOW,
    )
    expect(rotated.tokens).toMatchObject({ refresh_token: 'RT-1', issuer: 'https://as' })
    expect(rotated.expiresAt).toBe(NOW + 60_000)
    const kept = applyRefreshedTokens(c, { access_token: 'AT-1', token_type: 'bearer' }, NOW)
    expect(kept.tokens.refresh_token).toBe('RT-0')
    expect(kept.expiresAt).toBeNull()
  })
})

describe('refresh edge cases', () => {
  it('a failed save still hands this tab the rotated token, and never throws', async () => {
    const w = world(connection('AT-0', 'RT-0'))
    w.save.mockRejectedValueOnce(new Error('quota'))
    const r = await refreshUnderLock('AT-0', w.deps(null))
    expect(r).toMatchObject({ ok: true, refreshed: true })
    if (r.ok) expect(r.connection.tokens.access_token).toBe('AT-1')
  })

  it('a token with no expiry is never "expiring"; the skew boundary is inclusive', () => {
    expect(isExpiring(connection('AT', 'RT', null as unknown as number), NOW)).toBe(false)
    expect(isExpiring(connection('AT', 'RT', NOW + REFRESH_SKEW_MS), NOW)).toBe(true)
    expect(isExpiring(connection('AT', 'RT', NOW + REFRESH_SKEW_MS + 1), NOW)).toBe(false)
  })

  it('dates the refresh, and treats an explicit undefined refresh_token as omitted', () => {
    const c = connection('AT-0', 'RT-0')
    const next = applyRefreshedTokens(
      c,
      { access_token: 'AT-1', token_type: 'bearer', expires_in: 0, refresh_token: undefined },
      NOW,
    )
    expect(next.expiresAt).toBe(NOW)
    expect(next.savedAt).toBe(NOW)
    expect(next.tokens.refresh_token).toBe('RT-0')
  })
})
