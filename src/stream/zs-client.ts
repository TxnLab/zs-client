/**
 * The SDK Client the chat app sends turns through, built from the app's own
 * parts: the session worker as signer, the tab's discovery as registry, the
 * tab's routing stores, the profile's IndexedDB journal and the balance guard.
 * The SDK builds its own Wallet, the only one it runs the ticket sweep and
 * refund watchdog for.
 *
 * A Client's config is fixed when it is built, so zsClientSlot hands out the
 * one built for the current inputs, and at the next get after any of them
 * changes (the session, the algod endpoint or token, the staging toggle)
 * replaces it. A change to the algod or staging setting replaces it at once
 * (restartZsClient). Settings read per turn (relaying, TEE) ride the SDK
 * Request instead, so changing them rebuilds nothing.
 */

import { Client, type Config, type Network as ZsNetwork } from '@txnlab/zerosignal'

import { type AlgodConfig, resolveAlgodConfig, zsNetwork } from '../algorand/algod'
import {
  ALGOD_CONFIG_CHANGE_EVENT,
  isAlgodOverrideStorageEvent,
} from '../algorand/algod-endpoint-pref'
import { storageEventMatches } from '../auth/keyed-localstorage'
import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import type { Signer } from '../auth/sign-submit'
import { zsSigner } from '../auth/zs-signer'
import { type SolanaSign, zsSolanaSigner } from '../auth/zs-solana-signer'
import {
  RAIL_CHANGE_EVENT,
  type Rail,
  getRail,
  isRailStorageEvent,
  solanaNetwork,
} from '../rail/rail'
import { getLastSeenAlgoUSDPrice } from '../funding/algo-price'
import { readAccountBalances } from '../funding/balances'
import { MBR_DEPOSIT_SLOTS } from '../funding/funding-floor'
import { readSolanaBalances } from '../funding/solana-balances'
import { railSpendableMicroUsdc } from '../funding/spendable'
import { type ZsSpendGuard, zsSpendGuard } from '../funding/zs-spend-guard'
import { discoveryRegistry } from '../operators/discovery'
import { isAllowLocalhost } from '../operators/host-guard'
import {
  ALLOW_STAGING_CHANGE_EVENT,
  ALLOW_STAGING_STORAGE_KEY,
  getAllowStaging,
} from '../operators/routing-prefs'
import { zsRoutingStores } from '../operators/zs-stores'
import { idbTicketJournal } from '../persistence/zs-journal'
import { zsLogger } from './zs-logger'

/**
 * The unlocked profile a Client pays from. The host builds one per unlock
 * and keeps it until the lock: the slot tells sessions apart by identity, so
 * a turn still holding one from before a lock can't build a Client on it.
 */
export interface ZsSession {
  address: string
  credentialId: string
  signer: Required<Signer>
  /** The same passkey's Solana account, in a build that offers the Solana rail. */
  solana?: { address: string; sign: SolanaSign }
}

/** A Solana-rail session whose Solana account isn't known yet. */
export class ZsNoSolanaAccountError extends Error {
  constructor() {
    super('zs-client: the session has no Solana account')
    this.name = 'ZsNoSolanaAccountError'
  }
}

export interface ZsClient {
  client: Client
  /** The host awaits its refresh() before each turn. */
  spendGuard: ZsSpendGuard
}

export interface ZsClientDeps {
  create(config: Config, signal?: AbortSignal): Promise<Client>
  algod(): AlgodConfig
  escrowAppId(): bigint
  allowStaging(credentialId: string): boolean
  /** The payer's USDC, in base units, as the app's own balance reads take it. */
  readUsdc(address: string): Promise<bigint>
  /** The same, for the passkey's Solana account on network. */
  readSolanaUsdc(address: string, network: ZsNetwork): Promise<bigint>
  rail(credentialId: string): Rail
  solanaNetwork(): ZsNetwork
}

const defaultDeps: ZsClientDeps = {
  create: (config, signal) => Client.create(config, signal),
  algod: resolveAlgodConfig,
  escrowAppId: resolveEscrowAppId,
  allowStaging: getAllowStaging,
  readUsdc: async (address) => (await readAccountBalances(address)).usdcBaseUnits,
  readSolanaUsdc: async (address, network) =>
    (await readSolanaBalances(address, network)).usdcBaseUnits,
  rail: getRail,
  solanaNetwork,
}

