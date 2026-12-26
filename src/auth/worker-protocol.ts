/**
 * Shared message-handling logic for SharedWorker and dedicated Worker entry
 * points. Holds the XHD rootKey (PRF → BIP-39 seed → fromSeed) and signs via
 * xhd-wallet-api for KeyContext.Address account 0 key 0 — the user's stable
 * Algorand account.
 *
 * The 32-byte PRF entropy is also held in worker RAM so that the user can
 * export the canonical 24-word BIP-39 phrase that reconstructs the same XHD
 * address in an ARC-52-aware wallet (e.g. Lute). It is zeroed on `clear`.
 *
 * An auxiliary slot holds a second, transient rootKey beside the primary for
 * the atomic account-sweep groups, always as the sweep's SOURCE: recovery or
 * an account move from a phrase (`loadAuxiliaryFromPhrase`), an account move
 * from the source passkey (`loadAuxiliary`). `sign` picks a slot with
 * `signWith`; `clearAuxiliary` zeroes only the aux slot, `clear` both.
 *
 * The rootKey and prfBytes never cross the port. Replies carry signatures and
 * public keys, except the deliberate secrets: `derive` (a purpose-bound AGE
 * identity), `connectGrantSeed` and `connectAgentSeed` (a key on a spending
 * grant, after UV) and `exportPhrase`.
 *
 * The primary slot also yields the Solana account (`solanaKey`, `solanaSign`),
 * derived from the same `prfBytes` by the SDK's `solanaKeyFromEntropy`, so the
 * one exported phrase recovers both accounts. It is derived on first use, since
 * an Algorand-only session never pays for the BIP-39 stretch twice, and zeroed
 * with the primary slot. The auxiliary slot holds the source account's Solana
 * key beside its rootKey, so an account move sweeps both rails: derived at
 * load from the phrase or the source credential's PRF bytes, which aren't
 * kept, and zeroed with the aux slot. The legacy loader has none, since that
 * cohort predates the Solana rail.
 */

import { XHDWalletAPI, KeyContext } from '@algorandfoundation/xhd-wallet-api'
import { ed25519 } from '@noble/curves/ed25519.js'
import { entropyToMnemonic } from '@scure/bip39'
import { wordlist as englishWordlist } from '@scure/bip39/wordlists/english.js'
import {
  type SolanaKey,
  solanaKeyFromEntropy,
  solanaKeyFromPhrase,
} from '@txnlab/zerosignal/accounts/solana'
import { xhdRootFromPhrase } from '@txnlab/zerosignal/accounts/xhd'

import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import { genesisHashOf, resolveNetwork } from '../algorand/network'
import { MAX_AGENT_KEYS, deriveAgentKeySeed } from '../connect/agent-key'
import { deriveGrantKeySeed, deriveGrantLease } from '../connect/grant-key'
import { canonicalConnectOrigin } from '../connect/origin'
import { connectOriginAllowed, connectOriginPolicy } from '../connect/origin-policy'
import { ConnectDerivationError, deriveConnectSeed } from '../connect/seed'
import { deriveConnectTombstonePublicKey, deriveConnectTombstoneSeed } from '../connect/tombstone'
import { tombstoneSetAllowed } from '../connect/tombstone-rule'
import { deriveAgeIdentityFromRootKey } from './age-identity'

// ─── Wire protocol ──────────────────────────────────────────────────────────

export type VaultErrorKind =
  | 'no-session-key'
  | 'sign-failed'
  | 'unknown-message'
  | 'internal'
  | 'invalid-phrase'
  | 'no-prf-bytes'
  | 'invalid-connect-request'

/** Omitted means `'primary'`. */
export type SignSlot = 'primary' | 'auxiliary'

/**
 * Which of an origin's Connect keys signs. Each key has its own rule for what
 * it will sign: the card signs any transaction, the tombstone key only the
 * escrow call that writes its own revocation record
 * (`../connect/tombstone-rule.ts`).
 */
