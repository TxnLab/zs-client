/**
 * Shared engine for the account-move journey, mounted by BOTH `/recover`
 * (passkey-loss; source key from the 24-word phrase) and `/migrate`
 * (deliberate account move; source key from a fresh assertion against the
 * source credential). The two routes are thin wrappers that render their own
 * source-entry screen and pass `sourceKeyMode`; everything downstream — the
 * phase machine, the mint of the destination passkey, the atomic sweep, the
 * keyed history carry, the settings re-key, and discarding A — lives here, so
 * the load-bearing core is never forked.
 *
 * Structurally both modes are: load A into the worker's AUXILIARY slot →
 * mint B as PRIMARY → sweep A→B (close A) → carry A's history+settings onto B
 * → discard A. The history source (A's on-device IDB or an uploaded Path 1
 * backup file) is selectable on the preview step and feeds the same carry.
 *
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from '@tanstack/react-router'
import { useDispatch } from 'react-redux'

import { useSession } from '../auth/session-provider'
import {
  PasskeyCeremonyError,
  PrfUnsupportedError,
  passkeyFailureSteer,
  type PasskeyFailureSteer,
} from '../auth/webauthn'
import { CodecContext } from '../state/provider'
import { runHydration } from '../state/conversation/hydration'
import type { AppDispatch } from '../state/store'
import { isRecoveryInFlight, setRecoveryInFlight } from '../auth/route-gate'

import { addressFromPublicKey } from '../auth/sign-submit'
import { sweepAccount, type SweepResult } from '../auth/account-sweep'
import { type SessionClient, VaultRequestError } from '../auth/session-client'
import {
  type SolanaAccountState,
  type SolanaSweepBlocker,
  type SolanaSweepResult,
  SolanaSweepBlockedError,
  SolanaSweepIncompleteError,
  readSolanaAccount,
  solanaAccountEmpty,
  solanaSweepBlocker,
  sweepSolanaAccount,
} from '../auth/solana-account-sweep'
import { zsSolanaSigner } from '../auth/zs-solana-signer'
import { setRail, solanaRailAvailable } from '../rail/rail'
import { rekeyProfileSettings } from '../auth/settings-rekey'
import {
  carryHistory,
  createAgeCodec,
  locateProfileByCodec,
  readProfileHistoryRecords,
  type HistoryCarryCounts,
  type HistoryCarrySource,
} from '../persistence/index'
import { HistoryBackupError, parseHistoryBackup } from '../persistence/history-backup'
import { readAccount, type OnChainState } from './onchain'
import { discardSourceLocalData } from './discard-source'
import { takeMigrationSourceCredentialId } from './migration-source'

/**
 * Whether a failure while minting the destination passkey should carry a steer.
 *
 * The scoped assert that follows a successful create() is a different failure
 * from create() itself: there the error screen's default sub — "the new passkey
 * exists and you're signed in, so you can try the move again" — is true, and a
 * steer that reframes the whole move would talk over it.
 *
 * PrfUnsupportedError is the exception, and it is not a PasskeyCeremonyError so
 * the ceremony test alone silently drops it. It can only come from that scoped
 * assert, its own message is a machine detail rather than prose, and the same
 * manager will fail identically next time — so without the steer the user gets
 * a retry invitation that cannot work and no idea why. With it they get the
 * verdict, the managers that do work, and "Start over" on the button.
 */
export function mintFailureSteer(err: unknown): PasskeyFailureSteer | null {
  if (err instanceof PrfUnsupportedError) return passkeyFailureSteer(err)
  if (err instanceof PasskeyCeremonyError && err.ceremony === 'create') {
    return passkeyFailureSteer(err)
  }
  return null
}

function algorandEmpty(s: OnChainState): boolean {
  return s.algoMicroalgos === 0n && s.holdings.length === 0
}

// Whether the worker's primary slot still holds address's key.
async function primaryIs(client: SessionClient, address: string): Promise<boolean> {
  try {
    const { publicKey } = await client.status()
    return publicKey !== null && addressFromPublicKey(publicKey) === address
  } catch {
    return false
  }
}

