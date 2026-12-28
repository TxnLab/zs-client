import type { GrantCall } from '@txnlab/zerosignal'
import { describe, expect, it, vi } from 'vitest'

import { grantKey, ownedGrant, testAddress, type OwnedGrantOverrides } from '../test/grants'
import {
  grantCallsShortfall,
  grantOffReturns,
  grantOffStep,
  runGrantOff,
  type GrantOffDeps,
  type GrantOffSnapshot,
} from './grant-off'
import {
  RevokeInterruptedError,
  RevokeNotShownError,
  RevokeReadRefusedError,
  type RevokeStage,
} from './revoke'
import {
  GroupExpiredError,
  GroupRejectedError,
  GroupUndecidedError,
  type SendStage,
} from './send-group'

const MBR = 115_300n
// The deposit of four tickets, and the grant's and its one key's boxes.
const ALL_ALGO = 461_200n + 83_700n + 61_300n
const main = { balance: 5_000_000n, minBalance: 471_000n, usdc: 1_000_000n }

const snap = (
  grant: OwnedGrantOverrides | null = {},
  over: Partial<GrantOffSnapshot> = {},
): GrantOffSnapshot => ({
  main,
  grant: grant === null ? null : ownedGrant(grant),
  ticketMbr: MBR,
  minFee: 1_000n,
  ...over,
})
const REVOKED = { status: 2 }
const keys = (n: number) => Array.from({ length: n }, (_, i) => grantKey(testAddress(100 + i)))
const methods = (calls: readonly GrantCall[]) => calls.map((c) => c.method)
const stepOf = (s: GrantOffSnapshot, revokeFirst?: boolean) => {
  const step = grantOffStep(s, revokeFirst)
  return 'calls' in step ? [step.kind, ...methods(step.calls)] : [step.kind]
}

describe('grantOffStep', () => {
  it('deletes the key and closes in one group with no request open', () => {
    expect(stepOf(snap())).toEqual(['close', 'deleteGrantKey', 'closeGrant'])
    expect(grantOffStep(snap())).toMatchObject({ returned: { usdc: 250_000n, algo: ALL_ALGO } })
  })

  it('closes one that was already revoked, or has no key, the same way', () => {
    expect(stepOf(snap(REVOKED))).toEqual(['close', 'deleteGrantKey', 'closeGrant'])
    expect(stepOf(snap({ keys: [] }))).toEqual(['close', 'closeGrant'])
  })

  // The site can end or start a request to make any group that moves money
  // fail, so the revoke never shares one.
  it('revokes alone first while a request is open', () => {
    expect(stepOf(snap({ openTickets: 1n }))).toEqual(['revoke', 'revokeGrant'])
    expect(grantOffStep(snap({ openTickets: 1n }))).toMatchObject({
      returned: { usdc: 0n, algo: 0n },
    })
  })

  it('revokes alone when told a close was refused', () => {
    expect(stepOf(snap(), true)).toEqual(['revoke', 'revokeGrant'])
    // Once it is, the close is next again.
    expect(stepOf(snap(REVOKED), true)).toEqual(['close', 'deleteGrantKey', 'closeGrant'])
  })

  it('then takes out what no request holds', () => {
    const step = grantOffStep(snap({ ...REVOKED, openTickets: 1n }))
    expect(step).toMatchObject({
      kind: 'withdraw',
      returned: { usdc: 250_000n, algo: 345_900n },
    })
    expect('calls' in step && step.calls[0].args).toEqual([7n, 250_000n, 345_900n])
  })

  // Three fees to bring back less than they cost.
  it.each([
    [3_000n, 'wait'],
    [3_001n, 'withdraw'],
  ])('with no USDC and %s µALGO free, it is: %s', (free, kind) => {
    const s = snap({ ...REVOKED, openTickets: 1n, usdcBalance: 0n, algoBalance: MBR + free })
    expect(stepOf(s)[0]).toBe(kind)
  })

  it('takes USDC out however little ALGO comes with it', () => {
    const s = snap({ ...REVOKED, openTickets: 4n, usdcBalance: 1n })
    expect(grantOffStep(s)).toMatchObject({ kind: 'withdraw', returned: { usdc: 1n, algo: 0n } })
  })

  // A group holds sixteen transactions.
  it('closes a grant of fifteen keys at once, and one of sixteen after deleting fifteen', () => {
    expect(stepOf(snap({ keys: keys(15) }))).toHaveLength(17)
    expect(stepOf(snap({ keys: keys(16) }))).toEqual(['revoke', 'revokeGrant'])
    const step = grantOffStep(snap({ ...REVOKED, keys: keys(16) }))
    expect(step).toMatchObject({
      kind: 'delete-keys',
      returned: { usdc: 0n, algo: 15n * 61_300n },
    })
    expect('calls' in step && step.calls).toHaveLength(15)
  })

  // The contract would send the USDC to an account that can't hold it, and
  // the group would fail for good: the key is stopped all the same.
  it('stops the key and no more when the account can’t hold the USDC', () => {
    const over = { main: { ...main, usdc: null } }
    expect(stepOf(snap({}, over))).toEqual(['revoke', 'revokeGrant'])
    expect(stepOf(snap(REVOKED, over))).toEqual(['usdc-stuck'])
    expect(stepOf(snap({ usdcBalance: 0n }, over))[0]).toBe('close')
  })

  it('has nothing to do for a grant that is gone', () => {
    expect(stepOf(snap(null))).toEqual(['gone'])
  })
})