export type ConnectSignKey = 'card' | 'tombstone'

export type VaultRequest =
  | {
      type: 'load'
      rootKey: number[]
      publicKey: number[]
      prfBytes: number[]
      loadedAt: number
    }
  | { type: 'status' }
  | { type: 'sign'; message: number[]; signWith?: SignSlot }
  /**
   * The reserve-request payer signature (SPEC.md §3a), which the node checks
   * with a bare `ed25519.Verify` over a 32-byte digest. It is the same raw
   * Ed25519 sign as `sign`: the worker adds no tag and checks for none, so
   * the caller supplies all framing, and nothing here keeps a "TX" or
   * "Program" message from being signed. The boundary is the origin. Always
   * the primary slot, since a reserve is signed by the payer.
   */
  | { type: 'signBytes'; digest: number[] }
  /**
   * Derive a purpose-bound AGE identity from the selected slot's rootKey via
   * HKDF-SHA-256(rootKey, info=`info`) → ed25519 seed → X25519 scalar →
   * Bech32 (`AGE-SECRET-KEY-1...`). The rootKey itself NEVER crosses the
   * port — only the derived identity string does. Distinct `info` strings
   * yield independent identities, so a dek.content identity cannot read
   * material sealed under a different purpose.
   *
   * Slot defaults to `'primary'`; the auxiliary slot exists for flows
   * (e.g. /recover) that need to derive the lost account's dek.content
   * from a phrase-loaded rootKey before re-encrypting under the new
   * primary slot's dek.content. Replies `no-session-key` when the
   * requested slot is empty.
   */
  | { type: 'derive'; info: string; slot?: SignSlot }
  /**
   * ZeroSignal Connect: the public key one site has on each of these spending
   * grants, and its groups' lease (`../connect/grant-key.ts`), from the
   * primary rootKey, for the network and escrow app this build is on. No key
   * material crosses the port, so this needs no UV. Replies
   * `invalid-connect-request` for an origin or a grant id it refuses.
   */
  | { type: 'connectGrantKeys'; origin: string; grantIds: string[] }
  /**
   * ZeroSignal Connect: the Ed25519 seed of a site's key on one spending
   * grant. Unlike `derive`, the bytes that cross the port are a key that
   * spends, handed on to another origin; the worker builds the HKDF input
   * itself, with its own network and app id, so no caller-chosen `info`
   * reaches this path. The page that asks must have run a fresh UV assertion
   * first, as for `exportPhrase`. Refuses what `connectGrantKeys` does, and
   * an origin this build does not let connect
   * (`../connect/origin-policy.ts`): the page checks that too, and this is
   * the check no page path can skip.
   */
  | { type: 'connectGrantSeed'; origin: string; grantId: string }
  /**
   * The public keys numbered `from` to `from + count - 1` of a spending grant
   * the user made themselves (`../connect/agent-key.ts`), whether or not they
   * were ever put on it. From the primary rootKey, for this build's network
   * and escrow app. No key material crosses the port, so this needs no UV.
   */
  | { type: 'connectAgentKeys'; grantId: string; from: number; count: number }
  /**
   * The Ed25519 seed of one such key, for the user to give a CI job or another
   * agent. The page that asks must have run a fresh UV assertion first, as for
   * `exportPhrase`. No origin policy applies: the seed goes to the user, on
   * this page, and to no other origin.
   */
  | { type: 'connectAgentSeed'; grantId: string; index: number }
  /**
   * ZeroSignal Connect, for the accounts it gave apps before spending grants
   * ("cards"): the public keys for one origin and generation, the
   * card's and its tombstone key's (`../connect/tombstone.ts`). No key
   * material crosses the port, so this needs no UV. The keys are not secrets
   * either: the page names the tombstone's box to algod on every read.
   * `slot: 'auxiliary'` answers for the account an account move is leaving,
   * so the move can see which of its apps still hold money; replies
   * `no-session-key` when that slot is empty.
   */
  | { type: 'connectKeys'; origin: string; generation: number; slot?: SignSlot }
  /**
   * ZeroSignal Connect: sign a transaction as one of an origin's card keys, so
   * the page can revoke the card without a seed crossing the port. Primary
   * slot only.
   *
   * `key: 'card'` signs only bytes that carry algosdk's transaction tag
   * (`TX`): not a LogicSig program, which would delegate the account, and not
   * arbitrary data. `key: 'tombstone'` signs only the `setTombstone` call that
   * writes that key's own box, on this build's escrow app and network, byte
   * for byte (`../connect/tombstone-rule.ts`): the box is the revocation
   * record, and the key signs nothing else. Unlike `connectGrantSeed` both answer
   * for an origin the build no longer lets connect, since revoking such an
   * app still needs them.
   */
  | {
      type: 'connectSign'
      origin: string
      generation: number
      key: ConnectSignKey
      message: number[]
    }
  | { type: 'clear'; fromBroadcast?: boolean }
  | { type: 'clearAuxiliary' }
  | { type: 'ping' }
  | { type: 'exportPhrase' }
  /**
   * Recovery: ingest a 24-word BIP-39 phrase and load the derived rootKey
   * into the AUXILIARY slot (the lost account is the SOURCE of the sweep;
   * the fresh passkey-derived account, loaded into the primary slot by the
   * subsequent cold-start, is the destination).
   *
   * Derivation: the SDK's xhdRootFromPhrase (BIP-39 seed → fromSeed →
   * keyGen), as Go's keystore loads the phrase. Retains no `prfBytes` (the
   * aux slot never re-exports a phrase) and does NOT broadcast `loaded` (aux
   * lifecycle is private to the flow that loaded it). Surfaces
   * `invalid-phrase` on a bad phrase.
   */
  | { type: 'loadAuxiliaryFromPhrase'; phrase: string }
  /**
   * Account move: the SOURCE account's rootKey, which the main thread derived
   * from a PRF assertion on the source credential. Pre-derived, unlike
   * `loadAuxiliaryFromPhrase`, because the worker has no WebAuthn. No
   * `prfBytes` retained and no `loaded` broadcast; `prfBytes`, when sent,
   * derive the source's Solana key and are dropped.
   */
  | { type: 'loadAuxiliary'; rootKey: number[]; publicKey: number[]; prfBytes?: number[] }
  /** A slot's Solana account (default primary): its public key and base58 address. */
  | { type: 'solanaKey'; slot?: SignSlot }
  /**
   * Raw Ed25519 with a slot's Solana key (default primary), over exactly the
   * bytes given: the SDK's `SolanaSigner` sends both its reserve and ack
   * digests (`signBytes`) and transaction messages (`signTransactionMessage`)
   * here. Like `signBytes`, the worker adds no framing and checks for none.
   */
  | { type: 'solanaSign'; message: number[]; slot?: SignSlot }

