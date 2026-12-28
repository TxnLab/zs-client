/**
 * What Settings → App accounts shows for each account an earlier version gave
 * an app and this device has a record of, and what an account move checks of
 * them before it starts (./move-gate). No React: the rules for what a read
 * means live here, where a test can pin each one. Grants are in ./grant-rows.
 *
 * A row's state is the one a revoke plans from (./revoke `rowStateOf`, over the
 * same `RevokeSnapshot`), so the button a row offers and what the run then does
 * cannot disagree about where the card stands.
 */
import algosdk from 'algosdk'

import type { Network } from '../algorand/algod'
import { resolveUsdcAssetId } from '../algorand/escrow'
import { VaultRequestError } from '../auth/session-client'
import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import type { EncryptionCodec } from '../persistence/codec'
import { listConnected, type ConnectApp } from './app-store'
import { classifyCard } from './card-state'
import {
  checkedMinFee,
  readAccount,
  readCheckedParams,
  readTombstones,
  type TombstoneReadContext,
} from './chain'
import { auxiliaryStoreCodec, connectCodecs } from './connect-codecs'
import { AccountChangedError } from './fund'
import type { GenerationKeys } from './generation'
import { rowStateOf } from './revoke'
import { readAtOrAfter, readRevokeFloor } from './revoke-floor'
import {
  RevokeRefusedError,
  planKill,
  planSweep,
  revokeAlgoShortfall,
  type RevokeRowState,
  type RevokeSnapshot,
  type SweepPlan,
} from './revoke-plan'

export interface AppRow {
  state: RevokeRowState
  /** Base units of USDC the card holds now. */
  usdc: bigint
  /** Requests the app started that are still open against the card's pool. */
  openTickets: bigint
  /**
   * What a run would bring back in its sweep now. For a card still under its
   * own key, as if the switch-off had already landed: what a Switch off brings.
   */
  backNow: { usdc: bigint; algo: bigint }
  /** µALGO that comes back only once the open requests settle. */
  backLater: bigint
  /** Under a key that is neither the app's nor the user's: nothing can come back. */
  foreign: boolean
  /** The card holds USDC the user's account is not opted into, so it cannot come back. */
  usdcStuck: boolean
  /**
   * What the switch-off would cost the user's account, when one is still to
   * be sent: the ALGO it is short by (0n when it can pay). Null when the chain
   * already has the switch-off.
   */
  kill: {
    shortfall: bigint
    /**
     * µALGO the kill pays the escrow to hold the record, which never comes
     * back: the contract's box MBR, 0 when the record is already written.
     */
    record: bigint
  } | null
}

function trySweep(s: RevokeSnapshot): SweepPlan | null {
  try {
    return planSweep(s)
  } catch (err) {
    if (err instanceof RevokeRefusedError) return null
    throw err
  }
}

// The card as a sweep would find it once the kill has landed.
function asHeld(s: RevokeSnapshot): RevokeSnapshot {
  const card = { ...s.card, authAddress: s.main.address }
  return { ...s, card, cardClass: classifyCard(card, s.main.address) }
}

// The card once its open requests have settled, its pool untouched.
function settled(s: RevokeSnapshot): RevokeSnapshot {
  const local = s.card.escrowLocal
  if (local === null) return s
  return { ...s, card: { ...s.card, escrowLocal: { ...local, openTickets: 0n } } }
}

/** The row for one read of the user's account, the card and its tombstone. */
export function appRowOf(s: RevokeSnapshot): AppRow {
  // Only a card the app still controls is planned as held: a foreign card can
  // never be swept, and a held one already is.
  const held = s.cardClass === 'live' ? asHeld(s) : s
  const now = trySweep(held)
  const later = trySweep(settled(held))
  const backNow = { usdc: now?.usdc ?? 0n, algo: now?.algo ?? 0n }
  const laterAlgo = later?.algo ?? 0n

  let kill: AppRow['kill'] = null
  const plan = planKill(s, { cardLeg: true })
  if (plan.legs.length > 0) {
    const head = plan.legs[0]
    kill = {
      shortfall: revokeAlgoShortfall(s.main, plan, s.minFee),
      record: head.kind === 'pay-tombstone' ? head.amount : 0n,
    }
  }

  return {
    state: rowStateOf(s),
    usdc: s.card.usdc ?? 0n,
    openTickets: s.card.escrowLocal?.openTickets ?? 0n,
    backNow,
    backLater: laterAlgo > backNow.algo ? laterAlgo - backNow.algo : 0n,
    foreign: s.cardClass === 'foreign',
    usdcStuck: now === null,
    kill,
  }
}

export interface AppEntry {
  app: ConnectApp
  /** The generation's tombstone key's address. */
  tombstoneAddress: string
  /**
   * Not this account's card: the card this account derives for the record's
   * origin and generation is not the record's card, or the worker refused to
   * derive one (then `tombstoneAddress` is empty). Never read from chain.
   */
  mismatch: boolean
  /**
   * The keys could not be derived for another reason (the worker failed, the
   * message was lost): whose card it is, and so what it holds, is unknown.
   * `tombstoneAddress` is empty, and the row is never read from chain.
   */
  unread: boolean
}

