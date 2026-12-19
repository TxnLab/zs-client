import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type Context,
  type ReactNode,
} from 'react'
import { useRouter } from '@tanstack/react-router'
import { SessionClient, type Logger, type TransportMode } from './session-client'
import { createActivityTracker, type ActivityTracker } from './activity'
import { register as webauthnRegister, authenticate } from './webauthn'
import { preloadSessionCrypto } from './crypto-preload'
import {
  armSessionWriters,
  deleteSession,
  disarmSessionWriters,
  getAllSessionRecords,
  getSession,
  isSessionLive,
  putSession,
  updateSelectedModel,
  type SessionRecord,
} from './idb'
import { addressFromPublicKey, ensureSessionFunded, type SessionFundingResult } from './sign-submit'
import { setActiveSessionTxContext } from './session-tx-context'
import { probeDeviceConversationActivity } from '../persistence/device-account-probe'
import { makeAccountTransactionSigner } from '../algorand/signer'
import { registerAlgodSigner } from '../algorand/algod'
import type { TransactionSigner } from 'algosdk'
import { routeGateMayRevalidate, setSessionRouteGate } from './route-gate'
import { setActiveCredentialId } from './active-credential'
import { getInactivityPosture } from './inactivity-posture'
import { reconcileAppHint, writeAppHint } from './app-hint'
import { readPubSideSelection } from './pub-side-persist'
import {
  DEFAULT_INACTIVITY_DURATION_MS,
  getInactivityDurationMs,
  subscribeToInactivityDurationChanges,
} from './inactivity-duration'
import { store } from '../state/store'
import { sessionCleared } from '../state/conversation/slice'
import { ensureRouterWarm, terminateRouterWorker } from '../router/lifecycle'
import { clearFavorites as clearModelPickerFavorites } from '../chat/model-picker-favorites'
import { setActiveZsSession } from '../stream/zs-client'
import { adoptRailInvite, getRail, paysOnAlgorand, useRail } from '../rail/rail'

// The default when no preference is set; the user's choice lives in
// ./inactivity-duration.
export const DEFAULT_INACTIVITY_THRESHOLD_MS = DEFAULT_INACTIVITY_DURATION_MS

// Re-registered against the payer address on session-lock. algokit-utils
// 9.2.0 has no signer-removal API, so the idiomatic "de-registration" is a
// throw-on-call replacement: a locked session must fail loudly at signing
// time rather than silently sign with a stale signer.
const lockedSigner: TransactionSigner = () => {
  throw new Error('session locked: no payer signer registered')
}

/**
 * Surface-level errors the vault exposes to consumers of <SessionProvider>.
 * Intentionally a small discriminated union — routes branch on `kind` to
 * render human-friendly copy. The worker's internal error kinds are a
 * separate, narrower set (see session-client.ts / worker-protocol.ts).
 */
export type VaultError =
  | { kind: 'init-failed'; cause: unknown }
  | { kind: 'decrypt-failed'; cause: unknown }
  | { kind: 'worker-unavailable'; cause: unknown }
  | { kind: 'idb-corrupted'; cause: unknown }
  | { kind: 'unknown'; cause: unknown }

export interface RegisterResult {
  credentialId: string
  prfEnabled: boolean
}

export interface ColdStartResult {
  address: string
  wrapKeyFingerprint: string
  /** Null when the passkey doesn't pay on Algorand, which then isn't provisioned. */
  funding: SessionFundingResult | null
}

export interface WarmStartResult {
  address: string
  wrapKeyFingerprint: string
  /** Null when the passkey doesn't pay on Algorand, which then isn't provisioned. */
  funding: SessionFundingResult | null
}

