// Spending grants as the escrow's boxes hold them, for the Connect tests.

import { grantBoxKey, grantKeyBoxKey, type GrantKeyRecord } from '@txnlab/zs-proto/escrow'
import algosdk from 'algosdk'

import type { OwnedGrant } from '../connect/grant-read'

export const NO_LIMIT = 0xffff_ffff_ffff_ffffn

export const testAddress = (fill: number): string =>
  algosdk.encodeAddress(new Uint8Array(32).fill(fill))

export function grantKey(agentAddr: string, over: Partial<GrantKeyRecord> = {}): GrantKeyRecord {
  return {
    grantId: 7n,
    agentAddr,
    status: 1,
    expiresAt: NO_LIMIT,
    maxPerTicket: NO_LIMIT,
    dailyLimit: NO_LIMIT,
    windowStart: 0n,
    windowSpent: 0n,
    totalLimit: NO_LIMIT,
    totalSpent: 0n,
    maxOpenTickets: 4n,
    openTickets: 0n,
    reservedSlots: new Uint8Array(32),
    ...over,
  }
}

export interface OwnedGrantOverrides extends Omit<Partial<OwnedGrant>, 'operators' | 'grantId'> {
  /** The approved ids; the empty slots are filled in. */
  operators?: bigint[]
}

/** Grant 7, as Connect makes one: $0.25, room for four tickets, one key, two operators. */
export function ownedGrant(over: OwnedGrantOverrides = {}): OwnedGrant {
  const { operators = [3n, 9n], id = 7n, keys = [grantKey(testAddress(55))], ...rest } = over
  return {
    id,
    grantId: id.toString(),
    ownerAddr: testAddress(1),
    status: 1,
    usdcBalance: 250_000n,
    algoBalance: 461_200n,
    openTickets: 0n,
    keyCount: BigInt(keys.length),
    expiresAt: NO_LIMIT,
    dailyLimit: NO_LIMIT,
    windowStart: 0n,
    windowSpent: 0n,
    operators: Array.from({ length: 8 }, (_, i) => operators[i] ?? 0n),
    reservedSlots: new Uint8Array(32),
    keys: keys.map((key) => ({ ...key, grantId: id })),
    ...rest,
  }
}

function bytes(...parts: (Uint8Array | bigint | number)[]): Uint8Array {
  const out: number[] = []
  for (const part of parts) {
    if (typeof part === 'number') out.push(part)
    else if (typeof part === 'bigint') {
      for (let shift = 56n; shift >= 0n; shift -= 8n) out.push(Number((part >> shift) & 0xffn))
    } else out.push(...part)
  }
  return Uint8Array.from(out)
}

/** The boxes a grant and its keys are kept in, the grant's own first. */
export function grantBoxes(g: OwnedGrant): { name: Uint8Array; value: Uint8Array }[] {
  const own = bytes(
    algosdk.decodeAddress(g.ownerAddr).publicKey,
    g.status,
    g.usdcBalance,
    g.algoBalance,
    g.openTickets,
    g.keyCount,
    g.expiresAt,
    g.dailyLimit,
    g.windowStart,
    g.windowSpent,
    ...g.operators,
    g.reservedSlots,
  )
  return [
    { name: grantBoxKey(g.id), value: own },
    ...g.keys.map((k) => ({
      name: grantKeyBoxKey(g.id, k.agentAddr),
      value: bytes(
        k.status,
        k.expiresAt,
        k.maxPerTicket,
        k.dailyLimit,
        k.windowStart,
        k.windowSpent,
        k.totalLimit,
        k.totalSpent,
        k.maxOpenTickets,
        k.openTickets,
        k.reservedSlots,
      ),
    })),
  ]
}