// Each reads after "to fix it, ", in the funding panel's terms.
const remedies = {
  fund: 'add funds in the funding panel: ALGO for network fees and payment slots, USDC for messages',
  raiseSlots:
    'wait for a message in flight to finish, or raise your network deposit in the funding panel',
  raiseSpendCap: 'deposit more USDC or switch to a cheaper model',
  recoverTicket:
    'reopen the app after the ticket’s deadline passes; it retries the refund each time it starts',
} satisfies Config['remedies']

interface Inputs {
  session: ZsSession
  rail: Rail
  algod: AlgodConfig
  /** The Solana rail's Network; undefined on Algorand. */
  solana: ZsNetwork | undefined
  allowStaging: boolean
}

function inputsOf(session: ZsSession, deps: ZsClientDeps): Inputs {
  const rail = deps.rail(session.credentialId)
  return {
    session,
    rail,
    algod: deps.algod(),
    solana: rail === 'solana' ? deps.solanaNetwork() : undefined,
    allowStaging: deps.allowStaging(session.credentialId),
  }
}

// What a Client is built from. The session stands for its profile, accounts
// and signers.
function keyOf(i: Inputs, sessionId: number): string {
  return JSON.stringify([
    sessionId,
    i.rail,
    i.algod.network,
    i.algod.endpoint,
    i.algod.token,
    i.solana ?? null,
    i.allowStaging,
  ])
}

// What both rails share: privacy, staging, the stores and the tab's registry.
function sharedConfig(i: Inputs): Omit<Config, 'network' | 'signer' | 'solanaSigner'> {
  return {
    // The IP-privacy setting is read per turn and rides Request.relay.
    privacy: 'relay_required',
    allowPrivacyOverride: true,
    allowStaging: i.allowStaging,
    allowPrivateHosts: isAllowLocalhost(),
    stores: { ...zsRoutingStores(), journal: idbTicketJournal(i.session.credentialId) },
    // The tab's one registry, which the catalog renders too, built for the
    // same rail (discovery.ts). The Client never stops a registry it is handed.
    registry: discoveryRegistry,
    logger: zsLogger(),
  }
}

function configOf(i: Inputs, deps: ZsClientDeps): { config: Config; spendGuard: ZsSpendGuard } {
  const { session, algod: a } = i
  if (i.solana !== undefined) {
    const solana = session.solana
    if (solana === undefined) throw new ZsNoSolanaAccountError()
    const network = i.solana
    const spendGuard = zsSpendGuard({
      readUsdc: () => deps.readSolanaUsdc(solana.address, network),
      spendable: (usdc) => railSpendableMicroUsdc('solana', usdc, null),
    })
    // No remedies: the SDK's own name the Solana funding steps, where the
    // app's name ALGO. The rent pool is sized by the SDK's default slots.
    const config: Config = {
      ...sharedConfig(i),
      solanaSigner: zsSolanaSigner(solana.address, solana.sign),
      network: i.solana,
      spendGuard,
    }
    return { config, spendGuard }
  }
  const spendGuard = zsSpendGuard({
    readUsdc: () => deps.readUsdc(session.address),
    spendable: (usdc) => railSpendableMicroUsdc('algorand', usdc, getLastSeenAlgoUSDPrice()),
  })
  const config: Config = {
    ...sharedConfig(i),
    signer: zsSigner(session.address, session.signer),
    // Explicit, since the SDK defaults to mainnet and to its own escrow app.
    // A blank token is the SDK's to fill: on localnet it sends the preset's
    // well-known dev token where the app sends none.
    network: zsNetwork(a, deps.escrowAppId()),
    concurrentSlots: Number(MBR_DEPOSIT_SLOTS),
    spendGuard,
    remedies,
  }
  return { config, spendGuard }
}

/** Builds a Client for session from the app's current settings. */
export async function buildZsClient(
  session: ZsSession,
  signal?: AbortSignal,
  deps: ZsClientDeps = defaultDeps,
): Promise<ZsClient> {
  const { config, spendGuard } = configOf(inputsOf(session, deps), deps)
  return { client: await deps.create(config, signal), spendGuard }
}

/** A get for a session the slot has closed. */
export class ZsSessionClosedError extends Error {
  constructor() {
    super('zs-client: the session was closed')
    this.name = 'ZsSessionClosedError'
  }
}

export interface ZsClientSlot {
  /**
   * The Client for session as the app's settings stand now, built on first
   * use and rebuilt when what it was built from has changed. A failed build
   * is retried at the next call. The build is shared, so signal ends only
   * this caller's wait.
   */
  get(session: ZsSession, signal?: AbortSignal): Promise<ZsClient>
  /**
   * On lock or logout: closes session's Client, and refuses session from
   * then on with ZsSessionClosedError.
   */
  close(session: ZsSession): Promise<void>
  /**
   * Closes the Client without retiring its session, when something it was
   * built from changes, so it stops reading and paying on the old settings
   * before the next get.
   */
  release(): Promise<void>
}