/**
 * A's Solana account, read through the aux slot's Solana key, or null in a
 * build without the Solana rail. Both loaders this move uses give the slot a
 * Solana key, so a missing one means the slot was cleared under us; that, or
 * a failed read, throws, so the move stops at the preview rather than going
 * ahead blind to what A holds there.
 */
async function readSourceSolana(client: SessionClient | null): Promise<SolanaAccountState | null> {
  if (!solanaRailAvailable() || !client) return null
  return readSolanaAccount((await client.solanaKey('auxiliary')).address)
}

const SOLANA_BLOCKER_COPY: Record<SolanaSweepBlocker, string> = {
  'tickets-running':
    'A payment on Solana is still open. The Solana account can move once it closes, which can take up to a day.',
  'tickets-frozen':
    'A payment on Solana is held for review, so the Solana account can’t move until it is resolved.',
  frozen: 'This account’s Solana USDC is frozen, so it can’t be moved.',
  'no-sol':
    'The Solana account needs a little SOL to pay for the move. Send it about 0.003 SOL and try again.',
}

export function solanaBlockerMessage(b: SolanaSweepBlocker): string {
  return SOLANA_BLOCKER_COPY[b]
}

// Said once any part of the move went through: what is where, and that a
// retry finishes into the same new account.
const RETRY_FINISHES = 'Trying again finishes the move into the same new account.'

function solanaSweepFailure(err: unknown): { message: string; partial?: string } {
  if (err instanceof SolanaSweepBlockedError) return { message: solanaBlockerMessage(err.blocker) }
  const detail = err instanceof Error ? err.message : String(err)
  if (err instanceof SolanaSweepIncompleteError) {
    return {
      message: detail,
      partial: err.final
        ? `The last Solana step was sent and may have landed, so your Solana funds may already be in the new account. Nothing on Algorand moved. ${RETRY_FINISHES}`
        : `Some Solana steps went through, but your Solana funds are still in the old account, and nothing on Algorand moved. ${RETRY_FINISHES}`,
    }
  }
  return { message: `Moving the Solana account failed, and nothing moved: ${detail}` }
}

export type SourceKeyMode = 'phrase' | 'assertion'

/** `retryable`: the check could not read the chain, and may next time. */
export interface ConnectBlocker {
  message: string
  retryable: boolean
}

/**
 * The Connect check of the account in the worker's auxiliary slot. Behind the
 * literal flag and a dynamic import, so a build without Connect carries none
 * of it, nor any of its words.
 */
async function connectBlockerFor(
  client: SessionClient | null,
  sourceAddress: string,
  sourceCredentialId: string,
): Promise<ConnectBlocker | null> {
  if (import.meta.env.VITE_ZS_CONNECT !== '1') return null
  try {
    const { checkConnectMoveGate } = await import('../connect/move-gate')
    const result = await checkConnectMoveGate({
      client,
      mainAddress: sourceAddress,
      credentialId: sourceCredentialId,
      slot: 'auxiliary',
    })
    if (result.kind === 'clear') return null
    return {
      message: result.message,
      retryable: result.kind === 'unreadable' && result.retryable,
    }
  } catch {
    // The check's chunk did not load. Held, never waved through.
    return { message: 'Something went wrong. Try again.', retryable: true }
  }
}
export type HistorySourceChoice = 'on-device' | 'file'