interface SessionContextValue {
  ready: boolean
  mode: TransportMode | null
  publicKey: Uint8Array | null
  address: string | null
  /**
   * The same passkey's Solana account (base58) while it pays on Solana; null
   * on Algorand and until the worker answers.
   */
  solanaAddress: string | null
  /**
   * True when at least one warm-session record exists on disk for any
   * credentialId (any registered profile). Drives the "Continue with
   * passkey" branch on /, and gates <SessionLockPanel> when the worker
   * lacks a rootKey but a record survives on disk. Per-profile keying
   * means the specific record only resolves after a successful unlock.
   */
  hasWarmRecord: boolean
  /**
   * True when any conversation DB holds history or `hasWarmRecord` is set, so
   * the sign-in card on `/` makes sign-in primary. Settled before `ready` so
   * the card never flashes. The history half survives an explicit logout,
   * which the warm record does not. A heuristic: a new browser, cleared cache
   * or incognito reads false, and false means create-primary.
   */
  hasDeviceAccount: boolean
  /**
   * The loaded profile's warm-session record: set by an unlock, or on reload
   * when the SharedWorker still holds the key. Null pre-unlock.
   */
  warmRecord: SessionRecord | null
  /** credentialId of the currently-loaded profile (hex). Null pre-unlock. */
  credentialId: string | null
  client: SessionClient | null
  vaultError: VaultError | null
  registerPasskey: () => Promise<RegisterResult>
  /**
   * Run the PRF cold-start ceremony. When `allowCredentialId` is passed
   * (hex, from a `registerPasskey()` result), the underlying WebAuthn
   * `authenticate()` is scoped to that exact credential — required when
   * cold-start follows registration in the same flow ("Create new
   * identity", recovery's new-passkey mint) so the browser's picker
   * can't resolve to a sibling credential and bind the new warm record
   * to the wrong PRF. Omitted on the sign-in flow.
   *
   * `signUp` marks the first unlock of a passkey "Create new account" just
   * made, the only unlock that takes an invite onto Solana.
   */
  coldStart: (opts?: { allowCredentialId?: string; signUp?: boolean }) => Promise<ColdStartResult>
  /**
   * Provisions the unlocked passkey's Algorand account, as an unlock does for
   * one that pays on Algorand. For a passkey that chooses Algorand after
   * unlocking; only that choice calls it.
   */
  provisionAlgorand: () => Promise<void>
  /**
   * Account move: load a SOURCE account into the worker's AUXILIARY slot by a
   * fresh PRF assertion against its own credential, which doubles as the
   * move's user-verification gate. `allowCredentialId` scopes the picker to
   * the source (Settings → "Move to a new account" stashes it before signing
   * out). The returned `credentialId` is authoritative downstream. Touches
   * ONLY the aux slot, so the destination's `register()` + `coldStart()` that
   * follow are unaffected (a primary load never clears the aux slot).
   */
  loadAuxiliaryFromCredential: (opts?: {
    allowCredentialId?: string
  }) => Promise<{ publicKey: Uint8Array; credentialId: string }>
  warmStart: () => Promise<WarmStartResult>
  clear: () => Promise<void>
  sign: (message: Uint8Array) => Promise<Uint8Array>
  /**
   * Persist the `(operatorId, modelId)` pair atomically to the warm record's
   * pub side and refresh `warmRecord`. Nulls clear it. No-op with no warm
   * record on disk.
   */
  setSelectedModel: (args: {
    operatorId: bigint | null
    modelId: string | null
    /** Omitted means false: picking a specific model leaves auto mode. The
     *  Auto row passes `true` and keeps the pair, so manual override is one
     *  click away. */
    autoMode?: boolean
    /** Pin THIS selection to nodes this browser has attested — what the
     *  picker's badged row commits. When omitted the stored value is
     *  preserved (the Auto row relies on that, so a round-trip through Auto
     *  doesn't silently un-pin); clearing the pair clears it regardless. */
    requireTee?: boolean
  }) => Promise<void>
}

