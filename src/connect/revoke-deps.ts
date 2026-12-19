/**
 * The chain side of a revoke (./revoke), for whatever holds the keys: the app's
 * session worker (./revoke-chain) or the recovery phrase in the dev script
 * (scripts/connect-revoke.ts). Both run this same read and send, so the
 * script's real run on mainnet exercises what the Settings button does.
 *
 * Importable from Node: nothing here reaches the app's config (the algod
 * setting, the escrow globals), which the caller hands in.
 */
import algosdk from 'algosdk'

import type { Network } from '../algorand/algod'
import { makeAccountTransactionSigner } from '../algorand/signer'
import type { Signer } from '../auth/sign-submit'
import { classifyCard } from './card-state'
import {
  checkedMinFee,
  ConnectChainReadError,
  readAccount,
  readCheckedParams,
  readTombstones,
  type TombstoneReadContext,
} from './chain'
import type { GenerationKeys } from './generation'
import { RevokeReadRefusedError, type RevokeDeps } from './revoke'
import { raiseRevokeFloor, readAtOrAfter, readRevokeFloor, type FloorStorage } from './revoke-floor'
import { buildKillGroup, buildSweepGroup } from './revoke-group'
import type { KillPlan, RevokeSnapshot, SweepPlan } from './revoke-plan'
import { GroupNotSentError, groupSendDeps, sendAndConfirm, type SendStage } from './send-group'

// A page the user is waiting on, as ./chain's reads; retried by readAtOrAfter.
const READ_TIMEOUT_MS = 15_000

export type RevokeGroupKind = 'kill' | 'sweep'