export type MovePhase =
  | { kind: 'enter-source' }
  | { kind: 'loading-source' }
  | {
      kind: 'preview'
      sourceAddress: string
      sourceState: OnChainState
      // A's Solana account, in a build with the Solana rail; null otherwise,
      // or for a legacy source, which has none.
      solana: SolanaAccountState | null
      // A's credentialId when already known (assertion mode, or located on
      // device in phrase mode). null → only a backup file can carry history,
      // and A's local data / settings can't be touched.
      sourceCredentialId: string | null
      // Apps A connected (ZeroSignal Connect) that still hold money or a
      // working key: the move would leave them where only A could switch
      // them off. Holds the confirm as the Solana blocker does. Always null
      // in a build without Connect, and on /recover.
      connectBlocker: ConnectBlocker | null
    }
  | { kind: 'empty'; sourceAddress: string }
  | { kind: 'minting'; sourceAddress: string; sourceState: OnChainState }
  | { kind: 'sweeping'; sourceAddress: string; destinationAddress: string }
  | { kind: 'carrying'; sourceAddress: string; destinationAddress: string }
  | {
      kind: 'done'
      // null when A held nothing on Algorand, so there was no group to send.
      result: SweepResult | null
      solana: SolanaSweepResult | null
      destinationAddress: string
      sourceState: OnChainState
      carry: HistoryCarryCounts | null
    }
  // `steer` carries what the error screen adds or changes for a ceremony
  // rejection. See mintFailureSteer for which failures earn one — note a
  // PRF-incapable manager does, and it fails the scoped assert AFTER a
  // successful create, so a steer here does not mean nothing was minted.
  // `partial`, when set, says what already moved: the error screen can't then
  // say nothing did.
  | {
      kind: 'error'
      message: string
      steer?: PasskeyFailureSteer
      partial?: string
      canRetry: boolean
    }

const EMPTY_WORDS: readonly string[] = Array(24).fill('')

// NFKC folds a phrase typed in an IME's full-width mode back to the ASCII
// words. The SDK, like Go's keystore, takes each word exactly as written, so
// the folding a recovery screen owes its user happens here, beside the case
// folding.
export function normalizePhrase(raw: string): string {
  return raw.normalize('NFKC').trim().toLowerCase().split(/\s+/).join(' ')
}

export interface AccountMove {
  phase: MovePhase
  // Phrase entry (phrase mode).
  words: string[]
  badIndex: number
  wordCount: number
  phraseError: string | null
  onWordsChange: (next: string[]) => void
  onClearWords: () => void
  submitPhrase: () => void
  // Assertion entry (assertion mode).
  loadFromCredential: () => void
  assertionError: { message: string; steer: PasskeyFailureSteer | null } | null
  // Shared.
  goToEnterSource: () => void
  // Runs the preview's app check again, after one that could not read.
  retryConnectCheck: () => void
  // That retry is under way.
  connectChecking: boolean
  // History-source choice (preview step).
  historyChoice: HistorySourceChoice
  setHistoryChoice: (choice: HistorySourceChoice) => void
  backupFileName: string | null
  backupError: string | null
  setBackupFile: (file: File | null) => void
  // Commit + finish.
  confirm: () => void
  finish: () => void
}