describe('grantOffReturns', () => {
  it('is everything, now, with no request open', () => {
    expect(grantOffReturns(snap())).toEqual({
      now: { usdc: 250_000n, algo: ALL_ALGO },
      later: 0n,
    })
  })

  it('splits what waits for an open request from what comes now', () => {
    expect(grantOffReturns(snap({ openTickets: 1n }))).toEqual({
      now: { usdc: 250_000n, algo: 345_900n },
      later: ALL_ALGO - 345_900n,
    })
  })

  it('promises nothing the account can’t receive, and nothing of a grant that is gone', () => {
    const nothing = { now: { usdc: 0n, algo: 0n }, later: 0n }
    expect(grantOffReturns(snap({}, { main: { ...main, usdc: null } }))).toEqual(nothing)
    expect(grantOffReturns(snap(null))).toEqual(nothing)
  })
})

describe('grantCallsShortfall', () => {
  it('is what the fee takes the account under its minimum by', () => {
    const step = grantOffStep(snap())
    const calls = 'calls' in step ? step.calls : []
    // A deleted key sends one payment, a close two: five fees.
    const at = (balance: bigint) =>
      grantCallsShortfall({ main: { ...main, balance }, minFee: 1_000n }, calls)
    expect(at(476_000n)).toBe(0n)
    expect(at(475_999n)).toBe(1n)
    expect(at(0n)).toBe(476_000n)
  })
})

/** The grant as a chain keeps it: each send changes what the next read shows. */
function chain(
  start: GrantOffSnapshot,
  over: Partial<GrantOffDeps> & { refuse?: (methods: string[], n: number) => Error | null } = {},
) {
  let s = start
  let round = 100n
  const log: string[] = []
  const { refuse, ...rest } = over
  const deps = {
    readSnapshot: vi.fn(async (_minRound: bigint) => {
      log.push('read')
      return s
    }),
    send: vi.fn(
      async (
        calls: readonly GrantCall[],
        _s: GrantOffSnapshot,
        onSend: (stage: SendStage) => void,
      ) => {
        const names = methods(calls)
        log.push(names.join('+'))
        onSend('sending')
        const err = refuse?.(names, deps.send.mock.calls.length) ?? null
        if (err !== null) throw err
        onSend('confirming')
        let grant = s.grant!
        for (const name of names) {
          if (name === 'revokeGrant') grant = { ...grant, status: 2 }
          if (name === 'deleteGrantKey') grant = { ...grant, keys: grant.keys.slice(1) }
          if (name === 'withdrawGrant') {
            grant = { ...grant, usdcBalance: 0n, algoBalance: grant.openTickets * MBR }
          }
        }
        s = { ...s, grant: names.includes('closeGrant') ? null : grant }
        return { confirmedRound: ++round }
      },
    ),
    endStuck: vi.fn(async () => {
      log.push('end-stuck')
      return 0
    }),
    onStage: vi.fn((_stage: RevokeStage) => {}),
    // As `object`, so an override's type doesn't take the mocks' away.
    ...(rest as object),
  } satisfies GrantOffDeps
  const set = (next: GrantOffSnapshot) => {
    s = next
  }
  return { deps, log, set }
}

