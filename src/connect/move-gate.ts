/**
 * Whether an account move may start, as far as the apps this account
 * connected and the grants it made go, and every sentence the move screens
 * show about it.
 *
 * Only the account that made a spending grant can switch it off, and each
 * holds at least its own deposit, so any grant the account owns holds a move
 * back. They are read from chain, so one made on another device counts too.
 *
 * The same goes for the accounts an earlier version gave apps: the new account
 * derives none of the old one's cards or tombstone keys. A move is held while
 * any such row this device lists can still bring money back, is still waiting
 * to, or still answers to the app's key (`rowBlocksMove`). A row that cannot
 * be read holds it too, and so does one whose keys could not be derived:
 * unknown is never read as settled. Rows the worker says are not this
 * account's (a mismatch) and rows on another network are left out: nothing
 * here could act on them either way.
 *
 * Reached only by dynamic import behind the literal `VITE_ZS_CONNECT` flag,
 * from Settings → Account and from `/migrate`, so neither host file carries a
 * Connect string (scripts/check-connect-dce.mjs).
 */
import { resolveAlgodConfig, type Network } from '../algorand/algod'
import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import { getRail } from '../rail/rail'
import { listGrantNames, type GrantRef } from './agent-names'
import {
  loadAppEntries,
  readAppRow,
  storeCodec,
  type AppEntriesClient,
  type AppEntriesSlot,
} from './app-rows'
import { listConnected } from './app-store'
import { ConnectWrongNetworkError } from './chain'
import { AccountChangedError } from './fund'
import { readOwner } from './grant-owner'
import { rowBlocksMove } from './revoke-plan'

export type MoveGateResult =
  | { kind: 'clear' }
  | {
      kind: 'blocked'
      message: string
      /** The button that opens Settings → App accounts; only where Settings is open. */
      action: string | null
    }
  | { kind: 'unreadable'; message: string; retryable: boolean }

export interface MoveGateArgs {
  /** Null when the session has none yet: unreadable, never clear. */
  client: AppEntriesClient | null
  /** The account being moved from. */
  mainAddress: string | null
  credentialId: string | null
  /** The algod setting's network when omitted. */
  network?: Network
  /**
   * `primary`: the account is signed in (Settings → Account). `auxiliary`: the
   * `/migrate` preview, where its key sits in the worker's auxiliary slot.
   */
  slot: AppEntriesSlot
}

const WRONG_NETWORK =
  'Your Algorand node setting points at another network. Change it in Settings, then try again.'

const isWrongNetwork = (err: unknown) => err instanceof ConnectWrongNetworkError