export function useAccountMove(sourceKeyMode: SourceKeyMode): AccountMove {
  const session = useSession()
  const router = useRouter()
  const dispatch = useDispatch<AppDispatch>()
  // The live AppStoreProvider codec for the ACTIVE profile — null until the
  // destination's dek.content codec is built after coldStart flips the active
  // credential to B. Used to rehydrate the slice after the carry (below).
  const codec = useContext(CodecContext)

  const [phase, setPhase] = useState<MovePhase>({ kind: 'enter-source' })
  const [words, setWords] = useState<string[]>(() => EMPTY_WORDS.slice())
  const [phraseError, setPhraseError] = useState<string | null>(null)
  const [badIndex, setBadIndex] = useState(-1)
  const [assertionError, setAssertionError] = useState<{
    message: string
    steer: PasskeyFailureSteer | null
  } | null>(null)
  const [historyChoice, setHistoryChoice] = useState<HistorySourceChoice>('on-device')
  const [backupText, setBackupText] = useState<string | null>(null)
  const [backupFileName, setBackupFileName] = useState<string | null>(null)
  const [backupError, setBackupError] = useState<string | null>(null)

  // The new account this move minted, once it has. A retry moves into it
  // rather than minting another: part of the move may already have landed
  // there, and a second passkey would leave that behind.
  const minted = useRef<{ credentialId: string; address: string } | null>(null)

  // The deliberate /migrate entry stashes A's credentialId before signing out;
  // capture it once so the scoped assertion (and retries) can reuse it.
  const stashedSourceCredId = useRef<string | null>(null)
  useEffect(() => {
    if (sourceKeyMode === 'assertion') {
      stashedSourceCredId.current = takeMigrationSourceCredentialId()
    }
  }, [sourceKeyMode])

  const wordCount = useMemo(() => words.filter((w) => w.trim().length > 0).length, [words])

  // Best-effort: leaving WITHOUT an in-flight sweep zeroes the aux slot. Guarded
  // by the in-flight marker because coldStart's state flip can trigger a
  // transient remount mid-flow; clearing then would wipe the aux key out from
  // under the atomic group. A committed flow clears aux itself at the end.
  useEffect(() => {
    return () => {
      if (!isRecoveryInFlight()) {
        session.client?.clearAuxiliary().catch(() => {})
      }
    }
  }, [session.client])

  // Rehydrate the Redux slice after a completed move. The carry wrote B's
  // per-profile IDB directly, bypassing the slice; AppStoreProvider already
  // hydrated B (empty) at coldStart and does NOT re-fire on navigation, so the
  // sidebar would render its pre-carry empty snapshot until a hard reload.
  // Keyed on the done phase AND the codec so it fires as soon as B's
  // dek.content codec lands (which `runHydration` then reads B's DB through),
  // while the user is still on the success screen — the chats are present by
  // the time they continue to chat.
  useEffect(() => {
    if (phase.kind !== 'done') return
    if (!codec) return
    void runHydration(dispatch, codec)
  }, [phase, codec, dispatch])

  const onWordsChange = useCallback((next: string[]) => {
    setWords(next)
    setPhraseError(null)
    setBadIndex(-1)
  }, [])

  const onClearWords = useCallback(() => {
    setWords(EMPTY_WORDS.slice())
    setPhraseError(null)
    setBadIndex(-1)
  }, [])

  const goToEnterSource = useCallback(() => {
    setPhase({ kind: 'enter-source' })
    setPhraseError(null)
    setAssertionError(null)
    setBadIndex(-1)
    setWords(EMPTY_WORDS.slice())
  }, [])

  const setBackupFile = useCallback((file: File | null) => {
    setBackupError(null)
    if (!file) {
      setBackupText(null)
      setBackupFileName(null)
      return
    }
    setBackupFileName(file.name)
    file
      .text()
      .then((text) => {
        // Validate eagerly so a bad file is caught BEFORE any on-chain action.
        try {
          parseHistoryBackup(text)
          setBackupText(text)
        } catch (err) {
          setBackupText(null)
          setBackupError(
            err instanceof HistoryBackupError ? err.message : 'That file could not be read.',
          )
        }
      })
      .catch(() => {
        setBackupText(null)
        setBackupError('That file could not be read.')
      })
  }, [])

  // After A's rootKey is in the aux slot: read its on-chain state and, in phrase
  // mode, try to locate its on-device profile so settings/discard have A's
  // credentialId. Resolves into the preview (or empty) phase.
  const enterPreview = useCallback(
    async (sourceAddress: string, knownSourceCredId: string | null) => {
      const [sourceState, solana] = await Promise.all([
        readAccount(sourceAddress),
        readSourceSolana(session.client),
      ])
      if (algorandEmpty(sourceState) && (solana === null || solanaAccountEmpty(solana))) {
        setPhase({ kind: 'empty', sourceAddress })
        return
      }
      let sourceCredentialId = knownSourceCredId
      if (sourceCredentialId === null && session.client) {
        // Phrase mode: probe the enumerable per-profile DBs for the one that
        // decrypts under A's dek.content. Best-effort — a miss (or Firefox,
        // which lacks indexedDB.databases()) simply means on-device history /
        // settings / discard are unavailable; the file source still works.
        try {
          const srcIdentity = await session.client.derive('dek.content', 'auxiliary')
          const srcCodec = await createAgeCodec(srcIdentity)
          const located = await locateProfileByCodec(srcCodec)
          sourceCredentialId = located.credentialId
        } catch {
          sourceCredentialId = null
        }
      }
      // Only on /migrate, where the source's own passkey just verified and the
      // credential its device list is kept under is known. /recover is left
      // as it is, a known limit.
      const connectBlocker =
        sourceKeyMode === 'assertion' && knownSourceCredId !== null
          ? await connectBlockerFor(session.client, sourceAddress, knownSourceCredId)
          : null
      setHistoryChoice(sourceCredentialId !== null ? 'on-device' : 'file')
      setPhase({
        kind: 'preview',
        sourceAddress,
        sourceState,
        solana,
        sourceCredentialId,
        connectBlocker,
      })
    },
    [session.client, sourceKeyMode],
  )

  const connectRetrying = useRef(false)
  const [connectChecking, setConnectChecking] = useState(false)
  const retryConnectCheck = useCallback(() => {
    void (async () => {
      if (phase.kind !== 'preview' || phase.sourceCredentialId === null) return
      if (connectRetrying.current) return
      connectRetrying.current = true
      setConnectChecking(true)
      try {
        const { sourceAddress, sourceCredentialId } = phase
        const connectBlocker = await connectBlockerFor(
          session.client,
          sourceAddress,
          sourceCredentialId,
        )
        // Only onto the preview it was asked from: the user may have gone back.
        setPhase((current) =>
          current.kind === 'preview' && current.sourceAddress === sourceAddress
            ? { ...current, connectBlocker }
            : current,
        )
      } finally {
        connectRetrying.current = false
        setConnectChecking(false)
      }
    })()
  }, [phase, session.client])

  const submitPhrase = useCallback(() => {
    void (async () => {
      if (!session.client) {
        setPhraseError('Recovery worker is still starting. Try again in a moment.')
        return
      }
      const phrase = normalizePhrase(words.join(' '))
      if (phrase.split(' ').length !== 24) {
        setPhraseError('A recovery phrase is 24 words.')
        return
      }
      setPhraseError(null)
      setBadIndex(-1)
      setPhase({ kind: 'loading-source' })
      try {
        const { publicKey } = await session.client.loadAuxiliaryFromPhrase(phrase)
        await enterPreview(addressFromPublicKey(publicKey), null)
      } catch (err) {
        if (err instanceof VaultRequestError && err.kind === 'invalid-phrase') {
          setPhase({ kind: 'enter-source' })
          setPhraseError('That phrase is not a valid 24-word recovery phrase.')
          return
        }
        setPhase({
          kind: 'error',
          message: err instanceof Error ? err.message : String(err),
          canRetry: true,
        })
      }
    })()
  }, [session.client, words, enterPreview])

  const loadFromCredential = useCallback(() => {
    void (async () => {
      setAssertionError(null)
      setPhase({ kind: 'loading-source' })
      try {
        const { publicKey, credentialId } = await session.loadAuxiliaryFromCredential(
          stashedSourceCredId.current ? { allowCredentialId: stashedSourceCredId.current } : {},
        )
        await enterPreview(addressFromPublicKey(publicKey), credentialId)
      } catch (err) {
        // A cancelled / failed assertion returns the user to the entry screen
        // with an inline message so they can retry.
        setPhase({ kind: 'enter-source' })
        // String(err), not err.message: PasskeyCeremonyError keeps the
        // platform's error name, the most useful field in a screenshot, and
        // every other surface renders it.
        setAssertionError({ message: String(err), steer: passkeyFailureSteer(err) })
      }
    })()
  }, [session, enterPreview])

  const confirm = useCallback(() => {
    void (async () => {
      if (phase.kind !== 'preview') return
      const client = session.client
      if (!client) {
        setPhase({ kind: 'error', message: 'Session worker is not ready.', canRetry: true })
        return
      }
      const { sourceAddress, sourceState, solana, sourceCredentialId, connectBlocker } = phase
      // The preview offers no confirm then; this holds the line if it ever does.
      if (solana && solanaSweepBlocker(solana)) return
      if (connectBlocker) return

      // Validate the backup file up front (if chosen) so a bad file aborts
      // before anything is minted or swept — funds stay put.
      let fileSource: HistoryCarrySource | null = null
      if (historyChoice === 'file') {
        if (!backupText) {
          setBackupError('Choose a backup file to import, or switch to this device.')
          return
        }
        try {
          const envelope = parseHistoryBackup(backupText)
          fileSource = { conversations: envelope.conversations, messages: envelope.messages }
        } catch (err) {
          setBackupError(
            err instanceof HistoryBackupError ? err.message : 'That file could not be read.',
          )
          return
        }
      }

      // From here coldStart will make us authenticated; exempt the route from
      // the beforeLoad gate so the provider's invalidate() can't redirect us
      // mid-flow. Cleared in finish() / on unmount of a non-in-flight leave.
      setRecoveryInFlight(true)
      setPhase({ kind: 'minting', sourceAddress, sourceState })

      let destinationAddress: string
      let destCredentialId: string
      try {
        const earlier = minted.current
        if (earlier && (await primaryIs(client, earlier.address))) {
          destinationAddress = earlier.address
          destCredentialId = earlier.credentialId
        } else {
          const reg = await session.registerPasskey()
          const cold = await session.coldStart({ allowCredentialId: reg.credentialId })
          destinationAddress = cold.address
          destCredentialId = reg.credentialId
          minted.current = { credentialId: destCredentialId, address: destinationAddress }
        }
      } catch (err) {
        // The sweep never runs, so its aux-clearing tail won't fire; clear the
        // aux rootKey here to hold the privacy invariant.
        void client.clearAuxiliary().catch(() => {})
        const steer = mintFailureSteer(err)
        setPhase({
          kind: 'error',
          message: String(err),
          ...(steer ? { steer } : {}),
          canRetry: true,
        })
        return
      }

      if (destinationAddress === sourceAddress) {
        void client.clearAuxiliary().catch(() => {})
        setPhase({
          kind: 'error',
          message: 'The new passkey produced the same address as the source account.',
          canRetry: false,
        })
        return
      }

      setPhase({ kind: 'sweeping', sourceAddress, destinationAddress })

      // --- Sweep A's Solana account to B's, before Algorand's. ---
      // It takes more than one transaction, so it goes first: a failure here
      // leaves A's Algorand account untouched and the move can be retried,
      // where after Algorand's group A would already be closed.
      let solanaResult: SolanaSweepResult | null = null
      if (solana && !solanaAccountEmpty(solana)) {
        try {
          const [src, dest] = await Promise.all([
            client.solanaKey('auxiliary'),
            client.solanaKey('primary'),
          ])
          // The worker's slots are shared with other tabs: sign only as the
          // account the preview showed, into the account just minted.
          if (src.address !== solana.address) {
            throw new Error('the old account’s Solana key changed since the preview')
          }
          if (!(await primaryIs(client, destinationAddress))) {
            throw new Error('the new account is no longer the one signed in')
          }
          solanaResult = await sweepSolanaAccount({
            source: src.address,
            sourceSigner: zsSolanaSigner(src.address, (m) => client.solanaSign(m, 'auxiliary')),
            destination: dest.address,
          })
          // The new passkey opens on the rail its funds are on.
          setRail('solana', destCredentialId)
        } catch (err) {
          void client.clearAuxiliary().catch(() => {})
          setPhase({ kind: 'error', ...solanaSweepFailure(err), canRetry: true })
          return
        }
      }

      // --- Sweep funds A→B (atomic; closeRemainderTo B). ---
      // An Algorand account holding nothing doesn't exist on chain, so there
      // is no group to send.
      let result: SweepResult | null = null
      try {
        if (!algorandEmpty(sourceState)) {
          const destState = await readAccount(destinationAddress)
          result = await sweepAccount({
            sourceAddress,
            sourceSigner: { sign: (m) => client.sign(m, 'auxiliary') },
            destinationAddress,
            destinationSigner: { sign: (m) => client.sign(m, 'primary') },
            destinationState: {
              algoMicroalgos: destState.algoMicroalgos,
              optedInAssetIds: destState.holdings.map((h) => h.assetId),
            },
          })
        }
      } catch (err) {
        // The group is atomic, so nothing on Algorand moved. Clear aux; the
        // user can retry. The Solana account may have moved before it.
        void client.clearAuxiliary().catch(() => {})
        setPhase({
          kind: 'error',
          message: `Sweep failed: ${err instanceof Error ? err.message : String(err)}`,
          ...(solanaResult
            ? {
                partial: `Your Solana funds moved to the new account, but the Algorand account didn’t move. ${RETRY_FINISHES}`,
              }
            : {}),
          canRetry: true,
        })
        return
      }

      // --- Carry history + settings A→B, then discard A. ---
      // The aux slot still holds A here (a primary load never clears it), so we
      // can derive A's dek.content for the decrypt half of the carry.
      setPhase({ kind: 'carrying', sourceAddress, destinationAddress })
      let carry: HistoryCarryCounts | null = null
      try {
        const srcCodec = await createAgeCodec(await client.derive('dek.content', 'auxiliary'))
        const dstCodec = await createAgeCodec(await client.derive('dek.content', 'primary'))

        let source: HistoryCarrySource | null = fileSource
        let effectiveSourceCredId = sourceCredentialId
        if (source === null) {
          // On-device source: ensure we have A's credentialId (probe again if
          // the preview-time probe came up empty, excluding the just-minted B).
          if (effectiveSourceCredId === null) {
            const located = await locateProfileByCodec(srcCodec, [destCredentialId])
            effectiveSourceCredId = located.credentialId
          }
          source = effectiveSourceCredId
            ? await readProfileHistoryRecords(effectiveSourceCredId)
            : { conversations: [], messages: [] }
        }

        carry = await carryHistory({
          source,
          srcCodec,
          dstCodec,
          destCredentialId,
        })

        // Settings re-key + discard A's local data only when A's credentialId
        // is known (always /migrate; /recover on-device-located). A pure
        // file-source /recover on a fresh device has no A credentialId and no
        // A-local data to touch — history still carried above.
        if (effectiveSourceCredId && effectiveSourceCredId !== destCredentialId) {
          rekeyProfileSettings(effectiveSourceCredId, destCredentialId)
          await discardSourceLocalData(effectiveSourceCredId)
        }
      } catch (err) {
        // Funds already moved + A is closed on-chain — the move itself
        // succeeded, so we do NOT bounce to the error screen. Surface the
        // history shortfall on the success screen (carry stays null) and log.
        console.error('[zs/migration] history carry failed', err)
      } finally {
        void client.clearAuxiliary().catch(() => {})
      }

      setPhase({
        kind: 'done',
        result,
        solana: solanaResult,
        destinationAddress,
        sourceState,
        carry,
      })
    })()
  }, [phase, session, historyChoice, backupText])

  const finish = useCallback(() => {
    setRecoveryInFlight(false)
    void router.navigate({ to: '/chat/new', replace: true })
  }, [router])

  return {
    phase,
    words,
    badIndex,
    wordCount,
    phraseError,
    onWordsChange,
    onClearWords,
    submitPhrase,
    loadFromCredential,
    assertionError,
    goToEnterSource,
    retryConnectCheck,
    connectChecking,
    historyChoice,
    setHistoryChoice,
    backupFileName,
    backupError,
    setBackupFile,
    confirm,
    finish,
  }
}
