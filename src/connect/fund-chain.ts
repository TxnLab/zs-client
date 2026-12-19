/**
 * The chain and router calls behind an approval (./fund): one consistent read
 * of everything a fund is planned from, the device's record of the card, the
 * setup swap and the watch on it, and the send.
 */
import algosdk from 'algosdk'

import {
  getAlgodClient,
  getAlgodClientNoRetry,
  resolveAlgodConfig,
  type Network,
} from '../algorand/algod'
import {
  resolveFreeQuotaMbrDue,
  resolvePayerDeposit,
  resolveTicketMbr,
  resolveUsdcAssetId,
} from '../algorand/escrow'
import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import { makeAccountTransactionSigner } from '../algorand/signer'
import { getLastSeenAlgoUSDPrice } from '../funding/algo-price'
import { convertUsdcToAlgo, quoteUsdcForAlgoTarget } from '../funding/convert'
import { ConnectStoreError, saveConnectApp } from './app-store'
import { classifyCard, type CardClass } from './card-state'
import { cardSigner, type CardSignClient } from './card-signer'
import {
  checkedMinFee,
  ConnectChainReadError,
  readAccount,
  readBlockTxIds,
  readCheckedParams,
  readTombstones,
  type TombstoneReadContext,
} from './chain'
import { connectCodecs, type ConnectCodecClient } from './connect-codecs'
import {
  AccountChangedError,
  PinnedCardError,
  QuoteFailedError,
  type FundDeps,
  type FundSnapshot,
  type PinRefusal,
} from './fund'
import { buildFundGroup, executeFundGroup } from './fund-group'
import { sealFundNote } from './fund-note'
import type { CardFundingPlan } from './fund-plan'
import { resolveLiveGeneration, type GenerationKeys } from './generation'
import { raiseRevokeFloor, readAtOrAfter, readRevokeFloor } from './revoke-floor'
import { GroupExpiredError, GroupUndecidedError } from './send-group'
import { SWAP_VALIDITY_ROUNDS, watchSwap, type SwapRef, type SwapVerdict } from './swap-watch'

/**
 * The one card a run may fund: a Settings row's, on the row's network. The
 * popup passes none, and funds whatever generation the walk finds live.
 */
export interface FundPin {
  network: Network
  generation: number
  cardAddress: string
}

export interface FundChainArgs {
  origin: string
  mainAddress: string
  /** The session's passkey (hex): whose list on this device the card joins. */
  credentialId: string | null
  client: CardSignClient &
    ConnectCodecClient & {
      connectKeys(origin: string, generation: number): Promise<GenerationKeys>
    }
  /** Signs as the user's account. */
  sign: (message: Uint8Array) => Promise<Uint8Array>
  pin?: FundPin
}

/**
 * Why `s` is not the pinned card, by where it stands, or null when it is.
 * Its class is left to the read, which alone knows the card was read live.
 */
function offPin(pin: FundPin, s: Pick<FundSnapshot, 'network' | 'generation' | 'card'>) {
  if (s.network !== pin.network) return 'network'
  // A later generation is live only once the row's has a tombstone.
  if (s.generation > pin.generation) return 'switched-off'
  if (s.generation !== pin.generation || s.card.address !== pin.cardAddress) return 'other-card'
  return null
}

const PIN_CLASS_REFUSAL: Record<CardClass, PinRefusal | null> = {
  live: null,
  killed: 'held',
  foreign: 'foreign',
  empty: 'closed',
}

const NO_POOL = { algoBalance: 0n, openTickets: 0n }

// Shorter than a page read's: the watch reads up to a dozen times while the
// user waits, and a read that times out is only tried again a pause later.
const WATCH_READ_TIMEOUT_MS = 8_000

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Walks a read may take before giving up. A second is the rule when a revoke
 * has just landed on a node the first walk did not reach; a third, a node
 * still catching up behind the load balancer.
 */
export const FUND_READ_WALKS = 3

// Every read error passes straight through, as before the floor existed: only
// an answer from a round that is behind is worth reading again here.
const everyErrorFinal = { isFinal: () => true }

const maxRound = (...rounds: bigint[]) => rounds.reduce((a, b) => (b > a ? b : a), 0n)