function originLabel(origin: string): string {
  return origin.replace(/^https:\/\//, '')
}

// "a.example", "a.example and b.example", "a.example, b.example and c.example".
function listed(names: string[]): string {
  if (names.length <= 1) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

interface Blocking {
  /** The app's site, the user's name for a grant of their own, or a grant's number. */
  label: string
  /** An old account under a key ZeroSignal did not issue: nothing comes back from it. */
  foreign: boolean
}

/**
 * Every app to switch off, and what each still holds to get back, said only
 * of the apps it can come back from.
 */
function whatToDo(blocking: Blocking[]): string {
  // A site can have both a grant and an old account.
  const all = [...new Set(blocking.map((b) => b.label))]
  const back = [...new Set(blocking.filter((b) => !b.foreign).map((b) => b.label))]
  const off = `Before you move, switch off ${listed(all)}`
  if (back.length === 0) return `${off}.`
  if (back.length === all.length) {
    return `${off} and get back what is in ${all.length === 1 ? 'it' : 'them'}.`
  }
  return `${off}, and get back what is in ${listed(back)}.`
}

/** The account's grants, by the sites this device has recorded them for, or the user's own names. */
async function blockingGrants(
  client: AppEntriesClient,
  args: { mainAddress: string; credentialId: string; network: Network; slot: AppEntriesSlot },
): Promise<Blocking[]> {
  const { mainAddress, credentialId, network } = args
  const { grants } = await readOwner({ network, mainAddress })
  if (grants.length === 0) return []
  const codec = await storeCodec(client, mainAddress, args.slot)
  const records = (await listConnected(credentialId, codec)).grants
  const names = await listGrantNames(credentialId, codec)
  const appId = resolveEscrowAppId().toString()
  return grants.map(({ grantId }) => {
    const isThis = (r: GrantRef) =>
      r.network === network && r.escrowAppId === appId && r.grantId === grantId
    const origin = records.find(isThis)?.origin
    const name = names.find(isThis)?.name
    const label =
      origin !== undefined ? originLabel(origin) : name ? `“${name}”` : `grant ${grantId}`
    return { label, foreign: false }
  })
}

function blockedMessage(blocking: Blocking[], slot: AppEntriesSlot, onSolana: boolean): string {
  const first = `${whatToDo(blocking)} Your new account won’t be able to.`
  // App accounts lists nothing for a passkey that pays on Solana: the apps
  // were connected while it paid on Algorand, and only that rail reaches them.
  if (onSolana) {
    return slot === 'primary'
      ? `${first} Switch this passkey back to paying on Algorand in Settings → Account first, then do it in Settings → App accounts.`
      : `${first} Sign back in to this account, switch it back to paying on Algorand in Settings → Account, then do it in Settings → App accounts.`
  }
  return slot === 'primary'
    ? first
    : `${first} Sign back in to this account, open Settings → App accounts, and do it there.`
}

function unreadable(err: unknown, slot: AppEntriesSlot): MoveGateResult {
  if (err instanceof AccountChangedError) {
    return {
      kind: 'unreadable',
      message:
        slot === 'primary'
          ? 'Your ZeroSignal account changed in another tab. Close Settings and open it again.'
          : 'The account you’re moving from is no longer loaded. Start again.',
      retryable: false,
    }
  }
  if (isWrongNetwork(err)) return { kind: 'unreadable', message: WRONG_NETWORK, retryable: true }
  return {
    kind: 'unreadable',
    message:
      'Couldn’t check this account’s apps and grants, so the move can’t start yet. Try again.',
    retryable: true,
  }
}

/** Never throws: a failure is the `unreadable` result. */
export async function checkConnectMoveGate(args: MoveGateArgs): Promise<MoveGateResult> {
  const { client, mainAddress, credentialId, slot } = args
  try {
    if (client === null || mainAddress === null || credentialId === null) {
      throw new Error('no session to check the apps of')
    }
    const network = args.network ?? resolveAlgodConfig().network
    const blocking = await blockingGrants(client, { mainAddress, credentialId, network, slot })
    const entries = await loadAppEntries({ client, mainAddress, credentialId, network, slot })
    const checked = entries.filter((entry) => !entry.mismatch && !entry.unread)
    const failures: unknown[] = entries.some((entry) => entry.unread)
      ? [new Error('the keys of an app’s account could not be derived')]
      : []
    const reads = await Promise.allSettled(
      checked.map((entry) =>
        readAppRow({
          cardAddress: entry.app.cardAddress,
          tombstoneAddress: entry.tombstoneAddress,
          mainAddress,
          network,
        }),
      ),
    )
    reads.forEach((read, i) => {
      if (read.status === 'rejected') failures.push(read.reason)
      else if (rowBlocksMove(read.value.state)) {
        blocking.push({
          label: originLabel(checked[i].app.origin),
          foreign: read.value.foreign,
        })
      }
    })
    // Apps known to hold the move back are named even beside a row that could
    // not be read: switching those off is the next step either way.
    if (blocking.length > 0) {
      const onSolana = getRail(credentialId) !== 'algorand'
      return {
        kind: 'blocked',
        message: blockedMessage(blocking, slot, onSolana),
        action: slot === 'primary' && !onSolana ? 'Open App accounts' : null,
      }
    }
    if (failures.length > 0) return unreadable(failures[0], slot)
    return { kind: 'clear' }
  } catch (err) {
    return unreadable(err, slot)
  }
}