/** Map from request `type` to the shape of the matching success response. */
export interface VaultResponseByType {
  load: { ok: true }
  status: {
    hasKey: boolean
    loadedAt: number | null
    publicKey: number[] | null
    /** Whether an auxiliary rootKey is currently held alongside the primary. */
    hasAuxiliaryKey: boolean
    auxiliaryLoadedAt: number | null
    auxiliaryPublicKey: number[] | null
  }
  sign: { signature: number[] }
  signBytes: { signature: number[] }
  derive: { identity: string }
  connectGrantKeys: { keys: number[][]; lease: number[] }
  connectGrantSeed: { seed: number[]; publicKey: number[] }
  connectAgentKeys: { keys: number[][] }
  connectAgentSeed: { seed: number[]; publicKey: number[] }
  connectKeys: { card: number[]; tombstone: number[] }
  connectSign: { signature: number[] }
  clear: { ok: true }
  clearAuxiliary: { ok: true }
  ping: { pong: true }
  exportPhrase: { phrase: string }
  loadAuxiliaryFromPhrase: { publicKey: number[]; loadedAt: number }
  loadAuxiliary: { loadedAt: number }
  solanaKey: { publicKey: number[]; address: string }
  solanaSign: { signature: number[] }
}

export type VaultSuccess = {
  [K in keyof VaultResponseByType]: { type: K } & VaultResponseByType[K]
}[keyof VaultResponseByType]

