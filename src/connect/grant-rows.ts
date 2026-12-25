/**
 * What Settings → App accounts shows for each spending grant the account owns.
 * No React: the rules for what a read means live here, where a test can pin
 * each one.
 *
 * The rows come from chain, every one, and the device's records only name
 * them: a site's key derives from its address, which nothing on chain says.
 * So a grant made on another device, or with another tool, is listed by its
 * number.
 */
import type { OwnedGrantTicket } from '@txnlab/zerosignal'
import algosdk from 'algosdk'

import type { Network } from '../algorand/algod'
import { VaultRequestError } from '../auth/session-client'
import { ConnectStoreError, listConnected } from './app-store'
import { connectCodecs, type ConnectCodecClient } from './connect-codecs'
import { AccountChangedError } from './fund'
import {
  type GrantOffSnapshot,
  grantCallsShortfall,
  grantOffReturns,
  grantOffStep,
} from './grant-off'
import { readOwner } from './grant-owner'
import { type OwnedGrant, approvedOperators, grantServes, isActive } from './grant-read'
import { readOverdueTickets } from './grant-tickets'
import type { Returned } from './revoke'

export type GrantRowState =
  /** Its key works. */
  | 'on'
  /** Still active, but no key on it can spend: revoked or expired one by one. */
  | 'stopped'
  /** Switched off; the rest waits for an open request. */
  | 'waiting'
  /** Switched off, and something can come back now. */
  | 'ready'

export interface GrantRow {
  /** Decimal. */
  grantId: string
  /** The site it was made for, when a record on this device says. */
  origin: string | null
  /** This device's records could not be read, so no row has its site. */
  recordsUnread?: true
  state: GrantRowState
  /** Base units of USDC the app can still spend. */
  usdc: bigint
  openTickets: bigint
  /** Of those, the ones past their deadline, each of which this account can end. */
  overdue: readonly OwnedGrantTicket[]
  /** The operators it pays; empty when it pays any. */
  operators: readonly bigint[]
  /**
   * What a switch-off, or the rest of one, brings back now, but for the USDC
   * the overdue requests hold: how much of it returns is not known here.
   */
  backNow: Returned
  /** µALGO that comes back only once the open requests still in time end. */
  backLater: bigint
  /** It holds USDC the user's account is not opted in to receive. */
  usdcStuck: boolean
  /** µALGO the account is short of for the next group; 0n when it can pay. */
  shortfall: bigint
}

/** The row for one read of the account and its grant. */
export function grantRowOf(
  s: GrantOffSnapshot & { grant: OwnedGrant },
  origin: string | null,
  overdue: readonly OwnedGrantTicket[] = [],
  nowMs: number = Date.now(),
): GrantRow {
  const { grant } = s
  const step = grantOffStep(s)
  // The run ends the overdue ones before it takes anything out.
  const inTime = grant.openTickets - BigInt(overdue.length)
  const returns = grantOffReturns({
    ...s,
    grant: { ...grant, openTickets: inTime > 0n ? inTime : 0n },
  })
  let state: GrantRowState
  if (isActive(grant)) {
    state = grant.keys.some((k) => grantServes(grant, k.agentAddr, nowMs)) ? 'on' : 'stopped'
  } else {
    state = step.kind === 'wait' ? 'waiting' : 'ready'
  }
  return {
    grantId: grant.grantId,
    origin,
    state,
    usdc: grant.usdcBalance,
    openTickets: grant.openTickets,
    overdue,
    operators: approvedOperators(grant),
    backNow: returns.now,
    backLater: returns.later,
    usdcStuck: grant.usdcBalance > 0n && s.main.usdc === null,
    shortfall: 'calls' in step ? grantCallsShortfall(s, step.calls) : 0n,
  }
}

export interface GrantRowsClient extends ConnectCodecClient {
  connectGrantKeys(
    origin: string,
    grantIds: string[],
  ): Promise<{ keys: Uint8Array[]; lease: Uint8Array }>
}

/** Which site each grant was made for, of the sites this device has a record of. */
async function siteNames(
  client: GrantRowsClient,
  mainAddress: string,
  origins: Iterable<string>,
  grants: readonly OwnedGrant[],
): Promise<Map<string, string>> {
  const ids = grants.map((g) => g.grantId)
  const names = new Map<string, string>()
  for (const origin of new Set(origins)) {
    let keys: Uint8Array[]
    try {
      ;({ keys } = await client.connectGrantKeys(origin, ids))
    } catch (err) {
      // One origin the worker refuses must not cost the others their names.
      if (err instanceof VaultRequestError && err.kind === 'invalid-connect-request') continue
      throw err
    }
    keys.forEach((key, i) => {
      const agent = algosdk.encodeAddress(key)
      if (grants[i].keys.some((k) => k.agentAddr === agent)) names.set(ids[i], origin)
    })
  }
  // The worker answers for whichever account is loaded when it is asked.
  // Another's keys are on none of these grants, and every row would lose its
  // name.
  const { publicKey } = await client.status()
  if (publicKey === null || algosdk.encodeAddress(publicKey) !== mainAddress) {
    throw new AccountChangedError()
  }
  return names
}

/** Every grant the account owns on this build's escrow: the named ones first, by name. */
export async function loadGrantRows(args: {
  client: GrantRowsClient
  mainAddress: string
  credentialId: string
  network: Network
}): Promise<GrantRow[]> {
  const { client, mainAddress, credentialId, network } = args
  const { main, grants, ticketMbr, minFee } = await readOwner({ network, mainAddress })
  if (grants.length === 0) return []
  const { store } = await connectCodecs(client, mainAddress)
  // Only names come from the device's list. Without it a grant is listed by its
  // number, and can still be switched off.
  const listed = await listConnected(credentialId, store).catch((err) => {
    if (err instanceof ConnectStoreError) return null
    throw err
  })
  const { cards, grants: records } = listed ?? { cards: [], grants: [] }
  // A site with an old account has a grant as well once it has connected again.
  const origins = [...records, ...cards].filter((r) => r.network === network).map((r) => r.origin)
  const names = await siteNames(client, mainAddress, origins, grants)
  const rows = await Promise.all(
    grants.map(async (grant) => {
      // Without them the row only offers less: a request that is stuck is
      // counted as open either way.
      const overdue =
        grant.openTickets > 0n
          ? await readOverdueTickets({ owner: mainAddress, grantId: grant.grantId }).catch(() => [])
          : []
      const row = grantRowOf(
        { main, grant, ticketMbr, minFee },
        names.get(grant.grantId) ?? null,
        overdue,
      )
      return listed === null ? { ...row, recordsUnread: true as const } : row
    }),
  )
  return rows.sort((a, b) => {
    if (a.origin === null || b.origin === null) {
      if (a.origin === b.origin) return BigInt(a.grantId) < BigInt(b.grantId) ? -1 : 1
      return a.origin === null ? 1 : -1
    }
    return a.origin.localeCompare(b.origin)
  })
}
