import { type GrantCall, GRANT_KEY_MBR, grantCalls } from '@txnlab/zerosignal'
import { describe, expect, it } from 'vitest'

import { NO_LIMIT, grantKey, ownedGrant, testAddress } from '../test/grants'
import {
  grantSlots,
  MAX_GRANT_KEYS,
  planAddKey,
  planLimits,
  planRevokeKey,
  planSpareDeposit,
  roomForKey,
} from './agent-plan'
import { approvedOperators } from './grant-read'

const MBR = 115_300n
const NEW = testAddress(90)
const LIMITS = {
  expiresAt: 2_000_000_000n,
  maxPerTicket: NO_LIMIT,
  dailyLimit: 1_000_000n,
  totalLimit: 5_000_000n,
  maxOpenTickets: 4n,
}
const REVOKED = { status: 2 }
const names = (calls: readonly GrantCall[]) => calls.map((c) => c.method)
/** Transactions the calls take in a group: each, and the payments that come with it. */
const size = (calls: readonly GrantCall[]) =>
  calls.reduce(
    (n, c) =>
      n +
      1 +
      c.args.filter((a) => typeof a === 'object' && ('algoIn' in a || 'usdcIn' in a)).length,
    0,
  )
const manyKeys = (n: number, over = {}) =>
  Array.from({ length: n }, (_, i) => grantKey(testAddress(100 + i), over))

describe('planAddKey', () => {
  it('adds the key within its limits, and pays for its box', () => {
    expect(planAddKey(ownedGrant(), NEW, LIMITS)).toEqual({
      calls: [grantCalls.addKey('7', NEW, LIMITS)],
      deposit: GRANT_KEY_MBR,
    })
  })

  // The last number used is read off the grant's keys. With a later key there,
  // an older revoked one no longer has to stay to say so.
  it('deletes the revoked keys no request holds, before it pays for the new one', () => {
    const grant = ownedGrant({
      keys: [
        grantKey(testAddress(60), REVOKED),
        grantKey(testAddress(61)),
        grantKey(testAddress(62), { ...REVOKED, openTickets: 1n }),
        grantKey(testAddress(63), { expiresAt: 1n }),
      ],
    })
    expect(planAddKey(grant, NEW, LIMITS).calls).toEqual([
      grantCalls.deleteKey('7', testAddress(60)),
      grantCalls.addKey('7', NEW, LIMITS),
    ])
  })

  it('sends nothing for a key that is there', () => {
    const grant = ownedGrant({ keys: [grantKey(NEW, REVOKED)] })
    expect(planAddKey(grant, NEW, LIMITS)).toEqual({ calls: [], deposit: 0n })
  })

  it('counts every key that stays against the most a grant is given', () => {
    const full = ownedGrant({ keys: manyKeys(MAX_GRANT_KEYS) })
    expect(roomForKey(full)).toBe(false)
    expect(() => planAddKey(full, NEW, LIMITS)).toThrow('at most 12 keys')
    const oneHeld = [
      ...manyKeys(MAX_GRANT_KEYS - 1),
      grantKey(NEW, { ...REVOKED, openTickets: 1n }),
    ]
    expect(roomForKey(ownedGrant({ keys: oneHeld }))).toBe(false)
    const oneSpare = [...manyKeys(MAX_GRANT_KEYS - 1), grantKey(testAddress(50), REVOKED)]
    expect(roomForKey(ownedGrant({ keys: oneSpare }))).toBe(true)
  })

  it('fits a group however many revoked keys there are', () => {
    const { calls } = planAddKey(ownedGrant({ keys: manyKeys(40, REVOKED) }), NEW, LIMITS)
    expect(size(calls)).toBe(16)
    expect(names(calls).at(-1)).toBe('addGrantKey')
  })
})

describe('planRevokeKey', () => {
  const agent = testAddress(55)
  // A delete would fail while a request is open, which whoever has the secret
  // can always arrange.
  it('revokes the key, and never deletes it', () => {
    for (const openTickets of [0n, 2n]) {
      const grant = ownedGrant({ keys: [grantKey(agent, { openTickets }), grantKey(NEW)] })
      expect(planRevokeKey(grant, agent)).toEqual({
        calls: [grantCalls.revokeKey('7', agent)],
        deposit: 0n,
      })
    }
  })

  it('sends nothing for one that is revoked, or not there', () => {
    const grant = ownedGrant({ keys: [grantKey(agent, REVOKED)] })
    expect(planRevokeKey(grant, agent).calls).toEqual([])
    expect(planRevokeKey(grant, NEW).calls).toEqual([])
  })
})

