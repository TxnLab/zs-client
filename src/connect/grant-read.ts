/**
 * The spending grants an account owns, read from the escrow app's boxes, each
 * with its keys and the round it was read at.
 *
 * Always a listing, also for the one box of a known grant: a listing that
 * holds nothing still says which round it is from, while a box read answers a
 * missing box with a 404, which a gateway's error can imitate. A grant wrongly
 * read as gone would be made a second time.
 */
import { type Network, getAlgodClient } from '../algorand/algod'
import {
  type GrantKeyRecord,
  type GrantRecord,
  GRANT_STATUS_ACTIVE,
  decodeGrantKeyRecord,
  decodeGrantRecord,
  grantBoxKey,
  grantBoxPrefix,
  grantIdFromBoxName,
  grantKeyBoxPrefixForGrant,
  grantKeyView,
  grantView,
} from '@txnlab/zs-proto/escrow'
import { checkGrantStanding } from '@txnlab/zs-proto/grant'
import algosdk from 'algosdk'

import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import { ConnectChainReadError, withTimeout } from './chain'
import { readAtOrAfter, readRevokeFloor } from './revoke-floor'

const READ_TIMEOUT_MS = 15_000
const PAGE_BOXES = 1_000
const ADDRESS_BYTES = 32

/** A grant and every key on it. */
export interface OwnedGrant extends GrantRecord {
  /** As the token and the SDK spell it: decimal. */
  grantId: string
  keys: GrantKeyRecord[]
}

export interface GrantsRead {
  /** Lowest id first. */
  grants: OwnedGrant[]
  /** The earliest round any part of this was read at. */
  round: bigint
}

async function listBoxes(
  algod: algosdk.Algodv2,
  appId: bigint,
  prefix: Uint8Array,
): Promise<{ round: bigint; boxes: { name: Uint8Array; value: Uint8Array }[] }> {
  const boxes: { name: Uint8Array; value: Uint8Array }[] = []
  let round: bigint | null = null
  let next: string | undefined
  do {
    let request = algod.getApplicationBoxes(appId).prefix(prefix).include('values')
    request = request.limit(PAGE_BOXES)
    if (next !== undefined) request = request.next(next)
    const page = await withTimeout(request.do(), READ_TIMEOUT_MS)
    // algosdk decodes any JSON object as a page and fills a missing list with
    // an empty one, so a gateway's error body served with a 200 would read as
    // an account with no grants. Only algod says which round it read.
    const readAt = BigInt(page.round ?? 0)
    if (readAt <= 0n) {
      throw new ConnectChainReadError('algod did not answer for the escrow’s grants')
    }
    if (round === null || readAt < round) round = readAt
    for (const box of page.boxes) {
      if (box.value === undefined) {
        throw new ConnectChainReadError('this algod does not list box values')
      }
      boxes.push({ name: box.name, value: box.value })
    }
    next = page.nextToken || undefined
  } while (next !== undefined)
  return { round, boxes }
}

/** `owner`'s grants, revoked ones included, or of those only `grantId`. */
export async function readOwnedGrants(args: {
  owner: string
  grantId?: string
  algod?: algosdk.Algodv2
}): Promise<GrantsRead> {
  const algod = args.algod ?? getAlgodClient()
  const appId = resolveEscrowAppId()
  const owner = algosdk.decodeAddress(args.owner).publicKey
  const listed = await listBoxes(
    algod,
    appId,
    args.grantId === undefined ? grantBoxPrefix() : grantBoxKey(BigInt(args.grantId)),
  )
  const records: GrantRecord[] = []
  for (const { name, value } of listed.boxes) {
    const id = grantIdFromBoxName(name)
    // The owner leads the record, so another owner's box this build cannot
    // parse is passed over, and one of this account's throws.
    if (id === undefined || !owner.every((byte, i) => value[i] === byte)) continue
    records.push(decodeGrantRecord(id, value))
  }
  records.sort((a, b) => (a.id < b.id ? -1 : 1))

  let round = listed.round
  const grants = await Promise.all(
    records.map(async (record): Promise<OwnedGrant> => {
      const prefix = grantKeyBoxPrefixForGrant(record.id)
      const keys = await listBoxes(algod, appId, prefix)
      if (keys.round < round) round = keys.round
      return {
        ...record,
        grantId: record.id.toString(),
        keys: keys.boxes
          .filter((box) => box.name.length === prefix.length + ADDRESS_BYTES)
          .map((box) =>
            decodeGrantKeyRecord(
              record.id,
              algosdk.encodeAddress(box.name.subarray(prefix.length)),
              box.value,
            ),
          ),
      }
    }),
  )
  return { grants, round }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * readOwnedGrants at or past the account's floor (./revoke-floor): from a node
 * behind it, a grant made a moment ago would not be there, and a second would
 * be made. Only a read that is behind is tried again; one that fails is thrown.
 */
export function readOwnedGrantsAtFloor(args: {
  owner: string
  network: Network
  grantId?: string
  /** A round this run has seen confirmed, past what the stored floor may say. */
  minRound?: bigint
  pause?: (ms: number) => Promise<void>
}): Promise<GrantsRead> {
  const floor = readRevokeFloor(args.network, args.owner)
  const minRound = args.minRound !== undefined && args.minRound > floor ? args.minRound : floor
  return readAtOrAfter(
    () => readOwnedGrants({ owner: args.owner, grantId: args.grantId }),
    (read) => [read.round],
    minRound,
    args.pause ?? sleep,
    { isFinal: () => true },
  )
}

export const isActive = (grant: Pick<GrantRecord, 'status'>) => grant.status === GRANT_STATUS_ACTIVE

/** The µALGO of the deposit no open ticket holds. */
export function freeDeposit(
  grant: Pick<GrantRecord, 'algoBalance' | 'openTickets'>,
  ticketMbr: bigint,
): bigint {
  const held = grant.openTickets * ticketMbr
  return grant.algoBalance > held ? grant.algoBalance - held : 0n
}

/**
 * Whether `agent` can spend from the grant, by its and the grant's standing:
 * neither revoked nor expired. What is left on it doesn't count.
 */
export function grantServes(grant: OwnedGrant, agent: string, nowMs: number = Date.now()): boolean {
  const key = grant.keys.find((k) => k.agentAddr === agent)
  return (
    checkGrantStanding(
      grantView(grant, 0n),
      key === undefined ? null : grantKeyView(key),
      BigInt(Math.floor(nowMs / 1000)),
    ) === undefined
  )
}

/** The operators the grant pays; none is any operator, which Connect never sets. */
export function approvedOperators(grant: Pick<GrantRecord, 'operators'>): bigint[] {
  return grant.operators.filter((id) => id !== 0n)
}