export function zsClientSlot(deps: ZsClientDeps = defaultDeps): ZsClientSlot {
  let current: { key: string; session: ZsSession; built: Promise<ZsClient> } | undefined
  // The closes, which a build waits for: the SDK refuses a second Client
  // over a journal another still sweeps. A close waits for its Client's build.
  let queue: Promise<unknown> = Promise.resolve()
  const sessionIds = new WeakMap<ZsSession, number>()
  let nextSessionId = 0
  const retired = new WeakSet<ZsSession>()

  function closeCurrent(): Promise<void> {
    const prev = current
    current = undefined
    if (prev === undefined) return Promise.resolve()
    const closed = prev.built.then(
      (z) => z.client.close(),
      // Its get already failed; there is nothing to close.
      () => undefined,
    )
    queue = queue.then(() => closed)
    return closed
  }

  function build(session: ZsSession): Promise<ZsClient> {
    if (retired.has(session)) return Promise.reject(new ZsSessionClosedError())
    let id = sessionIds.get(session)
    if (id === undefined) {
      id = ++nextSessionId
      sessionIds.set(session, id)
    }
    const inputs = inputsOf(session, deps)
    const key = keyOf(inputs, id)
    if (current?.key === key) return current.built
    closeCurrent()
    const built = queue.then(() => {
      const { config, spendGuard } = configOf(inputs, deps)
      return deps.create(config).then((client) => ({ client, spendGuard }))
    })
    const entry = { key, session, built }
    current = entry
    built.catch(() => {
      if (current === entry) current = undefined
    })
    return built
  }

  return {
    get(session, signal) {
      const built = build(session)
      if (signal === undefined) return built
      return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason)
        if (signal.aborted) abort()
        signal.addEventListener('abort', abort, { once: true })
        built.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
      })
    },
    close(session) {
      retired.add(session)
      if (current?.session !== session) return queue.then(() => undefined)
      return closeCurrent()
    },
    release: closeCurrent,
  }
}

let tabSlot: ZsClientSlot | undefined

/** The tab's one slot: a second would build a second Client over the profile's journal. */
export function tabZsClientSlot(): ZsClientSlot {
  return (tabSlot ??= zsClientSlot())
}

let activeSession: ZsSession | null = null

/**
 * The session provider's, at unlock and lock. A new session starts its
 * Client, so its ticket sweep runs and its first turn needn't wait for the
 * escrow config; the one it replaces is closed.
 */
export function setActiveZsSession(
  session: ZsSession | null,
  slot: ZsClientSlot = tabZsClientSlot(),
): void {
  const prev = activeSession
  activeSession = session
  if (prev !== null && prev !== session) void slot.close(prev)
  if (session !== null) {
    slot.get(session).catch((err: unknown) => {
      // A turn's get builds it again.
      console.warn('[zs/client] build at unlock failed', err)
    })
  }
}

/** The unlocked session, which a turn takes when it starts; null when locked. */
export function getActiveZsSession(): ZsSession | null {
  return activeSession
}

/**
 * When an algod or staging setting changes: closes the Client, so it stops
 * reading and paying on the old settings, and starts the unlocked session's
 * next one.
 */
export function restartZsClient(slot: ZsClientSlot | undefined = tabSlot): void {
  if (slot === undefined) return
  void slot.release()
  if (activeSession !== null) {
    slot.get(activeSession).catch((err: unknown) => {
      // A switch to Solana lands before the session provider has the passkey's
      // Solana account; it hands over a session carrying one when it does.
      if (err instanceof ZsNoSolanaAccountError) return
      console.warn('[zs/client] rebuild after a settings change failed', err)
    })
  }
}

// The custom events cover this tab's writes; `storage` covers another tab's.
if (typeof window !== 'undefined') {
  const restart = () => restartZsClient()
  window.addEventListener(ALGOD_CONFIG_CHANGE_EVENT, restart)
  window.addEventListener(ALLOW_STAGING_CHANGE_EVENT, restart)
  window.addEventListener(RAIL_CHANGE_EVENT, restart)
  window.addEventListener('storage', (event) => {
    if (
      isAlgodOverrideStorageEvent(event) ||
      storageEventMatches(event, ALLOW_STAGING_STORAGE_KEY) ||
      isRailStorageEvent(event)
    ) {
      restart()
    }
  })
}
