/**
 * Which keys on a grant are the user's own agents' (./agent-key), and the
 * token of one. The chain lists a key by its address alone; the worker says
 * which addresses are the user's, and in what order they were handed out.
 */
import { newGrantToken } from '@txnlab/zerosignal'
import algosdk from 'algosdk'

import { resolveAlgodConfig, zsNetwork } from '../algorand/algod'
import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import { MAX_AGENT_KEYS } from './agent-key'
import { AccountChangedError } from './fund'
import type { OwnedGrant } from './grant-read'

/** The worker's calls about an agent's keys that hand none out. */
export interface AgentKeysClient {
  status(): Promise<{ publicKey: Uint8Array | null }>
  connectAgentKeys(grantId: string, from: number, count: number): Promise<Uint8Array[]>
}

/** Keys asked for first. Nearly every grant has a few, and all of its are among these. */
const FIRST_KEYS = 8

// Addresses by account and grant, from key 0 on. A grant that is no agent's has
// every number derived before that is known, which is worth doing once.
const known = new Map<string, string[]>()

export function resetAgentAddressesForTests(): void {
  known.clear()
}

/**
 * Throws unless `mainAddress` is the account the worker has loaded. The worker
 * answers for whichever one that is, and another tab can load a different one,
 * whose keys are on none of this one's grants.
 */
export async function requireAccount(
  client: Pick<AgentKeysClient, 'status'>,
  mainAddress: string,
): Promise<void> {
  const { publicKey } = await client.status()
  if (publicKey === null || algosdk.encodeAddress(publicKey) !== mainAddress) {
    throw new AccountChangedError()
  }
}

/** The addresses of keys 0 to `count - 1` on the grant. */
export async function agentAddresses(
  client: AgentKeysClient,
  mainAddress: string,
  grantId: string,
  count: number,
): Promise<string[]> {
  const at = `${mainAddress}:${grantId}`
  const have = known.get(at) ?? []
  if (have.length >= count) return have.slice(0, count)
  const more = await client.connectAgentKeys(grantId, have.length, count - have.length)
  await requireAccount(client, mainAddress)
  if (more.length !== count - have.length) {
    throw new Error(`connect: ${more.length} agent keys, not ${count - have.length}`)
  }
  const all = [...have, ...more.map((key) => algosdk.encodeAddress(key))]
  known.set(at, all)
  return all
}

/** The number of each of the grant's keys that is one of the user's agents', by address. */
export async function agentKeyNumbers(
  client: AgentKeysClient,
  mainAddress: string,
  grant: Pick<OwnedGrant, 'grantId' | 'keys'>,
): Promise<Map<string, number>> {
  const numbers = new Map<string, number>()
  const on = new Set(grant.keys.map((k) => k.agentAddr))
  if (on.size === 0) return numbers
  for (const count of [FIRST_KEYS, MAX_AGENT_KEYS]) {
    const addresses = await agentAddresses(client, mainAddress, grant.grantId, count)
    addresses.forEach((address, i) => {
      if (on.has(address)) numbers.set(address, i)
    })
    if (numbers.size === on.size) break
  }
  return numbers
}

/**
 * The number the grant's next key gets: past every one on the grant, and past
 * every one this device knows was. Null when there are none left.
 */
export function nextKeyNumber(numbers: ReadonlyMap<string, number>, known: number): number | null {
  const next = Math.max(known, ...[...numbers.values()].map((n) => n + 1))
  return next < MAX_AGENT_KEYS ? next : null
}

export interface AgentSeedClient {
  connectAgentSeed(
    grantId: string,
    index: number,
  ): Promise<{ seed: Uint8Array; publicKey: Uint8Array }>
}

/**
 * The token of key `index` on the grant: all an agent needs to spend from it.
 * Only after a fresh UV assertion, and only for a key the chain shows on the
 * grant as `agent`. The caller shows it and keeps it nowhere else.
 */
export async function agentToken(
  client: AgentSeedClient,
  grantId: string,
  index: number,
  agent: string,
): Promise<string> {
  const { seed } = await client.connectAgentSeed(grantId, index)
  let made: ReturnType<typeof newGrantToken>
  try {
    made = newGrantToken(zsNetwork(resolveAlgodConfig(), resolveEscrowAppId()), grantId, seed)
  } finally {
    seed.fill(0)
  }
  // Another account's seed, loaded in another tab meanwhile: its key is on no
  // grant of this one's.
  if (made.agent !== agent) throw new AccountChangedError()
  return made.token
}
