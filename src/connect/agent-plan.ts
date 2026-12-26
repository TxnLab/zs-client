/**
 * What it takes to change a grant the user made for an agent: the calls for one
 * atomic group, from what the chain shows. An empty group is a change already
 * made. Making the grant and adding USDC to it are ./grant-plan's.
 *
 * Pure. The calls are the SDK's.
 */
import { type GrantCall, GRANT_KEY_MBR, grantCalls } from '@txnlab/zerosignal'
import { GRANT_STATUS_ACTIVE } from '@txnlab/zs-proto/escrow'
import type { GrantKeyLimits } from '@txnlab/zs-proto/grant'

import { type GrantSetup, NO_LIMIT } from './grant-plan'
import { type OwnedGrant, approvedOperators, freeDeposit } from './grant-read'

/**
 * The most keys a grant is given here. A change to the requests at once updates
 * every key in one group of 16 transactions, 4 of which the grant's own part
 * can take.
 */
export const MAX_GRANT_KEYS = 12

/** The transactions of a group that adds a key which are left for deleting others. */
const DELETES_BESIDE_ADD = 14

export interface GrantChange {
  calls: readonly GrantCall[]
  /** µALGO the group pays into the escrow, beside its fee. */
  deposit: bigint
  /** Why it can't be made, which then sends nothing. */
  refused?: 'no-secret'
}

const NOTHING: GrantChange = { calls: [], deposit: 0n }

const isKeyActive = (key: { status: number }) => key.status === GRANT_STATUS_ACTIVE

/**
 * The requests at once the grant is set to: as many as one of its keys may have
 * open, and no more than its deposit has room for. The deposit alone doesn't
 * say: what an open request holds of it stays when the number is lowered.
 *
 * With every key stopped it is the lowest one of them had, so that the next key
 * isn't given more than the user last allowed. Only the keys active at the time
 * were set to that, and the chain doesn't say which was stopped last.
 */
export function grantSlots(
  grant: Pick<OwnedGrant, 'algoBalance' | 'keys'>,
  ticketMbr: bigint,
): bigint {
  const room = grant.algoBalance / ticketMbr
  const mayOpen = (keys: typeof grant.keys) => keys.map((key) => key.maxOpenTickets)
  const active = mayOpen(grant.keys.filter(isKeyActive))
  const set =
    active.length > 0
      ? active.reduce((max, n) => (n > max ? n : max))
      : mayOpen(grant.keys).reduce((min, n) => (n < min ? n : min), room)
  return set < room ? set : room
}

/** What a grant holds for its requests, in µALGO. */
export interface GrantDeposit {
  deposit: bigint
  /** Of that, what no open request holds. */
  freeDeposit: bigint
  /** What each request takes. */
  ticketMbr: bigint
}

/**
 * What room for `slots` requests does to the deposit: µALGO to pay in, to take
 * out now, and to take out only once open requests have ended. Less than one
 * request's worth is left where it is.
 */
export function depositChange(
  d: GrantDeposit,
  slots: bigint,
): { add: bigint; back: bigint; held: bigint } {
  const want = slots * d.ticketMbr
  if (want > d.deposit) return { add: want - d.deposit, back: 0n, held: 0n }
  const spare = d.deposit - want
  const worth = (amount: bigint) => (amount < d.ticketMbr ? 0n : amount)
  const back = worth(spare < d.freeDeposit ? spare : d.freeDeposit)
  return { add: 0n, back, held: worth(spare - back) }
}

export const grantDeposit = (grant: OwnedGrant, ticketMbr: bigint): GrantDeposit => ({
  deposit: grant.algoBalance,
  freeDeposit: freeDeposit(grant, ticketMbr),
  ticketMbr,
})

/** The keys that count against MAX_GRANT_KEYS once those that can go have. */
const kept = (grant: OwnedGrant) =>
  grant.keys.filter((key) => isKeyActive(key) || key.openTickets > 0n)

