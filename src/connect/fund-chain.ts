/**
 * The chain and router calls behind an approval or a top-up (./fund): one read
 * of everything a fund is planned from, the device's record of the grant, the
 * setup swap and the watch on it, and the send.
 */
import { AlgodEscrowChain, NoGrantsError, nextGrantId } from '@txnlab/zerosignal'
import algosdk from 'algosdk'

import { getAlgodClient, resolveAlgodConfig, type Network } from '../algorand/algod'
import { resolveTicketMbr, resolveUsdcAssetId } from '../algorand/escrow'
import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import { getLastSeenAlgoUSDPrice } from '../funding/algo-price'
import { convertUsdcToAlgo, quoteUsdcForAlgoTarget } from '../funding/convert'
import { ConnectStoreError, saveConnectGrant } from './app-store'
import {
  checkedMinFee,
  ConnectChainReadError,
  readAccount,
  readBlockTxIds,
  readCheckedParams,
  withTimeout,
} from './chain'
import { connectCodecs, type ConnectCodecClient } from './connect-codecs'
import {
  AccountChangedError,
  PinnedGrantError,
  QuoteFailedError,
  type FundDeps,
  type FundSnapshot,
} from './fund'
import { sealGrantNote } from './fund-note'
import type { GrantFundingPlan, SiteGrant } from './grant-plan'
import { grantServes, isActive, readOwnedGrantsAtFloor } from './grant-read'
import { sendGrantCalls } from './grant-send'
import { endTickets, readOverdueTickets } from './grant-tickets'
import { readAtOrAfter, readRevokeFloor } from './revoke-floor'
import { SWAP_VALIDITY_ROUNDS, watchSwap, type SwapRef, type SwapVerdict } from './swap-watch'

/**
 * The one grant a run may fund: a Settings row's, on the row's network. The
 * popup passes none, and funds the site's grant wherever it finds it, or makes
 * one.
 */
export interface FundPin {
  network: Network
  grantId: string
}

/** The worker's calls a fund uses: none of them hands a site's key out. */
export interface GrantKeysClient {
  status(): Promise<{ publicKey: Uint8Array | null }>
  connectGrantKeys(
    origin: string,
    grantIds: string[],
  ): Promise<{ keys: Uint8Array[]; lease: Uint8Array }>
}

export interface FundChainArgs {
  origin: string
  mainAddress: string
  /** The session's passkey (hex): whose list on this device the grant joins. */
  credentialId: string | null
  client: ConnectCodecClient & GrantKeysClient
  /** Signs as the user's account. */
  sign: (message: Uint8Array) => Promise<Uint8Array>
  pin?: FundPin
}

// Shorter than a page read's: the watch reads up to a dozen times while the
// user waits, and a read that times out is only tried again a pause later.
const WATCH_READ_TIMEOUT_MS = 8_000
const READ_TIMEOUT_MS = 15_000

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** The number the contract gives the next grant, from a contract that has grants. */
async function readNextGrantId(owner: string): Promise<string> {
  const algod = getAlgodClient()
  const appId = resolveEscrowAppId()
  const escrow = new AlgodEscrowChain({
    algod,
    appId,
    signer: {
      address: owner,
      signTransactions: () => Promise.reject(new Error('connect: a read signs nothing')),
    },
  })
  const [config, id] = await withTimeout(
    Promise.all([escrow.config(), nextGrantId({ algod, appId })]),
    READ_TIMEOUT_MS,
  )
  if (!config.hasGrants) throw new NoGrantsError()
  return id
}

