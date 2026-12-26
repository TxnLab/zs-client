/**
 * What Settings → App accounts shows for each spending grant the account owns.
 * No React: the rules for what a read means live here, where a test can pin
 * each one.
 *
 * The rows come from chain, every one, and the device's records only name
 * them: a site's key derives from its address, which nothing on chain says.
 * So a grant made on another device, or with another tool, is listed by its
 * number. One the user made here for an agent of their own is known by its
 * keys on any of their devices, with or without its name.
 */
import type { OwnedGrantTicket } from '@txnlab/zerosignal'
import { GRANT_STATUS_ACTIVE } from '@txnlab/zs-proto/escrow'
import algosdk from 'algosdk'

import type { Network } from '../algorand/algod'
import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import { VaultRequestError } from '../auth/session-client'
import { MAX_AGENT_KEYS } from './agent-key'
import { type AgentKeysClient, agentKeyNumbers, nextKeyNumber } from './agent-keys'
import { type GrantName, grantNamesChanged, listGrantNames, saveGrantName } from './agent-names'
import { type GrantDeposit, grantDeposit, grantSlots, roomForKey } from './agent-plan'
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

/** One of the keys on a grant of the user's own: the secret an agent was given. */
export interface AgentKeyRow {
  /** Its number, from 0; null for one another tool added, whose secret can't be shown. */
  index: number | null
  agent: string
  /** By the key alone: one that works can still be on a grant that has ended. */
  state: 'works' | 'spent' | 'expired' | 'revoked'
  /** Base units of USDC, what its open requests hold included. */
  spent: bigint
  /** Unix seconds, or NO_LIMIT. */
  expiresAt: bigint
  dailyLimit: bigint
  totalLimit: bigint
}

/** What a row has besides, when the grant is one the user made for an agent of their own. */
export interface AgentGrant extends GrantDeposit {
  /** The user's name for it; empty when this device has none. */
  name: string
  /** In the order they were made, those of other tools last. */
  keys: readonly AgentKeyRow[]
  expiresAt: bigint
  dailyLimit: bigint
  expired: boolean
  /** The requests that can be open at once. */
  slots: bigint
  /** The number its next secret gets; null when it can't have another. */
  nextKey: number | null
}

export interface GrantRow {
  /** Decimal. */
  grantId: string
  /** The site it was made for, when a record on this device says. */
  origin: string | null
  /** Set for a grant the user made themselves, which has no site. */
  agent?: AgentGrant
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

/** `numbers`: of the grant's keys, the ones the user's agents hold (./agent-keys). */
export function agentGrantOf(
  grant: OwnedGrant,
  numbers: ReadonlyMap<string, number>,
  record: Pick<GrantName, 'name' | 'nextKey'> | null,
  ticketMbr: bigint,
  nowMs: number = Date.now(),
): AgentGrant {
  const now = BigInt(Math.floor(nowMs / 1000))
  const keys = grant.keys.map((key): AgentKeyRow => {
    let state: AgentKeyRow['state'] = key.totalSpent < key.totalLimit ? 'works' : 'spent'
    if (key.expiresAt <= now) state = 'expired'
    if (key.status !== GRANT_STATUS_ACTIVE) state = 'revoked'
    return {
      index: numbers.get(key.agentAddr) ?? null,
      agent: key.agentAddr,
      state,
      spent: key.totalSpent,
      expiresAt: key.expiresAt,
      dailyLimit: key.dailyLimit,
      totalLimit: key.totalLimit,
    }
  })
  const last = (key: AgentKeyRow) => key.index ?? MAX_AGENT_KEYS
  keys.sort((a, b) => last(a) - last(b) || (a.agent < b.agent ? -1 : 1))
  return {
    name: record?.name ?? '',
    keys,
    expiresAt: grant.expiresAt,
    dailyLimit: grant.dailyLimit,
    expired: grant.expiresAt <= now,
    slots: grantSlots(grant, ticketMbr),
    ...grantDeposit(grant, ticketMbr),
    nextKey: roomForKey(grant) ? nextKeyNumber(numbers, record?.nextKey ?? 0) : null,
  }
}

export interface GrantRowsClient extends ConnectCodecClient, AgentKeysClient {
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

/**
 * Every grant the account owns on this build's escrow: the sites' first, by
 * name, then the ones no record on this device names, then the user's own.
 */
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
  const unread = (err: unknown) => {
    if (err instanceof ConnectStoreError) return null
    throw err
  }
  const listed = await listConnected(credentialId, store).catch(unread)
  const { cards, grants: records } = listed ?? { cards: [], grants: [] }
  const escrowAppId = resolveEscrowAppId().toString()
  const own = new Map(
    ((await listGrantNames(credentialId, store).catch(unread)) ?? [])
      .filter((n) => n.network === network && n.escrowAppId === escrowAppId)
      .map((n) => [n.grantId, n]),
  )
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
      const origin = names.get(grant.grantId) ?? null
      const row = grantRowOf({ main, grant, ticketMbr, minFee }, origin, overdue)
      if (origin === null) {
        const numbers = await agentKeyNumbers(client, mainAddress, grant)
        const record = own.get(grant.grantId) ?? null
        // By its keys, as a site's is, and never by the record alone: that can
        // be of a number another grant of the user's got in the end. Only one
        // whose every key another tool deleted has nothing better.
        if (numbers.size > 0 || (record !== null && grant.keys.length === 0)) {
          // The tab that made it may have closed, or not learned that it had.
          if (numbers.size > 0 && record?.pending) {
            await saveGrantName(credentialId, record, {}, store).then(grantNamesChanged, () => {})
          }
          return { ...row, agent: agentGrantOf(grant, numbers, record, ticketMbr) }
        }
      }
      return listed === null ? { ...row, recordsUnread: true as const } : row
    }),
  )
  const group = (row: GrantRow) => (row.agent ? 2 : row.origin === null ? 1 : 0)
  // A grant with no name goes after the ones that have.
  const name = (row: GrantRow) => row.origin ?? (row.agent?.name || '\uffff')
  return rows.sort(
    (a, b) =>
      group(a) - group(b) ||
      name(a).localeCompare(name(b)) ||
      (BigInt(a.grantId) < BigInt(b.grantId) ? -1 : 1),
  )
}