export const roomForKey = (grant: OwnedGrant): boolean => kept(grant).length < MAX_GRANT_KEYS

/**
 * Adds `agent`'s key, and deletes the revoked ones no request holds, whose
 * deposit comes back. They can only go now that a later key is there: the last
 * number used is read off the grant's keys (./agent-keys), and a number used
 * twice would make a revoked secret work again.
 */
export function planAddKey(grant: OwnedGrant, agent: string, limits: GrantKeyLimits): GrantChange {
  if (grant.keys.some((key) => key.agentAddr === agent)) return NOTHING
  if (!roomForKey(grant)) throw new Error(`connect: a grant has at most ${MAX_GRANT_KEYS} keys`)
  const gone = grant.keys
    .filter((key) => !isKeyActive(key) && key.openTickets === 0n)
    .slice(0, DELETES_BESIDE_ADD)
  return {
    calls: [
      ...gone.map((key) => grantCalls.deleteKey(grant.grantId, key.agentAddr)),
      grantCalls.addKey(grant.grantId, agent, limits),
    ],
    deposit: GRANT_KEY_MBR,
  }
}

/**
 * Stops one key. Revoked and not deleted, though deleting would return its
 * deposit: an open request blocks a delete, which whoever holds the key could
 * keep up, and nothing blocks a revoke.
 */
export function planRevokeKey(grant: OwnedGrant, agent: string): GrantChange {
  const key = grant.keys.find((k) => k.agentAddr === agent)
  if (key === undefined || !isKeyActive(key)) return NOTHING
  return { calls: [grantCalls.revokeKey(grant.grantId, agent)], deposit: 0n }
}

/** The limits the user changed. What is absent stays as the chain has it. */
export type LimitsChange = Partial<GrantSetup>

/**
 * Sets what `change` has of the grant's expiry, daily limit and requests at
 * once. It takes no deposit out, even when there is more than the new number
 * needs: that is planSpareDeposit's, in a group of its own. The active keys hold
 * the requests at once, so with none left there is no setting them. The dialog
 * doesn't offer it then, but the last can be stopped while it is open.
 */
export function planLimits(
  grant: OwnedGrant,
  change: LimitsChange,
  ticketMbr: bigint,
): GrantChange {
  const id = grant.grantId
  const { expiresAt = grant.expiresAt, dailyLimit = grant.dailyLimit, slots } = change
  const calls: GrantCall[] = []
  if (expiresAt !== grant.expiresAt || dailyLimit !== grant.dailyLimit) {
    calls.push(
      grantCalls.update(id, { expiresAt, dailyLimit, operators: approvedOperators(grant) }),
    )
  }
  if (slots === undefined || slots === grantSlots(grant, ticketMbr)) return { calls, deposit: 0n }
  const active = grant.keys.filter(isKeyActive)
  if (active.length === 0) return { ...NOTHING, refused: 'no-secret' }
  const { add } = depositChange(grantDeposit(grant, ticketMbr), slots)
  if (add > 0n) calls.push(grantCalls.fund(id, { deposit: add }))
  // The keys too, or they would keep to the old number, or ask for a request
  // the deposit no longer backs.
  for (const key of active) {
    if (key.maxOpenTickets === slots || key.maxOpenTickets === NO_LIMIT) continue
    calls.push(grantCalls.updateKey(id, key.agentAddr, { ...key, maxOpenTickets: slots }))
  }
  return { calls, deposit: add }
}

/**
 * Takes out the deposit that `slots` requests don't need and no open one holds.
 * Never with another change: an agent can have any group that takes deposit out
 * refused, by opening a request just before it.
 */
export function planSpareDeposit(grant: OwnedGrant, slots: bigint, ticketMbr: bigint): GrantChange {
  const { back } = depositChange(grantDeposit(grant, ticketMbr), slots)
  if (back === 0n) return NOTHING
  return { calls: [grantCalls.withdraw(grant.grantId, { deposit: back })], deposit: 0n }
}