export interface VaultErrorResponse {
  type: 'error'
  kind: VaultErrorKind
  message: string
}

export type VaultResponseBody = VaultSuccess | VaultErrorResponse

/** A correlated response — always carries the originating request's `id`. */
export type VaultResponse = VaultResponseBody & { id: number }

/** Unsolicited port messages (no `id`) emitted by the worker. */
export type VaultBroadcast =
  | { type: 'hello' }
  | { type: 'loaded'; publicKey: number[]; loadedAt: number }
  | { type: 'cleared'; fromBroadcast: boolean }

/** Anything the worker can send down a port. */
export type VaultPortMessage = VaultResponse | VaultBroadcast

/** Anything the client can send up a port. Always correlated. */
export type VaultRequestMessage = VaultRequest & { id: number }

// ─── Handler ────────────────────────────────────────────────────────────────

export interface MessagePortLike {
  postMessage(msg: VaultPortMessage): void
}

interface State {
  rootKey: Uint8Array | null
  publicKey: Uint8Array | null
  prfBytes: Uint8Array | null
  loadedAt: number | null
  /** The primary slot's Solana account, derived from `prfBytes` on first use. */
  solanaKey: SolanaKey | null
  /**
   * Transient second rootKey used by dual-signer flows (atomic sweep). Held
   * for the duration of one composed group, then zeroized via
   * `clearAuxiliary` (or `clear`). No prfBytes are tracked alongside — the
   * aux slot is sign-only and never exports a phrase.
   */
  auxRootKey: Uint8Array | null
  auxPublicKey: Uint8Array | null
  auxLoadedAt: number | null
  /** The aux account's Solana key, when its loader had the entropy for one. */
  auxSolanaKey: SolanaKey | null
  ports: MessagePortLike[]
}

const state: State = {
  rootKey: null,
  publicKey: null,
  prfBytes: null,
  loadedAt: null,
  solanaKey: null,
  auxRootKey: null,
  auxPublicKey: null,
  auxLoadedAt: null,
  auxSolanaKey: null,
  ports: [],
}

const wallet = new XHDWalletAPI()

export function registerPort(port: MessagePortLike) {
  state.ports.push(port)
}

function broadcast(msg: VaultBroadcast) {
  for (const port of state.ports) {
    try {
      port.postMessage(msg)
    } catch {
      // port may be gone; ignore
    }
  }
}

function zero(bytes: Uint8Array) {
  bytes.fill(0)
}

function clearAuxiliaryState() {
  if (state.auxRootKey) zero(state.auxRootKey)
  if (state.auxSolanaKey) zero(state.auxSolanaKey.seed)
  state.auxRootKey = null
  state.auxPublicKey = null
  state.auxLoadedAt = null
  state.auxSolanaKey = null
}

function clearPrimaryState() {
  if (state.rootKey) zero(state.rootKey)
  if (state.prfBytes) zero(state.prfBytes)
  if (state.solanaKey) zero(state.solanaKey.seed)
  state.rootKey = null
  state.publicKey = null
  state.prfBytes = null
  state.loadedAt = null
  state.solanaKey = null
}

function primarySolanaKey(): SolanaKey | null {
  if (!state.prfBytes) return null
  state.solanaKey ??= solanaKeyFromEntropy(state.prfBytes)
  return state.solanaKey
}

function solanaKeyIn(slot: SignSlot): SolanaKey | null {
  return slot === 'auxiliary' ? state.auxSolanaKey : primarySolanaKey()
}