export function fundChainDeps(args: FundChainArgs): Omit<FundDeps, 'onStage'> {
  const { origin, mainAddress, client, pin } = args
  const mainSigner = { sign: args.sign }

  // The worker answers for whichever account is loaded when it is asked, and
  // another tab can load a different one. Its tombstone keys would then be
  // the other account's, and the walk would be asking about a record this
  // account's revokes never wrote: a generation THIS account revoked would
  // read as live.
  async function assertSameAccount(): Promise<void> {
    const { publicKey } = await client.status()
    if (publicKey === null || algosdk.encodeAddress(publicKey) !== mainAddress) {
      throw new AccountChangedError()
    }
  }

  /**
   * The walk, the accounts and the live generation's tombstone, all at or
   * past the revoke floor (./revoke-floor), and the tombstone at or past both
   * accounts too.
   *
   * The walk's tombstone reads and the card read are separate requests, and
   * can come from different nodes behind the load balancer. A sweep closes
   * the card, which clears the auth-addr a revoke put on it: a tombstone read
   * from before its write, beside a card read from after the sweep, shows a
   * revoked generation as live and its card as empty, so fundable, and its
   * key handed out again. So the live tombstone is read once more, from a
   * node at least as far on as both accounts', and a revoke found there sends
   * the walk round again from that round.
   */
  async function readSnapshot(): Promise<FundSnapshot> {
    const network = resolveAlgodConfig().network
    // Cannot fire today: the network is the build's, and the node setting
    // changes only which node is asked. Before any read all the same, so the
    // pin holds if the network ever becomes a setting: an address is the same
    // on every network, and the ceiling is bare amounts.
    if (pin !== undefined && network !== pin.network) throw new PinnedCardError('network')
    // First, and before any tombstone is read: a node on another network
    // holds none of them, so every one would read as absent. The simulate is
    // built for these params' genesis too, which such a node refuses, but
    // that is a second line, not this one.
    const params = await readCheckedParams(network)
    const minFee = checkedMinFee(params)
    const floor = readRevokeFloor(network, mainAddress)
    const ctx: TombstoneReadContext = { escrowAppId: resolveEscrowAppId(), params }
    const tombstonesAt = (addresses: string[], minRound: bigint) =>
      readAtOrAfter(
        () => readTombstones(addresses, ctx),
        (r) => [r.round],
        minRound,
        pause,
        everyErrorFinal,
      )

    let walkFrom = floor
    for (let walk = 0; walk < FUND_READ_WALKS; walk++) {
      await assertSameAccount()
      const keys = new Map<number, GenerationKeys>()
      const live = await resolveLiveGeneration({
        keys: async (generation) => {
          const k = await client.connectKeys(origin, generation)
          keys.set(generation, k)
          return k
        },
        tombstonesSet: async (addresses) => (await tombstonesAt(addresses, walkFrom)).revoked,
      })
      // Both sides of the walk: a switch during it leaves mixed answers behind.
      await assertSameAccount()
      const ids = { usdcAssetId: await resolveUsdcAssetId(), escrowAppId: resolveEscrowAppId() }
      const [main, card] = await readAtOrAfter(
        () => Promise.all([readAccount(mainAddress, ids), readAccount(live.cardAddress, ids)]),
        ([m, c]) => [m.round, c.round],
        floor,
        pause,
        everyErrorFinal,
      )
      const liveKeys = keys.get(live.generation)
      if (liveKeys === undefined) throw new ConnectChainReadError('the walk lost its keys')
      const again = await tombstonesAt(
        [algosdk.encodeAddress(liveKeys.tombstone)],
        maxRound(main.round, card.round, floor),
      )
      const [revoked] = again.revoked
      if (again.revoked.length !== 1 || typeof revoked !== 'boolean') {
        throw new ConnectChainReadError('algod did not answer for the live tombstone')
      }
      if (revoked) {
        walkFrom = maxRound(walkFrom, again.round)
        continue
      }
      const cardClass = classifyCard(card, mainAddress)
      // Only here, once the re-read has settled which generation is live: a
      // switch-off it finds walks again first, and must end as one.
      if (pin !== undefined) {
        const refusal =
          offPin(pin, { network, generation: live.generation, card }) ??
          PIN_CLASS_REFUSAL[cardClass]
        if (refusal !== null) throw new PinnedCardError(refusal)
      }
      const [deposit, ticketMbr, quotaDue] = await Promise.all([
        card.escrowOptedIn ? resolvePayerDeposit(card.address) : NO_POOL,
        resolveTicketMbr(),
        resolveFreeQuotaMbrDue(card.address),
      ])
      return {
        network,
        generation: live.generation,
        main,
        card,
        cardClass,
        deposit,
        ticketMbr,
        quotaDue,
        minFee,
        algoUsdPrice: getLastSeenAlgoUSDPrice(),
      }
    }
    throw new ConnectChainReadError('the app’s live key kept changing while it was read')
  }

  // record and send are handed a snapshot by their caller: no path inside these
  // deps may write or pay for a card the read did not hold to the pin.
  function assertPinned(snapshot: FundSnapshot): void {
    if (pin === undefined) return
    const refusal = offPin(pin, snapshot)
    if (refusal !== null) throw new PinnedCardError(refusal)
  }

  async function record(snapshot: FundSnapshot): Promise<{ note: Uint8Array }> {
    assertPinned(snapshot)
    if (args.credentialId === null) {
      throw new ConnectStoreError('no session credential to keep the app list under')
    }
    const codecs = await connectCodecs(client, mainAddress)
    const entry = {
      network: snapshot.network,
      origin,
      generation: snapshot.generation,
      cardAddress: snapshot.card.address,
    }
    // Sealed first: an origin no note can carry must leave no row behind for
    // a card that will never be funded.
    const note = await sealFundNote(entry, codecs.note)
    await saveConnectApp(args.credentialId, entry, codecs.store)
    return { note }
  }

  async function send(
    plan: CardFundingPlan,
    snapshot: FundSnapshot,
    note: Uint8Array,
  ): Promise<void> {
    assertPinned(snapshot)
    // Checked again, not carried over from the read: the node is a setting
    // another tab can change, and these params fix the network the group is
    // signed for. One client for the check and the send, for the same reason,
    // and one that sends once (./send-group).
    const algod = getAlgodClientNoRetry()
    const params = await readCheckedParams(snapshot.network, undefined, algod)
    const group = buildFundGroup(plan, {
      main: snapshot.main.address,
      card: snapshot.card.address,
      usdcAssetId: await resolveUsdcAssetId(),
      escrowAppId: resolveEscrowAppId(),
      params,
      mainSigner: makeAccountTransactionSigner(mainSigner, snapshot.main.address),
      cardSigner: makeAccountTransactionSigner(
        cardSigner(client, origin, snapshot.generation),
        snapshot.card.address,
      ),
      note,
    })
    if (pin === undefined) {
      await executeFundGroup(group, algod, snapshot.network)
      return
    }
    // The row is read again straight after a top-up. From a node behind this
    // group it would show the old balance beside "Added"; and while the group
    // can still land, a balance read without it would offer a second top-up.
    try {
      const { confirmedRound } = await executeFundGroup(group, algod, snapshot.network)
      raiseRevokeFloor(snapshot.network, mainAddress, confirmedRound)
    } catch (err) {
      if (err instanceof GroupUndecidedError || err instanceof GroupExpiredError) {
        raiseRevokeFloor(snapshot.network, mainAddress, err.lastValid)
      }
      throw err
    }
  }

  async function swap(
    usdcIn: bigint,
    minAlgo: bigint,
    onSigned: (ref: SwapRef) => void,
  ): Promise<{ confirmedRound: bigint }> {
    const result = await convertUsdcToAlgo({
      signer: mainSigner,
      address: mainAddress,
      usdcBaseUnits: usdcIn,
      minAlgoMicroalgos: minAlgo,
      // Short, so a swap whose confirmation is lost can be waited out while
      // the popup holds the account's lock (./swap-watch).
      validRounds: SWAP_VALIDITY_ROUNDS,
      onSigned,
    })
    // The read after the swap is held to this round; a 0 would let any read
    // through, one from before the swap included. Thrown after onSigned, so
    // runFunding falls back to the watch.
    const round = result.confirmedRound
    if (round === undefined || round <= 0n) {
      throw new ConnectChainReadError('the swap reported no round it confirmed in')
    }
    return { confirmedRound: round }
  }

  function watch(ref: SwapRef, network: Network): Promise<SwapVerdict> {
    // One client for the whole watch. The node is a setting another tab can
    // change, and getAlgodClient() follows it: blocks from two nodes, one
    // checked for its network and one not, would prove nothing.
    const algod = getAlgodClient()
    return watchSwap(ref, {
      checkNetwork: async () => {
        await readCheckedParams(network, WATCH_READ_TIMEOUT_MS, algod)
      },
      blockTxIds: (round) => readBlockTxIds(round, WATCH_READ_TIMEOUT_MS, algod),
      pause,
      now: () => performance.now(),
    })
  }

  return {
    readSnapshot,
    quoteSwap: async (algo) => {
      try {
        return await quoteUsdcForAlgoTarget(algo, { address: mainAddress })
      } catch (err) {
        throw new QuoteFailedError(err)
      }
    },
    record,
    swap,
    watchSwap: watch,
    send,
    pause,
  }
}
