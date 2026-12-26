/**
 * The chain side of what Settings does to a grant the user owns: the one read
 * a switch-off or a change to the grant plans from, and the sends.
 */
import { type GrantCall, grantCalls } from '@txnlab/zerosignal'
import algosdk from 'algosdk'

import type { Network } from '../algorand/algod'
import { resolveTicketMbr, resolveUsdcAssetId } from '../algorand/escrow'
import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import type { GrantChange } from './agent-plan'
import { type CardSnapshot, checkedMinFee, readAccount, readCheckedParams } from './chain'
import { type GrantOffDeps, type GrantOffSnapshot, grantCallsShortfall } from './grant-off'
import { paysOperators, withOperators } from './grant-plan'
import { type OwnedGrant, isActive, readOwnedGrants } from './grant-read'
import { sendGrantCalls } from './grant-send'
import { endTickets, readOverdueTickets } from './grant-tickets'
import { RevokeReadRefusedError } from './revoke'
import { readAtOrAfter, readRevokeFloor } from './revoke-floor'
import type { SendStage } from './send-group'

export interface GrantOwnerArgs {
  network: Network
  /** The user's account: the session's, when the row was read. */
  mainAddress: string
  grantId: string
  client: { status(): Promise<{ publicKey: Uint8Array | null }> }
  /** Signs as the user's account. */
  sign: (message: Uint8Array) => Promise<Uint8Array>
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** The account and its grants (or only `grantId`), all from a round at or past the floor. */
export async function readOwner(args: {
  network: Network
  mainAddress: string
  grantId?: string
  minRound?: bigint
}): Promise<{ main: CardSnapshot; grants: OwnedGrant[]; ticketMbr: bigint; minFee: bigint }> {
  const { network, mainAddress, grantId } = args
  // First: on another network the account owns no grant, and none reads as
  // every one of them closed.
  const minFee = checkedMinFee(await readCheckedParams(network))
  const ids = { usdcAssetId: await resolveUsdcAssetId(), escrowAppId: resolveEscrowAppId() }
  const floor = readRevokeFloor(network, mainAddress)
  const minRound = args.minRound !== undefined && args.minRound > floor ? args.minRound : floor
  const [[main, { grants }], ticketMbr] = await Promise.all([
    readAtOrAfter(
      () =>
        Promise.all([
          readAccount(mainAddress, ids),
          readOwnedGrants({ owner: mainAddress, ...(grantId !== undefined && { grantId }) }),
        ]),
      ([account, owned]) => [account.round, owned.round],
      minRound,
      sleep,
      { isFinal: () => true },
    ),
    resolveTicketMbr(),
  ])
  return { main, grants, ticketMbr, minFee }
}

async function readSnapshot(args: GrantOwnerArgs, minRound: bigint): Promise<GrantOffSnapshot> {
  // The worker signs as whichever account is loaded when it is asked, and
  // another tab can load a different one.
  const { publicKey } = await args.client.status()
  if (publicKey === null || algosdk.encodeAddress(publicKey) !== args.mainAddress) {
    throw new RevokeReadRefusedError('account-changed')
  }
  const { main, grants, ticketMbr, minFee } = await readOwner({ ...args, minRound })
  return { main, grant: grants[0] ?? null, ticketMbr, minFee }
}

const send = (
  args: GrantOwnerArgs,
  calls: readonly GrantCall[],
  s: GrantOffSnapshot,
  onSend: (stage: SendStage) => void,
) =>
  sendGrantCalls(calls, {
    network: args.network,
    owner: args.mainAddress,
    sign: args.sign,
    minFee: s.minFee,
    onSend,
  })

/** Refunds the grant's tickets no node will answer any more; how many ended. */
export async function releaseTickets(args: GrantOwnerArgs): Promise<number> {
  // First: a node on another network holds none of these tickets.
  const minFee = checkedMinFee(await readCheckedParams(args.network))
  return endTickets({
    network: args.network,
    owner: args.mainAddress,
    sign: args.sign,
    minFee,
    tickets: await readOverdueTickets({ owner: args.mainAddress, grantId: args.grantId }),
  })
}

export function grantOffDeps(args: GrantOwnerArgs): Omit<GrantOffDeps, 'onStage'> {
  return {
    readSnapshot: (minRound) => readSnapshot(args, minRound),
    send: (calls, s, onSend) => send(args, calls, s, onSend),
    endStuck: () => releaseTickets(args).catch(() => 0),
  }
}

export type GrantChangeOutcome =
  | { kind: 'changed' }
  /** The grant was already so. */
  | { kind: 'nothing-to-do' }
  | { kind: 'refused'; reason: 'needs-algo'; shortfall: bigint }
  | { kind: 'refused'; reason: 'switched-off' | 'account-changed' | 'costs-more' | 'no-secret' }

/**
 * Sends the group `plan` makes for the grant as the chain shows it now. Only
 * for a grant that is on: a switched-off one takes no change. `maxDeposit` is
 * the µALGO the user was shown going in, for a plan whose deposit can grow.
 */
export async function changeGrant(
  args: GrantOwnerArgs,
  plan: (grant: OwnedGrant, ticketMbr: bigint) => GrantChange | Promise<GrantChange>,
  onSend: (stage: SendStage) => void,
  maxDeposit?: bigint,
): Promise<GrantChangeOutcome> {
  let s: GrantOffSnapshot
  try {
    s = await readSnapshot(args, 0n)
  } catch (err) {
    if (err instanceof RevokeReadRefusedError) return { kind: 'refused', reason: 'account-changed' }
    throw err
  }
  const { grant } = s
  if (grant === null || !isActive(grant)) return { kind: 'refused', reason: 'switched-off' }
  const { calls, deposit, refused } = await plan(grant, s.ticketMbr)
  if (refused !== undefined) return { kind: 'refused', reason: refused }
  if (calls.length === 0) return { kind: 'nothing-to-do' }
  if (maxDeposit !== undefined && deposit > maxDeposit) {
    return { kind: 'refused', reason: 'costs-more' }
  }
  const shortfall = grantCallsShortfall(s, calls, deposit)
  if (shortfall > 0n) return { kind: 'refused', reason: 'needs-algo', shortfall }
  await send(args, calls, s, onSend)
  return { kind: 'changed' }
}

/** Has the grant pay `operators`, and leaves its other terms as they are. */
export function changeOperators(
  args: GrantOwnerArgs,
  operators: readonly bigint[],
  onSend: (stage: SendStage) => void,
): Promise<GrantChangeOutcome> {
  return changeGrant(
    args,
    (grant) => ({
      calls: paysOperators(grant, operators)
        ? []
        : [grantCalls.update(grant.grantId, withOperators(grant, operators))],
      deposit: 0n,
    }),
    onSend,
  )
}
