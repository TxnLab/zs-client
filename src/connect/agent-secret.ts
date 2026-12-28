/**
 * Adding another key to a grant of the user's own, for a second agent or in
 * place of one whose secret got out.
 */
import type { GrantKeyLimits } from '@txnlab/zs-proto/grant'

import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import { type AgentKeysClient, agentAddresses, agentKeyNumbers, nextKeyNumber } from './agent-keys'
import { grantNameId, listGrantNames, saveGrantName } from './agent-names'
import { grantSlots, planAddKey } from './agent-plan'
import { connectCodecs, type ConnectCodecClient } from './connect-codecs'
import { type GrantChangeOutcome, type GrantOwnerArgs, changeGrant } from './grant-owner'
import { UNLIMITED_KEY } from './grant-plan'
import type { SendStage } from './send-group'

/** The limits a user can put on one key; the requests at once are the grant's. */
export type SecretLimits = Pick<GrantKeyLimits, 'expiresAt' | 'dailyLimit' | 'totalLimit'>

export interface AddAgentKeyArgs extends GrantOwnerArgs {
  client: ConnectCodecClient & AgentKeysClient
  credentialId: string
}

/** Which key a run added: what its token is derived by, and has to come out as. */
export interface MadeKey {
  grantId: string
  index: number
  agent: string
}

/**
 * Adds the grant's next key. Its number is taken from what the chain shows
 * under the account's lock, and is written down as used before anything is
 * signed: were the key deleted later by another tool, the chain would no longer
 * say that this number had been handed out.
 */
export async function addAgentKey(
  args: AddAgentKeyArgs,
  limits: SecretLimits,
  onSend: (stage: SendStage) => void,
): Promise<{ outcome: GrantChangeOutcome; made: MadeKey | null }> {
  const { client, mainAddress, credentialId, grantId } = args
  const ref = {
    network: args.network,
    escrowAppId: resolveEscrowAppId().toString(),
    grantId,
  }
  // Cast, not inferred: assigned in a callback, which narrowing cannot see.
  let made = null as MadeKey | null
  const outcome = await changeGrant(
    args,
    async (grant, ticketMbr) => {
      const { store } = await connectCodecs(client, mainAddress)
      const names = await listGrantNames(credentialId, store)
      const known = names.find((n) => grantNameId(n) === grantNameId(ref))?.nextKey ?? 0
      const index = nextKeyNumber(await agentKeyNumbers(client, mainAddress, grant), known)
      if (index === null) throw new Error('connect: this grant has used every key number')
      const agent = (await agentAddresses(client, mainAddress, grantId, index + 1))[index]
      const slots = grantSlots(grant, ticketMbr)
      const change = planAddKey(grant, agent, {
        ...UNLIMITED_KEY,
        ...limits,
        // The contract takes no 0, which a grant with its deposit out would give.
        maxOpenTickets: slots > 0n ? slots : 1n,
      })
      await saveGrantName(credentialId, ref, { nextKey: index + 1 }, store)
      made = { grantId, index, agent }
      return change
    },
    onSend,
  )
  return { outcome, made: outcome.kind === 'changed' ? made : null }
}