const refused = () => new GroupRejectedError(400, 'assert failed', ['TX'])

describe('runGrantOff', () => {
  it('closes the grant in one group, and says what came back', async () => {
    const { deps, log } = chain(snap())
    expect(await runGrantOff(deps)).toEqual({
      kind: 'done',
      returned: { usdc: 250_000n, algo: ALL_ALGO },
    })
    expect(log).toEqual(['read', 'deleteGrantKey+closeGrant', 'read'])
    // The read after it waits for the round it confirmed in.
    expect(deps.readSnapshot.mock.calls.map(([min]) => min)).toEqual([0n, 101n])
    expect(deps.onStage.mock.calls.map(([stage]) => stage)).toEqual([
      'checking',
      'switching-off',
      'confirming',
      'checking',
    ])
  })

  it('with a request open, revokes, takes out the rest, and leaves the request’s part', async () => {
    const { deps, log } = chain(snap({ openTickets: 1n }))
    expect(await runGrantOff(deps)).toEqual({
      kind: 'finishing',
      returned: { usdc: 250_000n, algo: 345_900n },
    })
    expect(log).toEqual(['read', 'revokeGrant', 'read', 'end-stuck', 'withdrawGrant'])
  })

  it('ends a request no node answered, and then closes at once', async () => {
    const c = chain(snap({ openTickets: 1n }))
    c.deps.endStuck.mockImplementationOnce(async () => {
      c.set(snap(REVOKED))
      return 1
    })
    expect(await runGrantOff(c.deps)).toMatchObject({ kind: 'done' })
    expect(c.deps.endStuck).toHaveBeenCalledTimes(1)
    expect(c.log.at(-2)).toBe('deleteGrantKey+closeGrant')
  })

  it('finishes what an earlier run left, once the request has ended', async () => {
    const { deps, log } = chain(snap({ ...REVOKED, usdcBalance: 4_000n, algoBalance: MBR }))
    expect(await runGrantOff(deps)).toEqual({
      kind: 'done',
      returned: { usdc: 4_000n, algo: MBR + 83_700n + 61_300n },
    })
    expect(log).toEqual(['read', 'deleteGrantKey+closeGrant', 'read'])
  })

  it('sends nothing while all of it waits for a request', async () => {
    const s = snap({ ...REVOKED, openTickets: 4n, usdcBalance: 0n })
    const { deps } = chain(s)
    expect(await runGrantOff(deps)).toEqual({ kind: 'nothing-to-do' })
    expect(deps.send).not.toHaveBeenCalled()
  })

  it('says so when it stopped the key and nothing else could come out', async () => {
    const { deps } = chain(snap({ openTickets: 4n, usdcBalance: 0n }))
    expect(await runGrantOff(deps)).toEqual({
      kind: 'finishing',
      returned: { usdc: 0n, algo: 0n },
    })
  })

  it('does nothing for a grant that is gone', async () => {
    const { deps } = chain(snap(null))
    expect(await runGrantOff(deps)).toEqual({ kind: 'nothing-to-do' })
  })

  // The site opens a request just before the close lands, every time.
  it('revokes by itself when a close is refused, which the site can’t stop', async () => {
    const c = chain(snap(), {
      refuse: (names) => (names.includes('closeGrant') ? refused() : null),
    })
    c.deps.readSnapshot.mockImplementationOnce(async () => {
      c.set(snap({ openTickets: 1n }))
      return snap()
    })
    expect(await runGrantOff(c.deps)).toMatchObject({ kind: 'finishing' })
    expect(c.log.filter((l) => l.includes('Grant'))).toEqual([
      'deleteGrantKey+closeGrant',
      'revokeGrant',
      'withdrawGrant',
    ])
  })

  it('does the same after a close that expired, from past its last round', async () => {
    const { deps, log } = chain(snap(), {
      refuse: (_names, n) => (n === 1 ? new GroupExpiredError(['TX'], 110n) : null),
    })
    expect(await runGrantOff(deps)).toMatchObject({ kind: 'done' })
    expect(log.filter((l) => l.includes('Grant'))).toEqual([
      'deleteGrantKey+closeGrant',
      'revokeGrant',
      'deleteGrantKey+closeGrant',
    ])
    expect(deps.readSnapshot.mock.calls[1][0]).toBe(110n)
  })

  // It may have landed, so a second group would be a guess.
  it('stops at a close whose fate it can’t tell', async () => {
    const err = new GroupUndecidedError(['TX'], 110n)
    const { deps } = chain(snap(), { refuse: () => err })
    await expect(runGrantOff(deps)).rejects.toBe(err)
    expect(deps.send).toHaveBeenCalledTimes(1)
  })

  it('stops at a refused close of a grant already revoked: nothing is left to try', async () => {
    const { deps } = chain(snap(REVOKED), { refuse: refused })
    await expect(runGrantOff(deps)).rejects.toBeInstanceOf(GroupRejectedError)
    expect(deps.send).toHaveBeenCalledTimes(1)
  })

  it('says what already came back when a later group fails', async () => {
    const { deps } = chain(snap({ ...REVOKED, keys: keys(16) }), {
      refuse: (names) => (names.includes('closeGrant') ? refused() : null),
    })
    const err = await runGrantOff(deps).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RevokeInterruptedError)
    expect(err).toMatchObject({ returned: { usdc: 0n, algo: 15n * 61_300n } })
  })

  it('deletes more keys than one group holds, however many it takes', async () => {
    const { deps, log } = chain(snap({ keys: keys(80) }))
    expect(await runGrantOff(deps)).toEqual({
      kind: 'done',
      returned: { usdc: 250_000n, algo: 461_200n + 83_700n + 80n * 61_300n },
    })
    expect(log[1]).toBe('revokeGrant')
    expect(deps.send).toHaveBeenCalledTimes(1 + 5 + 1)
  })

  it('refuses to go on when a read does not show what a group did', async () => {
    const s = snap({ openTickets: 1n })
    const { deps } = chain(s, { readSnapshot: vi.fn(async () => s) })
    const err = await runGrantOff(deps).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RevokeInterruptedError)
    expect((err as Error).cause).toBeInstanceOf(RevokeNotShownError)
    expect(deps.send).toHaveBeenCalledTimes(1)
  })

  // Nothing else counts the groups that only delete keys, so one the reads
  // never show would be sent again without end.
  it.each([
    ['deleted keys', snap({ ...REVOKED, keys: keys(16) })],
    ['the close', snap(REVOKED)],
  ])('sends once when no read shows %s', async (_name, s) => {
    const { deps } = chain(s, {
      readSnapshot: vi.fn(async () => s),
      // Without this, code that sends again would loop here for good.
      refuse: (_names, n) => (n > 1 ? new Error('sent again') : null),
    })
    const err = await runGrantOff(deps).catch((e: unknown) => e)
    expect((err as Error).cause).toBeInstanceOf(RevokeNotShownError)
    expect(deps.send).toHaveBeenCalledTimes(1)
  })

  it('stops when the revoke is refused as well', async () => {
    const { deps, log } = chain(snap(), { refuse: refused })
    await expect(runGrantOff(deps)).rejects.toBeInstanceOf(GroupRejectedError)
    expect(log).toEqual(['read', 'deleteGrantKey+closeGrant', 'read', 'revokeGrant'])
  })

  it('refuses before signing when the account can’t pay the fee', async () => {
    const { deps } = chain(snap({}, { main: { ...main, balance: 475_000n } }))
    expect(await runGrantOff(deps)).toEqual({
      kind: 'refused',
      reason: 'needs-algo',
      shortfall: 1_000n,
    })
    expect(deps.send).not.toHaveBeenCalled()
  })

  it('stops the key, then refuses, when the account can’t hold the USDC', async () => {
    const { deps, log } = chain(snap({}, { main: { ...main, usdc: null } }))
    expect(await runGrantOff(deps)).toEqual({ kind: 'refused', reason: 'main-usdc-not-opted-in' })
    expect(log).toEqual(['read', 'revokeGrant', 'read'])
  })

  it('is refused for another account, with nothing sent', async () => {
    const { deps } = chain(snap(), {
      readSnapshot: vi.fn(async () => {
        throw new RevokeReadRefusedError('account-changed')
      }),
    })
    expect(await runGrantOff(deps)).toEqual({ kind: 'refused', reason: 'account-changed' })
    expect(deps.send).not.toHaveBeenCalled()
  })
})