function sameKey(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

// Each saved record carries its session public key, so the worker's key names
// the credential it belongs to.
function recordForKey(records: SessionRecord[], publicKey: Uint8Array): SessionRecord | undefined {
  return records.find((rec) => sameKey(rec.pkSession, publicKey))
}

// Pin the context on globalThis so Fast Refresh re-evaluating this module
// reuses the same context identity. Otherwise hot-swapping this file mints a
// fresh context while already-mounted consumers still read the old one, so
// useSession() transiently sees `null` and throws "must be used inside
// SessionProvider" (which then surfaces as the root route's "wasn't caught by
// any route" warning). Dev-only concern; in production the module evaluates
// exactly once so the singleton is just a no-op extra lookup.
const SESSION_CONTEXT_KEY = '__zsSessionContext'
const globalScope = globalThis as Record<string, unknown>
const SessionContext: Context<SessionContextValue | null> =
  (globalScope[SESSION_CONTEXT_KEY] as Context<SessionContextValue | null> | undefined) ??
  (globalScope[SESSION_CONTEXT_KEY] = createContext<SessionContextValue | null>(null))

export interface SessionProviderProps {
  children: ReactNode
  /** Overrides the user's stored idle timeout; tests pass it to bypass storage. */
  inactivityThresholdMs?: number
  /** For non-fatal warnings (SharedWorker probe, watchdog ticks). Defaults to a no-op. */
  logger?: Logger
}

export function SessionProvider({ children, inactivityThresholdMs, logger }: SessionProviderProps) {
  const clientRef = useRef<SessionClient | null>(null)
  const trackerRef = useRef<ActivityTracker | null>(null)
  const [ready, setReady] = useState(false)
  const [mode, setMode] = useState<TransportMode | null>(null)
  const [publicKey, setPublicKey] = useState<Uint8Array | null>(null)
  const [warmRecord, setWarmRecord] = useState<SessionRecord | null>(null)
  const [hasAnyWarmRecord, setHasAnyWarmRecord] = useState(false)
  const [hasConversationActivity, setHasConversationActivity] = useState(false)
  const [credentialId, setCredentialId] = useState<string | null>(null)
  const credentialIdRef = useRef<string | null>(null)
  // True from this tab's own worker load until it has adopted the credential.
  // The worker announces a load to every tab, this one included, and this
  // tab's own unlock belongs to coldStart/warmStart: they know the credential
  // from the assertion, they take the rail invite before it goes active, and
  // they set the key in the same commit as the credential.
  const loadingHereRef = useRef(false)
  const [vaultError, setVaultError] = useState<VaultError | null>(null)
  // `useRouter({ warn: false })` returns undefined when the provider is
  // mounted outside a <RouterProvider> (e.g. unit tests). The gate update
  // still runs in that case; only the invalidate call is skipped.
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | undefined

  // Any credential's record counts: pre-unlock we don't know whose they are.
  const refreshAnyWarm = useCallback(async () => {
    const all = await getAllSessionRecords()
    setHasAnyWarmRecord(all.length > 0)
    return all.length > 0
  }, [])

  const refreshWarmRecord = useCallback(async () => {
    const cid = credentialIdRef.current
    if (!cid) return
    const rec = await getSession(cid)
    // A logout during the read may have deleted this record since, and a
    // profile switch makes it another profile's. Writing it would flip
    // `hasWarmRecord` back true and flash the lock panel before the logout
    // navigation lands.
    if (!isSessionLive() || credentialIdRef.current !== cid) return
    setWarmRecord(rec)
  }, [])

  const adoptCredentialId = useCallback((cid: string | null) => {
    credentialIdRef.current = cid
    setCredentialId(cid)
    // Per-profile settings read the credential synchronously outside React,
    // and its change event makes the watchdog re-read its threshold.
    setActiveCredentialId(cid)
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    let cancelled = false

    // The key the worker last announced, null once it announces a clear. A
    // lookup started for one announcement must not act after the next.
    let announcedKey: Uint8Array | null = null

    // Another tab's unlock reaches this tab as a public key and nothing else.
    // Two things have to be known before this tab may show it:
    //
    //  - that this tab's own worker holds the key. Without a SharedWorker each
    //    tab has a worker of its own, and the announcement arrives with no key
    //    behind it;
    //  - which credential the key belongs to, read as a reload reads it, from
    //    the saved record that holds the key. A tab that started locked or
    //    signed out has none, and one that kept a credential through an
    //    inactivity lock may be holding another passkey's.
    //
    // The key and the credential then land in one commit. A key shown without
    // its credential never gets a content codec, and the HydrationGate
    // (../state/provider) renders nothing until a reload; a key shown under
    // another passkey's credential opens that passkey's database with this
    // one's codec.
    const showPeerUnlock = async (pk: Uint8Array) => {
      const current = () => !cancelled && announcedKey === pk && !loadingHereRef.current
      let match: SessionRecord | undefined
      try {
        const status = await client.status()
        if (!status.hasKey || !status.publicKey || !sameKey(status.publicKey, pk)) return
      } catch (err) {
        logger?.warn('could not ask the worker about a key another tab loaded', err)
        return
      }
      try {
        match = recordForKey(await getAllSessionRecords(), pk)
      } catch (err) {
        logger?.warn('could not read the saved sessions for a key another tab loaded', err)
      }
      if (!current()) return
      if (!match) {
        // The worker holds a key whose credential this tab cannot name. A tab
        // still showing another key would sign as the new account under the
        // old one's address, so it locks. One already showing this key stays.
        setPublicKey((shown) => (shown !== null && sameKey(shown, pk) ? shown : null))
        return
      }
      if (credentialIdRef.current !== match.key) {
        adoptCredentialId(match.key)
        // Not claimOwnership: only the owner's activity counts toward the
        // inactivity lock, and the user is in the tab that just unlocked.
        trackerRef.current?.watchCredential(match.key)
      }
      // A logout in this tab left its writers disarmed (./idb), and unlike
      // warmStart nothing else here would re-arm them for the new session.
      armSessionWriters()
      setWarmRecord(match)
      setPublicKey(pk)
    }

    const client = new SessionClient(
      {
        onTransport: (m) => {
          if (!cancelled) setMode(m)
        },
        onLoaded: (pk) => {
          if (cancelled) return
          announcedKey = pk
          // This tab's own load is not shown here: coldStart/warmStart set
          // the key with the credential, once the load has returned.
          if (!loadingHereRef.current) void showPeerUnlock(pk)
        },
        onCleared: () => {
          announcedKey = null
          if (!cancelled) setPublicKey(null)
        },
      },
      logger,
    )

    ;(async () => {
      try {
        await client.connect()
      } catch (err) {
        if (!cancelled) setVaultError({ kind: 'worker-unavailable', cause: err })
        return
      }
      if (cancelled) return
      clientRef.current = client

      const tracker = createActivityTracker(
        inactivityThresholdMs ?? getInactivityDurationMs(),
        {
          onRevoke: async () => {
            // The tracker is posture-agnostic; the posture decides here, read
            // at firing time so a settings change applies on the next tick.
            // 'lock' (default) keeps the warm record on disk, so the lock
            // panel offers a passkey unlock. 'logout' also deletes it, as
            // "Log out" does, for a smaller at-rest surface.
            const posture = getInactivityPosture()
            // For 'logout', before any await and in clear()'s order: disarm
            // the writers so none re-creates the record before deleteSession
            // lands (./idb.ts), and drop both warm flags so onCleared's
            // publicKey=null doesn't paint the lock panel.
            if (posture === 'logout') {
              disarmSessionWriters()
              setWarmRecord(null)
              setHasAnyWarmRecord(false)
              // A logout, so the marketing site must stop bouncing to /chat.
              // The 'lock' posture writes nothing: the session is still
              // resumable with one passkey tap, which is what `session` means.
              writeAppHint('signed-out')
            }
            await client.clear()
            if (posture === 'logout') {
              const cid = credentialIdRef.current
              if (cid) await deleteSession(cid)
              trackerRef.current?.releaseOwnership()
              adoptCredentialId(null)
            }
            store.dispatch(sessionCleared())
            // No secrets there, but ~25 MB of model state to free.
            terminateRouterWorker()
            clearModelPickerFavorites()
            if (!cancelled) {
              setPublicKey(null)
              await refreshAnyWarm()
            }
          },
        },
        logger,
      )
      trackerRef.current = tracker

      let anyWarm: boolean
      try {
        anyWarm = await refreshAnyWarm()
      } catch (err) {
        if (!cancelled) setVaultError({ kind: 'idb-corrupted', cause: err })
        return
      }

      let workerHoldsKey = false
      try {
        const status = await client.status()
        if (!cancelled && status.hasKey && status.publicKey) {
          // Reload with the SharedWorker still holding the key: recover the
          // credential from the record that holds that key, or the
          // per-credential writers would not know which record to touch.
          const match = recordForKey(await getAllSessionRecords(), status.publicKey)
          if (match) {
            adoptCredentialId(match.key)
            setWarmRecord(match)
          }
          setPublicKey(status.publicKey)
          if (match) tracker.claimOwnership(match.key)
          workerHoldsKey = true
          // A key in the worker is proof of a live session — the one boot-time
          // upgrade the hint allows (reconcileAppHint below never upgrades).
          // Re-checked because getAllSessionRecords() above awaited.
          if (!cancelled) writeAppHint('session')
        }
      } catch (err) {
        if (!cancelled) setVaultError({ kind: 'init-failed', cause: err })
        return
      }

      // Before `ready`, so the sign-in card paints its hierarchy once.
      let hasConversationHistory = false
      try {
        hasConversationHistory = await probeDeviceConversationActivity()
        if (!cancelled) setHasConversationActivity(hasConversationHistory)
      } catch {
        // The card falls back to hasWarmRecord.
      }

      if (cancelled) return
      // The same two inputs the exposed `hasWarmRecord` / `hasDeviceAccount`
      // are computed from, read from locals because the state set above has
      // not committed yet.
      reconcileAppHint({
        resumable: anyWarm || workerHoldsKey,
        hasDeviceAccount: hasConversationHistory || anyWarm || workerHoldsKey,
      })
      setReady(true)
    })()

    return () => {
      cancelled = true
      trackerRef.current?.stop()
      trackerRef.current = null
      clientRef.current = null
    }
  }, [refreshAnyWarm, adoptCredentialId, inactivityThresholdMs, logger])

  useEffect(() => {
    if (inactivityThresholdMs !== undefined) return
    return subscribeToInactivityDurationChanges((ms) => {
      trackerRef.current?.setThresholdMs(ms)
    })
  }, [inactivityThresholdMs])

  const registerPasskey = useCallback(async () => {
    // Never two profiles at once, or the writer latch (./idb.ts) is
    // ambiguous. The UI hides "Create new identity" mid-session; this closes
    // it for any other caller, recovery included.
    if (credentialIdRef.current !== null) {
      throw new Error('Log out before creating a new account')
    }
    // Fetch the ./crypto chunk concurrently with the create ceremony, so the
    // `await import('./crypto')` at the head of the coldStart() that every
    // caller fires immediately after this resolves from cache instead of
    // putting a network round trip between the two WebAuthn ceremonies. Must
    // stay fire-and-forget and BEFORE create(): awaiting here would drop the
    // click's user gesture.
    preloadSessionCrypto()
    return webauthnRegister()
  }, [])

  const coldStart = useCallback(
    async (opts?: { allowCredentialId?: string; signUp?: boolean }): Promise<ColdStartResult> => {
      const client = clientRef.current
      if (!client) throw new Error('session client not ready')

      const { deriveWrapKey, deriveSessionMaterial, encryptSecret, wrapKeyFingerprint } =
        await import('./crypto')

      const auth = await authenticate(opts?.allowCredentialId)
      const wrapKey = await deriveWrapKey(auth.prfOutput)
      const fp = await wrapKeyFingerprint(wrapKey)
      const { rootKey, publicKey: pk } = await deriveSessionMaterial(auth.prfOutput)

      // Only THIS credential's record. Delete-then-put even when cold-starting
      // the same credential again, so the latch goes disarm → arm.
      await deleteSession(auth.credentialId)
      const enc = await encryptSecret(wrapKey, rootKey, pk)
      const now = Date.now()
      armSessionWriters()
      // A logged-out credential's selection survives in localStorage.
      const persistedPubSide = readPubSideSelection(auth.credentialId)
      await putSession(auth.credentialId, {
        ciphertext: enc.ciphertext,
        nonce: enc.nonce,
        aad: enc.aad,
        pkSession: pk,
        createdAt: now,
        lastActivityAt: now,
        selectedOperatorId: persistedPubSide?.operatorId ?? null,
        selectedModelId: persistedPubSide?.modelId ?? null,
        // Auto by default, so a first prompt is routed by the classifier
        // rather than sent to whatever the cold-start auto-pick (chat-view)
        // landed on; that pick stays as the manual-override fallback.
        autoMode: persistedPubSide?.autoMode ?? true,
        // NOT defaulted on, unlike autoMode above: a routing constraint the
        // user never chose can only narrow their candidate set, and on a fleet
        // with nothing attested it narrows it to nothing.
        selectedRequireTee: persistedPubSide?.requireTee ?? false,
      })

      loadingHereRef.current = true
      try {
        await client.load(rootKey, pk, auth.prfOutput)
        rootKey.fill(0)
        // Before the credential goes active, so nothing reads its rail as
        // Algorand in between and builds an Algorand Client or auto-swap for it.
        adoptRailInvite(auth.credentialId, opts?.signUp === true)
        adoptCredentialId(auth.credentialId)
      } finally {
        loadingHereRef.current = false
      }
      trackerRef.current?.claimOwnership(auth.credentialId)
      setPublicKey(pk)
      setVaultError(null)
      // Written once the worker holds the key rather than after the funding
      // leg below: a funding failure leaves a perfectly resumable session.
      writeAppHint('session')
      await refreshWarmRecord()
      await refreshAnyWarm()

      const address = addressFromPublicKey(pk)
      // Non-fatal: a funding failure must not block the session. A passkey
      // on Solana is provisioned when it switches to Algorand
      // (provisionAlgorand); the invite was taken above, so an invited
      // sign-up never sets up an Algorand account.
      const funding = paysOnAlgorand(auth.credentialId)
        ? await ensureSessionFunded({ sign: (m) => client.sign(m) }, address)
        : null

      return { address, wrapKeyFingerprint: fp, funding }
    },
    [refreshWarmRecord, refreshAnyWarm, adoptCredentialId],
  )

  const loadAuxiliaryFromCredential = useCallback(
    async (opts?: {
      allowCredentialId?: string
    }): Promise<{ publicKey: Uint8Array; credentialId: string }> => {
      const client = clientRef.current
      if (!client) throw new Error('session client not ready')

      const { deriveSessionMaterial } = await import('./crypto')

      // The only way to reach a DIFFERENT credential's rootKey.
      const auth = await authenticate(opts?.allowCredentialId)
      let rootKey: Uint8Array | undefined
      let pk: Uint8Array
      try {
        ;({ rootKey, publicKey: pk } = await deriveSessionMaterial(auth.prfOutput))
        // The PRF bytes go too, so the worker can derive the source's Solana
        // key for the move; it keeps the key, not the bytes.
        await client.loadAuxiliary(rootKey, pk, auth.prfOutput)
      } finally {
        // The worker holds the only live aux keys now.
        rootKey?.fill(0)
        auth.prfOutput.fill(0)
      }
      return { publicKey: pk, credentialId: auth.credentialId }
    },
    [],
  )

  const warmStart = useCallback(async (): Promise<WarmStartResult> => {
    const client = clientRef.current
    if (!client) throw new Error('session client not ready')

    // Unscoped: the discoverable-credentials picker IS account selection.
    const {
      decryptSecret,
      deriveSessionMaterial,
      deriveWrapKey,
      encryptSecret,
      wrapKeyFingerprint,
    } = await import('./crypto')

    const auth = await authenticate()
    const wrapKey = await deriveWrapKey(auth.prfOutput)
    const fp = await wrapKeyFingerprint(wrapKey)

    const record = await getSession(auth.credentialId)

    let pk: Uint8Array
    let rootKey: Uint8Array
    let resolvedRecord: SessionRecord

    if (record) {
      pk = new Uint8Array(record.pkSession)
      try {
        rootKey = await decryptSecret(
          wrapKey,
          {
            ciphertext: new Uint8Array(record.ciphertext),
            nonce: new Uint8Array(record.nonce),
            aad: new Uint8Array(record.aad),
          },
          pk,
        )
      } catch (err) {
        setVaultError({ kind: 'decrypt-failed', cause: err })
        throw err
      }
      resolvedRecord = record
    } else {
      // No record for the picked credential: it logged out (deleting its
      // row) and is picked at the lock panel while another profile's record
      // sits on disk. PRF is deterministic per passkey, so rebuild the same
      // keys from this assertion, with no second ceremony.
      const derived = await deriveSessionMaterial(auth.prfOutput)
      rootKey = derived.rootKey
      pk = derived.publicKey
      const enc = await encryptSecret(wrapKey, rootKey, pk)
      const now = Date.now()
      armSessionWriters()
      const persistedPubSide = readPubSideSelection(auth.credentialId)
      const created: Omit<SessionRecord, 'key'> = {
        ciphertext: enc.ciphertext,
        nonce: enc.nonce,
        aad: enc.aad,
        pkSession: pk,
        createdAt: now,
        lastActivityAt: now,
        selectedOperatorId: persistedPubSide?.operatorId ?? null,
        selectedModelId: persistedPubSide?.modelId ?? null,
        // Defaults as in coldStart.
        autoMode: persistedPubSide?.autoMode ?? true,
        selectedRequireTee: persistedPubSide?.requireTee ?? false,
      }
      await putSession(auth.credentialId, created)
      resolvedRecord = { key: auth.credentialId, ...created }
    }

    loadingHereRef.current = true
    try {
      await client.load(rootKey, pk, auth.prfOutput)
      rootKey.fill(0)
      // Matters only once something in this tab disarmed the writers (a
      // clear(), a logout-posture revoke, or any deleteSession()).
      armSessionWriters()
      // A warm start is never a sign-up: it spends a waiting invite unadopted.
      adoptRailInvite(auth.credentialId, false)
      adoptCredentialId(auth.credentialId)
    } finally {
      loadingHereRef.current = false
    }
    setWarmRecord(resolvedRecord)
    trackerRef.current?.claimOwnership(auth.credentialId)
    setPublicKey(pk)
    setVaultError(null)
    // See coldStart for why this precedes the funding leg.
    writeAppHint('session')
    await refreshAnyWarm()

    const address = addressFromPublicKey(pk)
    const funding = paysOnAlgorand(auth.credentialId)
      ? await ensureSessionFunded({ sign: (m) => client.sign(m) }, address)
      : null

    return { address, wrapKeyFingerprint: fp, funding }
  }, [adoptCredentialId, refreshAnyWarm])

  const clear = useCallback(async () => {
    // Before any await: setWarmRecord(null) below re-renders, which can wake
    // a warm-session writer (the cold-start auto-pick among them) that would
    // race past deleteSession() and leave the account's encrypted key
    // material on disk indefinitely. Invariant in ./idb.ts.
    disarmSessionWriters()
    // Before any await, so it has landed by the time useLogout's
    // leaveForMarketing('/') runs — a `session` hint there would bounce the
    // user straight back into the app they just left. Also written if the
    // teardown below throws: a downgrade is the safe direction to be wrong in.
    writeAppHint('signed-out')
    // Drop the warm flags before client.clear(), whose onCleared sets
    // publicKey=null: a warm record still present at that paint makes the
    // chat layout flash <SessionLockPanel> mid-logout. BOTH flags, since the
    // exposed `hasWarmRecord` is `warmRecord !== null || hasAnyWarmRecord`;
    // clearing only one is how this flash came back once. refreshAnyWarm()
    // below restores the real value for other profiles still on disk.
    setWarmRecord(null)
    setHasAnyWarmRecord(false)
    const cidAtClear = credentialIdRef.current
    const client = clientRef.current
    if (client) await client.clear()
    if (cidAtClear) await deleteSession(cidAtClear)
    trackerRef.current?.releaseOwnership()
    adoptCredentialId(null)
    // Privacy invariant: in-memory cleartext goes with the key. The
    // cross-tab listener fans this out to other tabs.
    store.dispatch(sessionCleared())
    terminateRouterWorker()
    clearModelPickerFavorites()
    setPublicKey(null)
    setVaultError(null)
    await refreshAnyWarm()
  }, [refreshAnyWarm, adoptCredentialId])

  const sign = useCallback(async (message: Uint8Array) => {
    const client = clientRef.current
    if (!client) throw new Error('session client not ready')
    return client.sign(message)
  }, [])

  // The reserve-request payer signature (SPEC.md §3a): the node checks it
  // with a bare ed25519.Verify, so the digest is signed with no tag added.
  const signBytes = useCallback(async (digest: Uint8Array) => {
    const client = clientRef.current
    if (!client) throw new Error('session client not ready')
    return client.signBytes(digest)
  }, [])

  const setSelectedModel = useCallback(
    async (args: {
      operatorId: bigint | null
      modelId: string | null
      autoMode?: boolean
      requireTee?: boolean
    }) => {
      // Disarmed by a logout means no-op, and above all no
      // refreshWarmRecord(): its read can land before deleteSession() and
      // make `hasWarmRecord` send the login surface to a warmStart() that
      // then finds no record.
      if (!isSessionLive()) return
      const cid = credentialIdRef.current
      if (!cid) return
      await updateSelectedModel(cid, args)
      if (!isSessionLive()) return
      await refreshWarmRecord()
    },
    [refreshWarmRecord],
  )

  const solanaSign = useCallback(async (message: Uint8Array) => {
    const client = clientRef.current
    if (!client) throw new Error('session client not ready')
    return client.solanaSign(message)
  }, [])

  const address = publicKey ? addressFromPublicKey(publicKey) : null

  // The worker derives the Solana account from the unlocked passkey, only for
  // a passkey that pays on Solana: an Algorand one never has its Solana seed
  // derived. Asked again on each unlock and each switch to Solana, so a failed
  // derivation is retried by switching. The address is kept with the passkey
  // it came from, so a re-unlock never pairs a new session with the last one's.
  const rail = useRail()

  const [solanaAccount, setSolanaAccount] = useState<{
    publicKey: Uint8Array
    address: string
  } | null>(null)
  useEffect(() => {
    const client = clientRef.current
    if (publicKey === null || client === null || rail !== 'solana') return
    let live = true
    client.solanaKey().then(
      (k) => {
        if (live) setSolanaAccount({ publicKey, address: k.address })
      },
      (err: unknown) => console.warn('[session] Solana account unavailable', err),
    )
    return () => {
      live = false
    }
  }, [publicKey, rail])
  const solanaAddress =
    solanaAccount !== null && solanaAccount.publicKey === publicKey ? solanaAccount.address : null

  // For the ticket reconciler and connector budget, which live outside React.
  useEffect(() => {
    if (address) {
      setActiveSessionTxContext({ payerAddress: address, signer: { sign, signBytes } })
      // Register the payer signer once so escrow-side call sites resolve it
      // from the runtime mapping instead of rebuilding it per call. The
      // registry is module-level in algod.ts, not on the client instance, so a
      // user changing their algod endpoint (which rebuilds the client) carries
      // the signer over without this effect having to re-run.
      registerAlgodSigner(address, makeAccountTransactionSigner({ sign }, address))
    } else {
      setActiveSessionTxContext(null)
    }
    return () => {
      setActiveSessionTxContext(null)
      // De-register = swap in the throw-on-call stub for this address.
      if (address) registerAlgodSigner(address, lockedSigner)
    }
  }, [address, sign, signBytes])

  // The SDK session that text turns pay from: one per unlocked profile,
  // retired at lock or logout. A passkey on the Solana rail waits for its Solana account, so its Client
  // is never built without its signer. One on Algorand doesn't: a failed
  // Solana derivation must not keep it from paying.
  useEffect(() => {
    if (!address || !credentialId) return
    const onSolana = getRail(credentialId) === 'solana'
    if (onSolana && solanaAddress === null) return
    setActiveZsSession({
      address,
      credentialId,
      signer: { sign, signBytes },
      ...(onSolana &&
        solanaAddress !== null && { solana: { address: solanaAddress, sign: solanaSign } }),
    })
    return () => setActiveZsSession(null)
  }, [address, credentialId, rail, sign, signBytes, solanaAddress, solanaSign])

  // An unlock provisions the Algorand account only for a passkey that pays
  // there (coldStart, warmStart). One that moves from Solana to Algorand is
  // provisioned by the switch itself, in the tab that made it: a reload or
  // another tab's unlock is no switch, and must not provision.
  const provisionAlgorand = useCallback(async (): Promise<void> => {
    const client = clientRef.current
    if (client === null || publicKey === null) return
    await ensureSessionFunded({ sign: (m) => client.sign(m) }, addressFromPublicKey(publicKey))
  }, [publicKey])

  // Pre-warm the auto-mode router after unlock. Safe only because the ~25 MB
  // model load runs in a worker: a main-thread preload here was reverted
  // because it saturated the unlock window.
  useEffect(() => {
    if (publicKey === null) return
    if (warmRecord?.autoMode !== true) return
    ensureRouterWarm()
  }, [publicKey, warmRecord])

  // For /chat's beforeLoad. A surviving warm record without a key must still
  // render <ChatView>, so <SessionLockPanel> can offer the unlock; only no
  // session at all goes to /login.
  const hasWarmRecordCombined = warmRecord !== null || hasAnyWarmRecord
  useEffect(() => {
    setSessionRouteGate({
      ready,
      hasPublicKey: publicKey !== null,
      hasWarmRecord: hasWarmRecordCombined,
    })
    // Suppress the invalidate during three session operations that flip
    // `publicKey` but must NOT remount the route mid-flight:
    //
    //  - account recovery on /recover: coldStart authenticates the user
    //    mid-sweep; re-running the router remounts the route and orphans the
    //    in-progress flow (and an invalidate-driven unmount would wipe the
    //    aux key). The flow stays on /recover and navigates explicitly when
    //    done. See route-gate.ts / recover.tsx.
    //
    //  - the lock-panel unlock reveal: re-running the gate remounts
    //    <ChatViewLayout> as the blur-dissolve begins (the unlock flicker).
    //    Keyed on the reveal LATCH, not the publicKey edge, because warmStart
    //    fires this effect more than once across the reveal and the latch
    //    spans them all.
    //
    //  - explicit logout: clear() nulls `publicKey` before it finishes, and
    //    re-running /chat's guard then would redirect to /login and paint the
    //    sign-in card, which stays on screen until useLogout's full-page load
    //    of '/' replaces the document. The logout latch spans clear() and is
    //    never disarmed on success, so the gate simply isn't re-run before the
    //    unload; on failure the latch drops and the next transition re-runs it.
    //
    // None of these needs the gate re-evaluated: the user is already on their
    // route, or about to leave the document. Every other transition — login
    // (login.tsx navigates explicitly), lock — still invalidates so its
    // redirect doesn't lag a navigation behind.
    if (router && routeGateMayRevalidate()) void router.invalidate()
  }, [ready, publicKey, hasWarmRecordCombined, router])

  const value: SessionContextValue = {
    ready,
    mode,
    publicKey,
    address,
    solanaAddress,
    hasWarmRecord: hasWarmRecordCombined,
    hasDeviceAccount: hasConversationActivity || hasWarmRecordCombined,
    warmRecord,
    credentialId,
    client: clientRef.current,
    vaultError,
    registerPasskey,
    coldStart,
    loadAuxiliaryFromCredential,
    warmStart,
    provisionAlgorand,
    clear,
    sign,
    setSelectedModel,
  }

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}

export function useSession(): SessionContextValue {
  const v = useContext(SessionContext)
  if (!v) throw new Error('useSession must be used inside SessionProvider')
  return v
}