export interface RevokeCore {
  network: Network
  mainAddress: string
  /** The row's card: the keys must derive it, or the read is refused. */
  cardAddress: string
  /**
   * The algod to use, asked for once per read and once per send, so a read
   * and a send each stay on one node: the setting can change under them.
   */
  algod(): algosdk.Algodv2
  /**
   * The algod a group is checked against, sent to, waited on and watched
   * through, asked for once per send: one that sends each request once
   * (./send-group), on the same setting as `algod`.
   */
  sendAlgod(): algosdk.Algodv2
  ids(): Promise<{ usdcAssetId: bigint; escrowAppId: bigint }>
  /**
   * Throws RevokeReadRefusedError('account-changed') unless the account the
   * keys come from is `mainAddress`.
   */
  checkAccount(): Promise<void>
  /** The card and tombstone public keys for the row's origin and generation. */
  keys(): Promise<GenerationKeys>
  signers: {
    /** Signs as the user's account; in a sweep, for the card's legs too. */
    main: Signer
    card: Signer
    /** Signs only the tombstone's own `setTombstone` call (./tombstone-rule). */
    tombstone: Signer
  }
  /** Where the floor is kept; localStorage when omitted. */
  storage?: FloorStorage | null
  pause?(ms: number): Promise<void>
  /** Sees each group as built, before anything signs it. A throw sends nothing. */
  inspect?(kind: RevokeGroupKind, txns: readonly algosdk.Transaction[]): void
  /** Each group that confirmed, with its ids. */
  onConfirmed?(kind: RevokeGroupKind, result: { confirmedRound: bigint; txIds: string[] }): void
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export function revokeDeps(core: RevokeCore): Omit<RevokeDeps, 'onStage'> {
  const { network, mainAddress, cardAddress } = core
  const pause = core.pause ?? sleep

  async function readSnapshot(minRound: bigint): Promise<RevokeSnapshot> {
    const algod = core.algod()
    // First: on another network every tombstone reads as never written.
    const params = await readCheckedParams(network, READ_TIMEOUT_MS, algod)
    const minFee = checkedMinFee(params)
    // Both sides of the derivation: the worker answers for whichever account
    // is loaded when asked, and another tab can load a different one.
    await core.checkAccount()
    const keys = await core.keys()
    await core.checkAccount()
    if (algosdk.encodeAddress(keys.card) !== cardAddress) {
      throw new RevokeReadRefusedError('card-mismatch')
    }
    const tombstoneAddress = algosdk.encodeAddress(keys.tombstone)
    const ids = await core.ids()
    const ctx: TombstoneReadContext = { escrowAppId: ids.escrowAppId, params }
    const [main, card, tombstones] = await readAtOrAfter(
      () =>
        Promise.all([
          readAccount(mainAddress, ids, READ_TIMEOUT_MS, algod),
          readAccount(cardAddress, ids, READ_TIMEOUT_MS, algod),
          readTombstones([tombstoneAddress], ctx, READ_TIMEOUT_MS, algod),
        ]),
      ([m, c, t]) => [m.round, c.round, t.round],
      minRound,
      pause,
    )
    // An answer missing from the batch is an unread tombstone, never an
    // absent one: read as "not revoked" it would plan a second record.
    const revoked = tombstones.revoked[0]
    if (tombstones.revoked.length !== 1 || typeof revoked !== 'boolean') {
      throw new ConnectChainReadError('algod did not answer for the tombstone')
    }
    return {
      network,
      main,
      card,
      cardClass: classifyCard(card, mainAddress),
      tombstone: { address: tombstoneAddress, revoked, round: tombstones.round },
      tombstoneMbr: tombstones.mbr,
      minFee,
    }
  }

  async function send(
    kind: RevokeGroupKind,
    build: (params: algosdk.SuggestedParams) => algosdk.AtomicTransactionComposer,
    onSend?: (stage: SendStage) => void,
  ): Promise<{ confirmedRound: bigint }> {
    const algod = core.sendAlgod()
    // Checked again, not carried over from the read: these params fix the
    // network the group is signed for.
    const params = await readCheckedParams(network, READ_TIMEOUT_MS, algod)
    const group = build(params)
    try {
      core.inspect?.(
        kind,
        group.buildGroup().map((t) => t.txn),
      )
    } catch (err) {
      throw new GroupNotSentError(err)
    }
    const result = await sendAndConfirm(group, groupSendDeps(network, algod, onSend))
    core.onConfirmed?.(kind, result)
    return { confirmedRound: result.confirmedRound }
  }

  async function sendKill(plan: KillPlan, s: RevokeSnapshot, onSend?: (stage: SendStage) => void) {
    const ids = await core.ids()
    return send(
      'kill',
      (params) =>
        buildKillGroup(plan, {
          main: mainAddress,
          tombstone: s.tombstone.address,
          card: cardAddress,
          escrowAppId: ids.escrowAppId,
          params,
          mainSigner: makeAccountTransactionSigner(core.signers.main, mainAddress),
          tombstoneSigner: makeAccountTransactionSigner(
            core.signers.tombstone,
            s.tombstone.address,
          ),
          cardSigner: makeAccountTransactionSigner(core.signers.card, cardAddress),
        }),
      onSend,
    )
  }

  async function sendSweep(plan: SweepPlan, _s: RevokeSnapshot, onSend?: (s: SendStage) => void) {
    const ids = await core.ids()
    return send(
      'sweep',
      (params) =>
        buildSweepGroup(plan, {
          main: mainAddress,
          card: cardAddress,
          usdcAssetId: ids.usdcAssetId,
          escrowAppId: ids.escrowAppId,
          params,
          // Main is the card's auth-addr once the kill has landed: algosdk
          // names it as each card leg's signer (`sgnr`).
          mainSigner: makeAccountTransactionSigner(core.signers.main, mainAddress),
        }),
      onSend,
    )
  }

  return {
    readSnapshot,
    sendKill,
    sendSweep,
    floor: () => readRevokeFloor(network, mainAddress, core.storage),
    raiseFloor: (round) => raiseRevokeFloor(network, mainAddress, round, core.storage),
  }
}