describe('planLimits', () => {
  const grant = ownedGrant()
  const now = { expiresAt: NO_LIMIT, dailyLimit: NO_LIMIT, slots: 4n }

  it('reads the requests at once off the deposit, and off what the keys may open', () => {
    const slots = (algoBalance: bigint, ...most: bigint[]) =>
      grantSlots(
        {
          algoBalance,
          keys: most.map((n, i) => grantKey(testAddress(60 + i), { maxOpenTickets: n })),
        },
        MBR,
      )
    expect(slots(4n * MBR, 4n)).toBe(4n)
    expect(slots(4n * MBR - 1n, 4n)).toBe(3n)
    // Lowered while requests were open: what they held is still in there.
    expect(slots(4n * MBR, 1n)).toBe(1n)
    expect(slots(4n * MBR, 1n, 2n)).toBe(2n)
    expect(slots(4n * MBR, NO_LIMIT)).toBe(4n)
    expect(slots(4n * MBR)).toBe(4n)
  })

  // The next secret is given this number, which must not be more than the user
  // last allowed.
  it('goes by the lowest number once every key is stopped, and by none of them before', () => {
    const revoked = (seed: number, maxOpenTickets: bigint) =>
      grantKey(testAddress(seed), { ...REVOKED, maxOpenTickets })
    const slots = (...keys: ReturnType<typeof grantKey>[]) =>
      grantSlots({ algoBalance: 4n * MBR, keys }, MBR)
    expect(slots(revoked(70, 1n))).toBe(1n)
    expect(slots(revoked(70, 3n), revoked(71, 2n))).toBe(2n)
    expect(slots(revoked(70, 8n))).toBe(4n)
    expect(slots(revoked(70, 1n), grantKey(testAddress(71), { maxOpenTickets: 3n }))).toBe(3n)
  })

  it('refuses another number of requests at once while no key can hold it', () => {
    const stopped = ownedGrant({ keys: [grantKey(testAddress(60), REVOKED)] })
    const refused = { calls: [], deposit: 0n, refused: 'no-secret' }
    expect(planLimits(stopped, { slots: 6n }, MBR)).toEqual(refused)
    expect(planLimits(stopped, { slots: 6n, expiresAt: 5n }, MBR)).toEqual(refused)
    expect(names(planLimits(stopped, { slots: 4n, expiresAt: 5n }, MBR).calls)).toEqual([
      'updateGrant',
    ])
  })

  it('sends nothing when nothing changes', () => {
    expect(planLimits(grant, now, MBR)).toEqual({ calls: [], deposit: 0n })
    // Its deposit already holds the key to this number.
    const more = ownedGrant({ keys: [grantKey(testAddress(55), { maxOpenTickets: 8n })] })
    expect(planLimits(more, now, MBR)).toEqual({ calls: [], deposit: 0n })
  })

  it.each([
    ['expiry', { expiresAt: 2_000_000_000n }],
    ['daily limit', { dailyLimit: 1_000_000n }],
  ])('changes the %s, and keeps the other and the operators', (_what, change) => {
    expect(planLimits(grant, { ...now, ...change }, MBR)).toEqual({
      calls: [
        grantCalls.update('7', {
          expiresAt: NO_LIMIT,
          dailyLimit: NO_LIMIT,
          ...change,
          operators: approvedOperators(grant),
        }),
      ],
      deposit: 0n,
    })
  })

  // The dialog can have been open since before another device changed the rest.
  it('leaves what it isn’t given as the chain has it', () => {
    const agent = testAddress(55)
    const moved = ownedGrant({
      expiresAt: 9n,
      algoBalance: MBR,
      keys: [grantKey(agent, { maxOpenTickets: 1n })],
    })
    expect(planLimits(moved, { dailyLimit: 1_000_000n }, MBR)).toEqual({
      calls: [
        grantCalls.update('7', { expiresAt: 9n, dailyLimit: 1_000_000n, operators: [3n, 9n] }),
      ],
      deposit: 0n,
    })
  })

  // Another tool can make a grant that pays anyone, and a new date must not
  // change whom it pays.
  it('leaves a grant that pays any operator so', () => {
    const { calls } = planLimits(ownedGrant({ operators: [] }), { ...now, expiresAt: 5n }, MBR)
    expect(calls).toEqual([
      grantCalls.update('7', { expiresAt: 5n, dailyLimit: NO_LIMIT, operators: [] }),
    ])
  })

  it('pays in the deposit for more requests at once, and lets the keys open them', () => {
    const agent = testAddress(55)
    const limited = grantKey(agent, { dailyLimit: 9n, totalLimit: 10n })
    expect(planLimits(ownedGrant({ keys: [limited] }), { ...now, slots: 6n }, MBR)).toEqual({
      calls: [
        grantCalls.fund('7', { deposit: 2n * MBR }),
        grantCalls.updateKey('7', agent, { ...limited, maxOpenTickets: 6n }),
      ],
      deposit: 2n * MBR,
    })
  })

  it('tops up a deposit that is part way to another request', () => {
    const { deposit } = planLimits(
      ownedGrant({ algoBalance: 4n * MBR + 300n }),
      { ...now, slots: 5n },
      MBR,
    )
    expect(deposit).toBe(MBR - 300n)
  })

  // An agent can have a group that takes deposit out refused, by opening a
  // request just before it, and the limits would not be lowered either.
  it('takes no deposit out with the limits it lowers', () => {
    const agent = testAddress(55)
    const next = { expiresAt: 5n, dailyLimit: 6n, slots: 1n }
    expect(planLimits(ownedGrant({ openTickets: 2n }), next, MBR)).toEqual({
      calls: [
        grantCalls.update('7', { expiresAt: 5n, dailyLimit: 6n, operators: [3n, 9n] }),
        grantCalls.updateKey('7', agent, { ...grantKey(agent), maxOpenTickets: 1n }),
      ],
      deposit: 0n,
    })
  })

  it('pays in nothing to raise a number whose deposit is still there', () => {
    const agent = testAddress(55)
    const key = grantKey(agent, { maxOpenTickets: 1n })
    expect(planLimits(ownedGrant({ keys: [key] }), { slots: 4n }, MBR)).toEqual({
      calls: [grantCalls.updateKey('7', agent, { ...key, maxOpenTickets: 4n })],
      deposit: 0n,
    })
  })

  it('leaves the keys that are revoked, or held to no number', () => {
    const keys = [
      grantKey(testAddress(60), REVOKED),
      grantKey(testAddress(61), { maxOpenTickets: NO_LIMIT }),
    ]
    expect(names(planLimits(ownedGrant({ keys }), { ...now, slots: 6n }, MBR).calls)).toEqual([
      'fundGrant',
    ])
  })

  it('fits a group with every limit changed on a grant with all its keys', () => {
    const full = ownedGrant({ keys: manyKeys(MAX_GRANT_KEYS) })
    const next = { expiresAt: 5n, dailyLimit: 6n, slots: 9n }
    expect(size(planLimits(full, next, MBR).calls)).toBe(16)
  })
})

describe('planSpareDeposit', () => {
  it.each([
    ['all that the new number leaves', 0n, 3n],
    ['only what no open request holds', 2n, 2n],
    ['nothing while they hold it all', 4n, 0n],
  ])('takes out %s', (_what, openTickets, requests) => {
    expect(planSpareDeposit(ownedGrant({ openTickets }), 1n, MBR)).toEqual({
      calls: requests === 0n ? [] : [grantCalls.withdraw('7', { deposit: requests * MBR })],
      deposit: 0n,
    })
  })

  it('leaves less than one request’s worth, which the fee would eat', () => {
    const grant = ownedGrant({ algoBalance: 5n * MBR - 1n })
    expect(planSpareDeposit(grant, 4n, MBR).calls).toEqual([])
    const whole = ownedGrant({ algoBalance: 5n * MBR })
    expect(planSpareDeposit(whole, 4n, MBR).calls).toHaveLength(1)
  })

  it('takes nothing out of one that needs more', () => {
    expect(planSpareDeposit(ownedGrant(), 6n, MBR).calls).toEqual([])
  })
})