/** Which of the worker's slots holds the account whose list is read. */
export type AppEntriesSlot = 'primary' | 'auxiliary'

export interface AppEntriesClient {
  derive(info: string, slot?: AppEntriesSlot): Promise<string>
  status(): Promise<{ publicKey: Uint8Array | null; auxiliaryPublicKey?: Uint8Array | null }>
  connectKeys(origin: string, generation: number, slot?: AppEntriesSlot): Promise<GenerationKeys>
}

/** The codec the account's list on this device is sealed with, its key in `slot`. */
export async function storeCodec(
  client: Pick<AppEntriesClient, 'derive' | 'status'>,
  mainAddress: string,
  slot: AppEntriesSlot = 'primary',
): Promise<EncryptionCodec> {
  if (slot === 'primary') return (await connectCodecs(client, mainAddress)).store
  return auxiliaryStoreCodec(
    {
      derive: (info) => client.derive(info, 'auxiliary'),
      status: async () => ({
        auxiliaryPublicKey: (await client.status()).auxiliaryPublicKey ?? null,
      }),
    },
    mainAddress,
  )
}

/**
 * The device's records for the account `mainAddress`, on `network`, with each
 * card checked against what that account derives. `slot: 'auxiliary'` reads
 * the account an account move is leaving, whose key sits in the worker's
 * auxiliary slot.
 */
export async function loadAppEntries(args: {
  client: AppEntriesClient
  mainAddress: string
  credentialId: string
  network: Network
  slot?: AppEntriesSlot
}): Promise<AppEntry[]> {
  const { client, mainAddress, credentialId, network } = args
  const aux = args.slot === 'auxiliary'
  const codec = await storeCodec(client, mainAddress, args.slot)
  const { cards } = await listConnected(credentialId, codec)
  const apps = cards.filter((a) => a.network === network)
  const entries: AppEntry[] = []
  for (const app of apps) {
    // Per row: one record the worker refuses (an origin its derivation
    // rejects) must not fail every other row. Kept, flagged: a record is never
    // dropped for what a derive says.
    try {
      const keys = aux
        ? await client.connectKeys(app.origin, app.generation, 'auxiliary')
        : await client.connectKeys(app.origin, app.generation)
      entries.push({
        app,
        tombstoneAddress: algosdk.encodeAddress(keys.tombstone),
        mismatch: algosdk.encodeAddress(keys.card) !== app.cardAddress,
        unread: false,
      })
    } catch (err) {
      // Only the worker's refusal says the card is not this account's; any
      // other failure leaves it unknown, and unknown is never read as settled.
      const refused = err instanceof VaultRequestError && err.kind === 'invalid-connect-request'
      entries.push({ app, tombstoneAddress: '', mismatch: refused, unread: !refused })
    }
  }
  // The worker answers for whichever account is loaded when asked, and another
  // tab can switch it: keys from the other account must read as "changed",
  // never as records whose cards do not match.
  const status = await client.status()
  const publicKey = aux ? (status.auxiliaryPublicKey ?? null) : status.publicKey
  if (publicKey === null || algosdk.encodeAddress(publicKey) !== mainAddress) {
    throw new AccountChangedError()
  }
  return entries.sort((a, b) => a.app.origin.localeCompare(b.app.origin))
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export async function readAppRow(args: {
  cardAddress: string
  tombstoneAddress: string
  mainAddress: string
  network: Network
  pause?: (ms: number) => Promise<void>
}): Promise<AppRow> {
  const { cardAddress, tombstoneAddress, mainAddress, network } = args
  // First: on an algod serving another network every card reads as empty, and
  // empty hides the row.
  const params = await readCheckedParams(network)
  const minFee = checkedMinFee(params)
  const escrowAppId = resolveEscrowAppId()
  const ids = { usdcAssetId: await resolveUsdcAssetId(), escrowAppId }
  const ctx: TombstoneReadContext = { escrowAppId, params }
  // At or past the floor a revoke raised (./revoke-floor): from a node behind
  // it, a row switched off a moment ago would read as live again. Only a read
  // that is behind is tried again here; one that fails is thrown at once, and
  // the row's query decides whether to read again.
  const [main, card, tombstones] = await readAtOrAfter(
    () =>
      Promise.all([
        readAccount(mainAddress, ids),
        readAccount(cardAddress, ids),
        readTombstones([tombstoneAddress], ctx),
      ]),
    ([m, c, t]) => [m.round, c.round, t.round],
    readRevokeFloor(network, mainAddress),
    args.pause ?? sleep,
    { isFinal: () => true },
  )
  // An answer missing from the batch is an unread tombstone, never an absent one.
  const revoked = tombstones.revoked[0]
  if (tombstones.revoked.length !== 1 || typeof revoked !== 'boolean') {
    throw new Error('connect: the tombstone read gave no answer')
  }
  return appRowOf({
    network,
    main,
    card,
    cardClass: classifyCard(card, mainAddress),
    tombstone: { address: tombstoneAddress, revoked, round: tombstones.round },
    tombstoneMbr: tombstones.mbr,
    minFee,
  })
}
