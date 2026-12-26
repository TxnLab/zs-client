/**
 * Making a spending grant of the user's own, and adding USDC to one, through
 * the funding engine sites' grants use (./fund). What differs is here: the
 * grant is a new one or the one named, never one looked for by a site's key;
 * it is recorded under the name the user gave it; and its group carries no
 * note, since a name is not put on chain (./agent-names).
 */
import type { Network } from '../algorand/algod'
import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import { type AgentKeysClient, agentAddresses, requireAccount } from './agent-keys'
import { type GrantRef, forgetGrantName, saveGrantName } from './agent-names'
import { ConnectStoreError } from './app-store'
import { connectCodecs, type ConnectCodecClient } from './connect-codecs'
import {
  type FundCeiling,
  type FundDeps,
  type FundOutcome,
  type FundStage,
  PinnedGrantError,
  runFunding,
} from './fund'
import { fundDepsFor, readNextGrantId } from './fund-chain'
import { type GrantSetup, NO_LIMIT } from './grant-plan'
import { isActive, readOwnedGrantsAtFloor } from './grant-read'
import { GroupExpiredError, GroupNotSentError, GroupRejectedError } from './send-group'

export interface AgentFundArgs {
  mainAddress: string
  /** The session's passkey (hex), whose list on this device the name joins. */
  credentialId: string | null
  client: ConnectCodecClient & AgentKeysClient
  /** Signs as the user's account. */
  sign: (message: Uint8Array) => Promise<Uint8Array>
}

export interface AgentCreateArgs extends AgentFundArgs {
  name: string
  setup: GrantSetup
}

const randomLease = () => crypto.getRandomValues(new Uint8Array(32))

/**
 * The deps for making a grant. Its name is recorded as pending, until `keep`
 * says the grant was made, or `forget` that it was not.
 */
export function agentCreateDeps(
  args: AgentCreateArgs,
): Omit<FundDeps, 'onStage'> & { keep(): Promise<void>; forget(): Promise<void> } {
  const { mainAddress, credentialId, client } = args
  const lease = randomLease()
  const codec = async () => (await connectCodecs(client, mainAddress)).store
  let named: GrantRef | null = null

  async function forget(): Promise<void> {
    if (named === null || credentialId === null) return
    const ref = named
    named = null
    await forgetGrantName(credentialId, ref, await codec())
  }

  async function keep(): Promise<void> {
    if (named === null || credentialId === null) return
    await saveGrantName(credentialId, named, {}, await codec())
  }

  const deps = fundDepsFor(
    {
      setup: args.setup,
      readGrant: async (network) => {
        const { grants } = await readOwnedGrantsAtFloor({ owner: mainAddress, network })
        const id = await readNextGrantId(mainAddress, grants)
        const [agent] = await agentAddresses(client, mainAddress, id, 1)
        return { grant: { id, agent, held: null }, lease }
      },
      // Before anything is signed, as a site's is: the grant would otherwise
      // be one of the user's own without its name.
      record: async (snapshot) => {
        if (credentialId === null) {
          throw new ConnectStoreError('no session credential to keep the name under')
        }
        // Another owner's grant took the number this one was named under.
        await forget()
        const ref = {
          network: snapshot.network,
          escrowAppId: resolveEscrowAppId().toString(),
          grantId: snapshot.grant.id,
        }
        const update = { name: args.name, nextKey: 1, pending: true as const }
        await saveGrantName(credentialId, ref, update, await codec())
        named = ref
        return { note: null }
      },
    },
    args,
  )
  return { ...deps, keep, forget }
}

/** The deps for adding USDC to one of the user's own grants, and to no other. */
export function agentTopUpDeps(
  args: AgentFundArgs & { network: Network; grantId: string },
): Omit<FundDeps, 'onStage'> {
  const { mainAddress, grantId } = args
  const lease = randomLease()
  return fundDepsFor(
    {
      pin: { network: args.network, grantId },
      // No slots: a top-up adds USDC, and leaves the requests at once alone.
      setup: { expiresAt: NO_LIMIT, dailyLimit: NO_LIMIT, slots: 0n },
      readGrant: async (network) => {
        const { grants } = await readOwnedGrantsAtFloor({ owner: mainAddress, network, grantId })
        const held = grants.find((g) => g.grantId === grantId && isActive(g))
        if (held === undefined) throw new PinnedGrantError('switched-off')
        // Another account's signature on this one's payment would be refused,
        // for a reason that sounds worth trying again.
        await requireAccount(args.client, mainAddress)
        return { grant: { id: grantId, agent: held.keys[0]?.agentAddr ?? '', held }, lease }
      },
      record: async () => ({ note: null }),
    },
    args,
  )
}

/** Whether a throw at `stage` proves no group that makes the grant can land. */
const neverMade = (stage: FundStage, err: unknown) =>
  stage !== 'funding' ||
  err instanceof GroupNotSentError ||
  err instanceof GroupRejectedError ||
  err instanceof GroupExpiredError

/**
 * Makes the grant, holding `usdc` and paying `operators`. When it is known not
 * to have been made, its name goes: another device of the user's could make a
 * grant under that number, and it would show here under this name. A group
 * whose fate is not known leaves it pending, until the list finds the grant
 * (loadGrantRows).
 */
export async function runAgentCreate(
  usdc: bigint,
  operators: readonly bigint[],
  ceiling: FundCeiling,
  deps: ReturnType<typeof agentCreateDeps>,
  onStage: (stage: FundStage) => void,
): Promise<FundOutcome> {
  // Best effort: what happened to the money is what the user has to hear.
  const forget = () => deps.forget().catch(() => {})
  // Cast, not inferred: assigned in a callback, which narrowing cannot see.
  let stage = 'checking' as FundStage
  const enter = (next: FundStage) => {
    stage = next
    onStage(next)
  }
  try {
    const outcome = await runFunding(usdc, operators, ceiling, { ...deps, onStage: enter })
    if (outcome.kind === 'funded') await deps.keep().catch(() => {})
    else await forget()
    return outcome
  } catch (err) {
    if (neverMade(stage, err)) await forget()
    throw err
  }
}