export function fundChainDeps(args: FundChainArgs): Omit<FundDeps, 'onStage'> {
  const { origin, mainAddress, client, pin } = args

  /**
   * The site's keys on `grantIds`. The worker answers for whichever account is
   * loaded when it is asked, and another tab can load a different one, whose
   * keys are on none of this account's grants: a second grant would then be
   * made for a site that has one.
   */
  async function siteKeys(grantIds: string[]): Promise<{ agents: string[]; lease: Uint8Array }> {
    const { keys, lease } = await client.connectGrantKeys(origin, grantIds)
    const { publicKey } = await client.status()
    if (publicKey === null || algosdk.encodeAddress(publicKey) !== mainAddress) {
      throw new AccountChangedError()
    }
    if (keys.length !== grantIds.length) {
      throw new Error(`connect: ${keys.length} keys for ${grantIds.length} grants`)
    }
    return { agents: keys.map((key) => algosdk.encodeAddress(key)), lease }
  }

  /**
   * The site's grant: the first of the account's grants its key can spend
   * from, whichever device made it, or the one that would be made next. A read
   * that fails throws, since a grant that wasn't found would be made twice.
   */
  async function readSiteGrant(network: Network): Promise<{ grant: SiteGrant; lease: Uint8Array }> {
    const { grants } = await readOwnedGrantsAtFloor({
      owner: mainAddress,
      network,
      ...(pin !== undefined && { grantId: pin.grantId }),
    })
    const active = grants.filter(isActive)
    const { agents, lease } = await siteKeys(active.map((g) => g.grantId))
    const at = active.findIndex((g, i) => grantServes(g, agents[i]))
    if (at >= 0) {
      return { grant: { id: active[at].grantId, agent: agents[at], held: active[at] }, lease }
    }
    if (pin !== undefined) throw new PinnedGrantError('switched-off')
    const id = await readNextGrantId(mainAddress)
    return { grant: { id, agent: (await siteKeys([id])).agents[0], held: null }, lease }
  }

  async function readSnapshot(): Promise<FundSnapshot> {
    const network = resolveAlgodConfig().network
    // Cannot fire today: the network is the build's, and the node setting
    // changes only which node is asked. Before any read all the same, so the
    // pin holds if the network ever becomes a setting.
    if (pin !== undefined && network !== pin.network) throw new PinnedGrantError('network')
    // First: a node on another network lists none of this account's grants.
    const minFee = checkedMinFee(await readCheckedParams(network))
    const ids = { usdcAssetId: await resolveUsdcAssetId(), escrowAppId: resolveEscrowAppId() }
    const [{ grant, lease }, main, ticketMbr] = await Promise.all([
      readSiteGrant(network),
      readAtOrAfter(
        () => readAccount(mainAddress, ids),
        (account) => [account.round],
        readRevokeFloor(network, mainAddress),
        pause,
        // Only an answer from a round that is behind is worth reading again
        // here: a read that fails goes to the page, which offers Try again.
        { isFinal: () => true },
      ),
      resolveTicketMbr(),
    ])
    // Not for a Settings top-up: its row offers this by itself.
    const stuck =
      pin === undefined && (grant.held?.openTickets ?? 0n) > 0n
        ? (await readOverdueTickets({ owner: mainAddress, grantId: grant.id }).catch(() => []))
            // A node's claim is the node's to finish, for a fee this can't foretell.
            .filter((t) => t.verdict === 'refundInactive')
        : []
    return {
      network,
      main,
      grant,
      lease,
      ticketMbr,
      minFee,
      algoUsdPrice: getLastSeenAlgoUSDPrice(),
      stuck,
    }
  }

  // record and send are handed a snapshot by their caller: no path inside these
  // deps may write or pay for a grant the read did not hold to the pin.
  function assertPinned(snapshot: FundSnapshot): void {
    if (pin === undefined) return
    if (snapshot.network !== pin.network) throw new PinnedGrantError('network')
    if (snapshot.grant.id !== pin.grantId || snapshot.grant.held === null) {
      throw new PinnedGrantError('switched-off')
    }
  }

  async function record(snapshot: FundSnapshot): Promise<{ note: Uint8Array }> {
    assertPinned(snapshot)
    if (args.credentialId === null) {
      throw new ConnectStoreError('no session credential to keep the app list under')
    }
    const escrowAppId = resolveEscrowAppId()
    const codecs = await connectCodecs(client, mainAddress)
    // Sealed first: an origin no note can carry must leave no row behind for
    // a grant that will never be made.
    const note = await sealGrantNote(
      { origin, grantId: snapshot.grant.id },
      { escrowAppId, owner: mainAddress },
      codecs.note,
    )
    await saveConnectGrant(
      args.credentialId,
      { network: snapshot.network, origin, escrowAppId, grantId: snapshot.grant.id },
      codecs.store,
    )
    return { note }
  }

  async function send(
    plan: GrantFundingPlan,
    snapshot: FundSnapshot,
    note: Uint8Array,
  ): Promise<void> {
    assertPinned(snapshot)
    await sendGrantCalls(plan.calls, {
      network: snapshot.network,
      owner: mainAddress,
      sign: args.sign,
      minFee: snapshot.minFee,
      note,
      lease: snapshot.lease,
    })
  }

  async function refundStuck(snapshot: FundSnapshot): Promise<void> {
    try {
      await endTickets({
        network: snapshot.network,
        owner: mainAddress,
        sign: args.sign,
        minFee: snapshot.minFee,
        tickets: snapshot.stuck,
      })
    } catch {
      // The approval stands without it, and Settings offers it again.
    }
  }

  async function swap(
    usdcIn: bigint,
    minAlgo: bigint,
    onSigned: (ref: SwapRef) => void,
  ): Promise<{ confirmedRound: bigint }> {
    const result = await convertUsdcToAlgo({
      signer: { sign: args.sign },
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
    refundStuck,
    pause,
  }
}