function clearState() {
  clearPrimaryState()
  clearAuxiliaryState()
}

/** Whether `message` starts with `TX`, the tag algosdk signs a transaction under. */
function hasTransactionTag(message: readonly number[]): boolean {
  return message.length > 2 && message[0] === 0x54 && message[1] === 0x58
}

function isVaultRequestMessage(data: unknown): data is VaultRequestMessage {
  if (!data || typeof data !== 'object') return false
  const obj = data as Record<string, unknown>
  return typeof obj.id === 'number' && typeof obj.type === 'string'
}

export function handleMessage(port: MessagePortLike, data: unknown) {
  if (!isVaultRequestMessage(data)) {
    // Ignore malformed frames — no id to correlate against.
    return
  }

  const { id } = data

  const replySuccess = (body: VaultSuccess) => {
    port.postMessage({ id, ...body })
  }
  const replyError = (kind: VaultErrorKind, message: string) => {
    port.postMessage({ id, type: 'error', kind, message })
  }

  switch (data.type) {
    case 'load': {
      // Clear primary only — a concurrent auxiliary slot is independent
      // and must survive a primary (re-)load. Recovery relies on this:
      // `loadAuxiliaryFromPhrase` runs first, then `coldStart` loads the
      // fresh passkey-derived primary, then the sweep signs with both.
      clearPrimaryState()
      state.rootKey = new Uint8Array(data.rootKey)
      state.publicKey = new Uint8Array(data.publicKey)
      state.prfBytes = new Uint8Array(data.prfBytes)
      state.loadedAt = data.loadedAt
      broadcast({
        type: 'loaded',
        publicKey: Array.from(state.publicKey),
        loadedAt: state.loadedAt,
      })
      replySuccess({ type: 'load', ok: true })
      break
    }
    case 'status': {
      replySuccess({
        type: 'status',
        hasKey: !!state.rootKey,
        loadedAt: state.loadedAt,
        publicKey: state.publicKey ? Array.from(state.publicKey) : null,
        hasAuxiliaryKey: !!state.auxRootKey,
        auxiliaryLoadedAt: state.auxLoadedAt,
        auxiliaryPublicKey: state.auxPublicKey ? Array.from(state.auxPublicKey) : null,
      })
      break
    }
    case 'sign': {
      const slot: SignSlot = data.signWith ?? 'primary'
      const key = slot === 'auxiliary' ? state.auxRootKey : state.rootKey
      if (!key) {
        replyError('no-session-key', `no ${slot} session key loaded`)
        return
      }
      const message = new Uint8Array(data.message)
      wallet
        .signAlgoTransaction(key, KeyContext.Address, 0, 0, message)
        .then((sig) => replySuccess({ type: 'sign', signature: Array.from(sig) }))
        .catch((err: unknown) =>
          replyError('sign-failed', err instanceof Error ? err.message : String(err)),
        )
      break
    }
    case 'signBytes': {
      const key = state.rootKey
      if (!key) {
        replyError('no-session-key', 'no primary session key loaded')
        return
      }
      const digest = new Uint8Array(data.digest)
      // The raw Ed25519 sign the SDK's xhdSigner uses, which the node checks
      // with a bare ed25519.Verify. Not signData: it refuses any message that
      // starts with an Algorand domain tag, about 1 random digest in 2,700.
      wallet
        .signAlgoTransaction(key, KeyContext.Address, 0, 0, digest)
        .then((sig) => replySuccess({ type: 'signBytes', signature: Array.from(sig) }))
        .catch((err: unknown) =>
          replyError('sign-failed', err instanceof Error ? err.message : String(err)),
        )
      break
    }
    case 'derive': {
      const slot: SignSlot = data.slot ?? 'primary'
      const key = slot === 'auxiliary' ? state.auxRootKey : state.rootKey
      if (!key) {
        replyError('no-session-key', `no ${slot} session key loaded`)
        return
      }
      try {
        const identity = deriveAgeIdentityFromRootKey(key, data.info)
        replySuccess({ type: 'derive', identity })
      } catch (err) {
        replyError('internal', err instanceof Error ? err.message : String(err))
      }
      break
    }
    case 'connectGrantKeys':
    case 'connectGrantSeed': {
      // The literal, for the reason the card's requests below give.
      if (import.meta.env.VITE_ZS_CONNECT !== '1') {
        replyError('unknown-message', `unknown message type: ${data.type}`)
        return
      }
      const key = state.rootKey
      if (!key) {
        replyError('no-session-key', 'no primary session key loaded')
        return
      }
      let seed: Uint8Array | null = null
      try {
        const origin = canonicalConnectOrigin(data.origin)
        if (
          data.type === 'connectGrantSeed' &&
          origin !== null &&
          !connectOriginAllowed(origin, connectOriginPolicy(), resolveNetwork())
        ) {
          replyError('invalid-connect-request', 'this origin may not connect')
          return
        }
        const scope = {
          network: resolveNetwork(),
          escrowAppId: resolveEscrowAppId(),
          origin: data.origin,
        }
        if (data.type === 'connectGrantKeys') {
          const keys = data.grantIds.map((id) => {
            seed = deriveGrantKeySeed(key, scope, id)
            const publicKey = Array.from(ed25519.getPublicKey(seed))
            seed.fill(0)
            return publicKey
          })
          const lease = Array.from(deriveGrantLease(key, scope))
          replySuccess({ type: 'connectGrantKeys', keys, lease })
        } else {
          seed = deriveGrantKeySeed(key, scope, data.grantId)
          replySuccess({
            type: 'connectGrantSeed',
            seed: Array.from(seed),
            publicKey: Array.from(ed25519.getPublicKey(seed)),
          })
        }
      } catch (err) {
        if (err instanceof ConnectDerivationError) {
          replyError('invalid-connect-request', err.message)
        } else {
          replyError('internal', err instanceof Error ? err.message : String(err))
        }
      } finally {
        seed?.fill(0)
      }
      break
    }
    case 'connectAgentKeys':
    case 'connectAgentSeed': {
      // The literal, for the reason the card's requests below give.
      if (import.meta.env.VITE_ZS_CONNECT !== '1') {
        replyError('unknown-message', `unknown message type: ${data.type}`)
        return
      }
      const key = state.rootKey
      if (!key) {
        replyError('no-session-key', 'no primary session key loaded')
        return
      }
      let seed: Uint8Array | null = null
      try {
        const scope = { network: resolveNetwork(), escrowAppId: resolveEscrowAppId() }
        if (data.type === 'connectAgentKeys') {
          // Before the loop: a page's absurd count must not hold the worker,
          // which every tab signs through.
          if (!Number.isInteger(data.count) || data.count < 1 || data.count > MAX_AGENT_KEYS) {
            throw new ConnectDerivationError(`not a number of agent keys: ${data.count}`)
          }
          const keys: number[][] = []
          for (let i = 0; i < data.count; i++) {
            seed = deriveAgentKeySeed(key, scope, data.grantId, data.from + i)
            keys.push(Array.from(ed25519.getPublicKey(seed)))
            seed.fill(0)
          }
          replySuccess({ type: 'connectAgentKeys', keys })
        } else {
          seed = deriveAgentKeySeed(key, scope, data.grantId, data.index)
          replySuccess({
            type: 'connectAgentSeed',
            seed: Array.from(seed),
            publicKey: Array.from(ed25519.getPublicKey(seed)),
          })
        }
      } catch (err) {
        if (err instanceof ConnectDerivationError) {
          replyError('invalid-connect-request', err.message)
        } else {
          replyError('internal', err instanceof Error ? err.message : String(err))
        }
      } finally {
        seed?.fill(0)
      }
      break
    }
    case 'connectKeys':
    case 'connectSign': {
      // The literal, so a build without the flag carries a worker that will
      // not derive a Connect key whatever page asks.
      if (import.meta.env.VITE_ZS_CONNECT !== '1') {
        replyError('unknown-message', `unknown message type: ${data.type}`)
        return
      }
      // Only connectKeys reads the auxiliary slot: it hands out public keys,
      // where connectSign hands out a signature.
      const slot: SignSlot =
        data.type === 'connectKeys' && data.slot === 'auxiliary' ? 'auxiliary' : 'primary'
      const key = slot === 'auxiliary' ? state.auxRootKey : state.rootKey
      if (!key) {
        replyError('no-session-key', `no ${slot} session key loaded`)
        return
      }
      let seed: Uint8Array | null = null
      try {
        if (data.type === 'connectSign') {
          const signKey = data.key as string
          if (signKey !== 'card' && signKey !== 'tombstone') {
            replyError('invalid-connect-request', `unknown connect key: ${String(data.key)}`)
            return
          }
          if (!hasTransactionTag(data.message)) {
            replyError('invalid-connect-request', 'not a transaction')
            return
          }
          if (signKey === 'tombstone') {
            // The build's own app and network, never ones the page names.
            // Read before any seed exists: a build missing its app id
            // throws here and replies with an error.
            const escrowAppId = resolveEscrowAppId()
            const genesisHash = genesisHashOf(resolveNetwork())
            // Never the card's seed on this path: its signature is not
            // what this request is for.
            seed = deriveConnectTombstoneSeed(key, data.origin, data.generation)
            const message = new Uint8Array(data.message)
            if (
              !tombstoneSetAllowed(message, ed25519.getPublicKey(seed), escrowAppId, genesisHash)
            ) {
              replyError('invalid-connect-request', 'not the tombstone call for this key')
              return
            }
            replySuccess({
              type: 'connectSign',
              signature: Array.from(ed25519.sign(message, seed)),
            })
            return
          }
        }
        seed = deriveConnectSeed(key, data.origin, data.generation)
        if (data.type === 'connectKeys') {
          replySuccess({
            type: 'connectKeys',
            card: Array.from(ed25519.getPublicKey(seed)),
            tombstone: Array.from(
              deriveConnectTombstonePublicKey(key, data.origin, data.generation),
            ),
          })
        } else {
          replySuccess({
            type: 'connectSign',
            signature: Array.from(ed25519.sign(new Uint8Array(data.message), seed)),
          })
        }
      } catch (err) {
        if (err instanceof ConnectDerivationError) {
          replyError('invalid-connect-request', err.message)
        } else {
          replyError('internal', err instanceof Error ? err.message : String(err))
        }
      } finally {
        seed?.fill(0)
      }
      break
    }
    case 'clear': {
      // Both the clear and its broadcast are unconditional. A "did this clear
      // actually revoke something" predicate was considered and rejected: in
      // fallback mode each tab has its OWN dedicated worker, and a tab that
      // learned publicKey from a peer's `loaded` broadcast holds no rootKey at
      // all. Gating on that predicate would make a logout in such a tab silent,
      // leaving the key live in the tab that does hold it. `fromBroadcast` is
      // what terminates the cross-tab republish loop; it is origin, not content.
      clearState()
      broadcast({ type: 'cleared', fromBroadcast: data.fromBroadcast ?? false })
      replySuccess({ type: 'clear', ok: true })
      break
    }
    case 'clearAuxiliary': {
      clearAuxiliaryState()
      // Auxiliary lifecycle is private to the flow that loaded it; no
      // cross-tab broadcast — only the primary `cleared` event triggers
      // session-level teardown elsewhere.
      replySuccess({ type: 'clearAuxiliary', ok: true })
      break
    }
    case 'ping': {
      replySuccess({ type: 'ping', pong: true })
      break
    }
    case 'exportPhrase': {
      if (!state.prfBytes) {
        replyError('no-session-key', 'no session key loaded')
        return
      }
      try {
        const phrase = entropyToMnemonic(state.prfBytes, englishWordlist)
        replySuccess({ type: 'exportPhrase', phrase })
      } catch (err) {
        replyError('internal', err instanceof Error ? err.message : String(err))
      }
      break
    }
    case 'loadAuxiliary': {
      // The sweep signs the source's legs from here and the history carry
      // derives its `dek.content`. Cleared first so a prior aux load can't
      // linger. A primary load never clears this slot (the `load` case).
      clearAuxiliaryState()
      try {
        if (data.prfBytes) {
          const prf = new Uint8Array(data.prfBytes)
          try {
            state.auxSolanaKey = solanaKeyFromEntropy(prf)
          } finally {
            zero(prf)
          }
        }
      } catch (err) {
        replyError('internal', err instanceof Error ? err.message : String(err))
        return
      }
      state.auxRootKey = new Uint8Array(data.rootKey)
      state.auxPublicKey = new Uint8Array(data.publicKey)
      state.auxLoadedAt = Date.now()
      replySuccess({ type: 'loadAuxiliary', loadedAt: state.auxLoadedAt })
      break
    }
    case 'loadAuxiliaryFromPhrase': {
      // Recovery: the lost
      // account is loaded into the aux slot so the sweep can sign legs
      // out of it. No `prfBytes` retention — the aux slot is sign-only
      // and never exports a phrase — and no `loaded` broadcast (aux
      // lifecycle is private to the flow that loaded it).
      // The SDK's xhdRootFromPhrase, as Go's keystore loads a phrase. Its
      // refusals are ZsErrors of kind invalid_request (invalid-phrase),
      // read by kind rather than class so the worker doesn't import the
      // SDK's root; anything else is ours.
      xhdRootFromPhrase(data.phrase).then(
        ({ rootKey: auxRootKey, publicKey }) => {
          clearAuxiliaryState()
          try {
            state.auxSolanaKey = solanaKeyFromPhrase(data.phrase)
          } catch (err) {
            zero(auxRootKey)
            replyError('internal', err instanceof Error ? err.message : String(err))
            return
          }
          state.auxRootKey = auxRootKey
          state.auxPublicKey = publicKey
          state.auxLoadedAt = Date.now()
          replySuccess({
            type: 'loadAuxiliaryFromPhrase',
            publicKey: Array.from(publicKey),
            loadedAt: state.auxLoadedAt,
          })
        },
        (err: unknown) =>
          replyError(
            (err as { kind?: unknown } | null)?.kind === 'invalid_request'
              ? 'invalid-phrase'
              : 'internal',
            err instanceof Error ? err.message : String(err),
          ),
      )
      break
    }
    case 'solanaKey': {
      try {
        const slot = data.slot ?? 'primary'
        const key = solanaKeyIn(slot)
        if (!key) {
          replyError('no-session-key', `no ${slot} Solana key loaded`)
          return
        }
        replySuccess({
          type: 'solanaKey',
          publicKey: Array.from(key.publicKey),
          address: key.address,
        })
      } catch (err) {
        replyError('internal', err instanceof Error ? err.message : String(err))
      }
      break
    }
    case 'solanaSign': {
      try {
        const slot = data.slot ?? 'primary'
        const key = solanaKeyIn(slot)
        if (!key) {
          replyError('no-session-key', `no ${slot} Solana key loaded`)
          return
        }
        const signature = ed25519.sign(new Uint8Array(data.message), key.seed)
        replySuccess({ type: 'solanaSign', signature: Array.from(signature) })
      } catch (err) {
        replyError('sign-failed', err instanceof Error ? err.message : String(err))
      }
      break
    }
    default: {
      const exhaustive: never = data
      void exhaustive
      replyError(
        'unknown-message',
        `unknown message type: ${(data as { type?: unknown }).type as string}`,
      )
    }
  }
}
