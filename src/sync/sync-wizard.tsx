import { Link, useNavigate } from '@tanstack/react-router'
import { useCallback, useState, useSyncExternalStore } from 'react'
import { Lock } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { useSession } from '../auth/session-provider'
import { passkeyFailureSteer, type PasskeyFailureSteer } from '../auth/webauthn'
import { PasskeyTile } from '../auth/passkey-tile'
import { mirrorIsConnected } from '../persistence/mirror/engine'
import { getMirrorStatus, subscribeMirrorStatus } from '../persistence/mirror/status'
import type { ConnectionStringResult } from '../persistence/mirror/backends/s3/connection-string'

import { SyncShell, type SyncContainer } from './sync-shell'
import { LaneChoiceScreen } from './lane-choice-screen'
import { DeviceTwoScreen } from './device-two-screen'
import { DoneScreen } from './done-screen'
import { ProviderScreen } from './provider-screen'
import { ConsoleScreen } from './console-screen'
import { KeysScreen } from './keys-screen'
import { CorsScreen } from './cors-screen'
import { ChecksScreen } from './checks-screen'
import { FolderScreen } from './folder-screen'
import { checksHeading, useBucketProbe } from './use-bucket-probe'
import { forgetLinkFromAddress } from './link-capture'
import { consoleHeading, type ConsoleRoute } from './console-checklists'
import { forgetGeneratedBucketName, useSyncFlow, type SyncFlowEntry } from './use-sync-flow'
import type { CheckFix } from './checks'
import { isRepairLane, type SyncLane, type SyncStepId } from './constants'

// The wizard itself, container-agnostic.
//
// Two surfaces mount it and it cannot tell which: the `/sync` route, and the
// dialog opened from Settings → Storage. Everything that differs between them
// arrives as props — where the flow opens, and what the Done screen's primary
// does — so there is exactly one implementation of every screen and one
// definition of how the steps connect.

/** Where the wizard opens, plus anything a scanned link brought with it. */
export interface SyncEntry extends SyncFlowEntry {
  /** The string a scanned link carried, if it carried a usable one. */
  scannedString?: string
  /** A scanned link that decoded into nothing usable. */
  scannedFailure?: ConnectionStringResult & { ok: false }
}

/** The bucket-lane steps that have a screen. `choose` and `done` are elsewhere. */
const BUCKET_SCREENS = new Set<SyncStepId>(['provider', 'console', 'keys', 'checks'])

export function SyncWizard({
  entry,
  container = 'page',
  onClose,
}: {
  entry: SyncEntry
  container?: SyncContainer
  /** Dialog only: what the Done screen's primary does. */
  onClose?: () => void
}) {
  const session = useSession()
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{
    label: string
    steer: PasskeyFailureSteer | null
    detail: string
  } | null>(null)
  const flow = useSyncFlow(entry)

  const onSignIn = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      if (session.publicKey === null) {
        if (session.hasWarmRecord) await session.warmStart()
        else await session.coldStart()
      }
    } catch (err) {
      const steer = passkeyFailureSteer(err)
      setError({
        label: steer?.title ?? 'Sign-in failed. Try again.',
        steer,
        detail: String(err),
      })
    } finally {
      setBusy(false)
    }
  }, [session])

  const goToStep = flow.goToStep
  const onConnected = useCallback(() => {
    // The route keeps its address in step with the flow so a reload lands where
    // the user is. The dialog has no address to keep — and writing `?step=done`
    // into the URL behind it would leave that on `/chat` after it closes.
    if (container === 'page')
      void navigate({ to: '/sync', search: { step: 'done' }, replace: true })
    goToStep('done')
  }, [container, goToStep, navigate])

  // A repair has no Done screen to land on: there is no next device to hand
  // anything to, and the connection it just mended is the one the user already
  // had. Finishing is leaving — back to Settings, where the Storage card is now
  // green, or back to chat on the route.
  const onRepaired = useCallback(() => {
    if (container === 'dialog') {
      onClose?.()
      return
    }
    forgetLinkFromAddress()
    forgetGeneratedBucketName()
    void navigate({ to: '/chat' })
  }, [container, navigate, onClose])

  // Only `publicKey`: the `!session.ready` case is a separate branch below with
  // its own copy, so folding `ready` in here as well would be a second
  // mechanism guarding the same state — and a redundant guard is one nothing
  // fails when it goes.
  const authenticated = session.publicKey !== null
  const scanned = entry.scannedString !== undefined || entry.scannedFailure !== undefined

  // Live, not frozen at mount. `mirrorIsConnected()` is the engine's own
  // answer; the status store is what re-renders this when the install finishes.
  useSyncExternalStore(subscribeMirrorStatus, getMirrorStatus, getMirrorStatus)
  const connected = mirrorIsConnected()

  const signInSlot = !session.ready ? (
    <p className="text-sm text-muted-foreground">Loading your session…</p>
  ) : (
    <div className="flex flex-col gap-3">
      <p className="text-[13px] leading-relaxed text-muted-foreground">
        Sign in with the same passkey you use on your other device, then connect. Your chats are
        encrypted under that passkey — a different one would not be able to read them.
      </p>
      <Button
        type="button"
        onClick={() => void onSignIn()}
        disabled={busy}
        className="self-end rounded-full @max-[1023px]:w-full"
        data-testid="sync-signin"
      >
        <Lock data-icon="inline-start" aria-hidden="true" />
        {busy ? 'Unlocking…' : 'Sign in with passkey'}
      </Button>
    </div>
  )

  // Rendered under whichever screen carries `signInSlot`, so a failed ceremony
  // is never silent. The signed-out `?step=done` / repair entry below had no
  // footer at all, which swallowed the failure entirely.
  const signInError = error ? (
    <PasskeyTile
      label={error.label}
      lead={error.steer?.lead}
      sentence={error.steer?.sentence}
      raw={error.detail}
      terminal={error.steer?.terminal}
      action={error.steer?.action}
      className="w-full"
    />
  ) : null

  // A stale `?step=done` must not land on an empty Done screen offering to hand
  // over a bucket this device does not have. A `done` the user ARRIVED at by
  // finishing a lane needs no such check — the connect that got them there is
  // the proof.
  const doneIsReachable = entry.step !== 'done' || connected

  /**
   * Entries that can only be answered by the stored connection.
   *
   * Both need the engine, and the engine needs a session. `/sync` is a
   * top-level route that deliberately does NOT bounce a signed-out visitor —
   * that is the whole reason it exists, so a scanned QR keeps its fragment —
   * but nothing on it starts a session either: `warmStart` is called from the
   * chat tree's lock panel, which never mounts here.
   *
   * So on a fresh load of `/sync?step=done` there is no codec, no engine, and
   * `mirrorIsConnected()` answers false forever. The Done guard read that as
   * "no bucket" and dropped the user on the lane choice, where nothing they
   * could do would get them back — the bucket was connected the whole time.
   * "Not known yet" is not "not connected", and the way to find out is to ask
   * for the passkey, exactly as the device-2 lane already does.
   */
  const needsStoredConnection = entry.step === 'done' || entry.seedFromStored === true

  if (needsStoredConnection && !authenticated) {
    return (
      <SyncShell
        lane={flow.lane}
        step={flow.step}
        container={container}
        title={entry.step === 'done' ? 'Connect your next device' : 'Sign in to fix this'}
        footer={signInError}
      >
        {signInSlot}
      </SyncShell>
    )
  }

  if (flow.step === 'done' && doneIsReachable) {
    return (
      <SyncShell
        lane={flow.lane}
        step="done"
        container={container}
        footer={
          container === 'dialog' ? (
            <Button
              type="button"
              className="rounded-full"
              data-testid="sync-done-close"
              onClick={() => {
                forgetGeneratedBucketName()
                onClose?.()
              }}
            >
              Done
            </Button>
          ) : (
            <Button asChild className="rounded-full">
              <Link
                to="/chat"
                // Only when THIS tab is leaving. A modifier-click opens /chat
                // elsewhere and this page stays up, still needing the state it
                // would otherwise have just forgotten.
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return
                  forgetLinkFromAddress()
                  forgetGeneratedBucketName()
                }}
              >
                Back to chat
              </Link>
            </Button>
          )
        }
      >
        <DoneScreen handoff={flow.lane !== 'folder'} />
      </SyncShell>
    )
  }

  if (flow.lane === 'device2') {
    return (
      <SyncShell
        lane="device2"
        step={flow.step}
        container={container}
        title={scanned ? 'Connecting this device' : 'Join your other device'}
        onBack={flow.back}
        footer={signInError}
      >
        <DeviceTwoScreen
          initialString={entry.scannedString ?? null}
          initialFailure={entry.scannedFailure}
          scanned={scanned}
          signedIn={authenticated}
          signInSlot={signInSlot}
          onConnected={onConnected}
        />
      </SyncShell>
    )
  }

  if (isRepairLane(flow.lane)) {
    return <RepairLane flow={flow} container={container} onRepaired={onRepaired} />
  }

  // Named explicitly rather than "not `choose`": a refused `?step=done` leaves
  // the lane set to `bucket` on the `done` step, and an exclusion list of one
  // sent that straight into the bucket lane, which has no `done` screen and
  // fell through to the checks.
  if (flow.lane === 'bucket' && BUCKET_SCREENS.has(flow.step)) {
    return <BucketLane flow={flow} container={container} onConnected={onConnected} />
  }

  if (flow.lane === 'folder' && flow.step === 'folder') {
    return (
      <SyncShell
        lane="folder"
        step="folder"
        container={container}
        title="Pick a folder"
        onBack={flow.back}
        footer={
          <Button
            type="button"
            className="rounded-full"
            // Nothing else gates this step. Without the check, cancelling the
            // picker and pressing Done shows "Connected — your history is being
            // copied across now" over a folder that was never chosen.
            disabled={!connected}
            data-testid="sync-folder-done"
            onClick={() => flow.goToStep('done')}
          >
            Done
          </Button>
        }
      >
        <FolderScreen />
      </SyncShell>
    )
  }

  return (
    <SyncShell
      lane={null}
      step="choose"
      container={container}
      title="How do you want to sync?"
      // The rail carries this heading above the collapse; below it the rail is
      // a wordmark and a meter, so the pane would open with no title at all.
      titleClassName="@min-[1024px]:hidden"
      centerContent
    >
      <LaneChoiceScreen onChoose={flow.chooseLane} />
    </SyncShell>
  )
}

/**
 * Screens 4–7.
 *
 * One component for all four, so walking between them keeps the draft and the
 * probe's verdict. The probe is gated on the step rather than on this
 * component's lifetime — see `useBucketProbe`'s `active`.
 */
function BucketLane({
  flow,
  container,
  onConnected,
}: {
  flow: ReturnType<typeof useSyncFlow>
  container: SyncContainer
  onConnected: () => void
}) {
  const [fixField, setFixField] = useState<{ field: CheckFix['field']; nonce: number } | undefined>(
    undefined,
  )
  // Screen 5's toggle, held here because the step heading is the shell's and
  // has to track it. `BucketLane` renders all four bucket screens from one
  // instance, so this also survives a walk to Keys and back.
  const [consoleRoute, setConsoleRoute] = useState<ConsoleRoute>('console')

  const goToStep = flow.goToStep

  // Only the checks step runs the probe. `BucketLane` renders all four bucket
  // screens, so the hook mounts at lane entry — three screens before there is a
  // key to probe with.
  const probe = useBucketProbe(flow.draft, onConnected, flow.step === 'checks')

  // Bumped on every Fix so the same target twice still refocuses, and cleared
  // on any other move so a later, ordinary visit to Keys does not force open
  // Advanced on the field that failed several steps ago.
  const onFix = useCallback(
    (fix: CheckFix) => {
      setFixField({ field: fix.field, nonce: Date.now() })
      goToStep(fix.step)
    },
    [goToStep],
  )

  const moveTo = useCallback(
    (step: SyncStepId) => {
      setFixField(undefined)
      goToStep(step)
    },
    [goToStep],
  )

  // The Keys screen used to advance itself once both fields had CHANGED since
  // it opened — no button, by design. It dead-ended the one path that matters
  // most: `Fix →` on a CORS failure sends the user to Console, and pressing
  // Next from there returns them to Keys with every field already correct and
  // nothing left to edit. Deleting a value and re-pasting the same one did not
  // help either, since that leaves it equal to what the screen opened with.
  // Nothing on screen advanced, and the footnote promised the checks would
  // start once both keys were in. They were in.
  const keysFilled =
    flow.draft.accessKeyId.trim() !== '' && flow.draft.secretAccessKey.trim() !== ''

  const back = flow.back
  const goBack = useCallback(() => {
    setFixField(undefined)
    back()
  }, [back])

  if (flow.step === 'provider') {
    return (
      <SyncShell
        lane="bucket"
        step="provider"
        container={container}
        title="Pick a provider"
        onBack={goBack}
        footer={
          <Button
            type="button"
            className="rounded-full"
            data-testid="sync-next"
            onClick={() => moveTo('console')}
          >
            Next →
          </Button>
        }
      >
        <ProviderScreen
          draft={flow.draft}
          onChooseProvider={flow.chooseProvider}
          onDraftChange={flow.setDraft}
        />
      </SyncShell>
    )
  }

  if (flow.step === 'console') {
    return (
      <SyncShell
        lane="bucket"
        step="console"
        container={container}
        title={consoleHeading(flow.draft.providerId, consoleRoute)}
        onBack={goBack}
        footer={
          <Button
            type="button"
            className="rounded-full"
            data-testid="sync-next"
            onClick={() => moveTo('keys')}
          >
            Next →
          </Button>
        }
      >
        <ConsoleScreen
          draft={flow.draft}
          bucketName={flow.draft.bucket || flow.bucketName}
          ticks={flow.ticks}
          onToggleTick={flow.toggleTick}
          route={consoleRoute}
          onRouteChange={setConsoleRoute}
        />
      </SyncShell>
    )
  }

  if (flow.step === 'keys') {
    return (
      <SyncShell
        lane="bucket"
        step="keys"
        container={container}
        title="Paste your keys"
        onBack={goBack}
        footer={
          <Button
            type="button"
            className="rounded-full"
            data-testid="sync-next"
            // The checks make real requests against the user's bucket, so the
            // primary says what it is about to do rather than "Next".
            disabled={!keysFilled}
            onClick={() => moveTo('checks')}
          >
            Run the checks →
          </Button>
        }
      >
        <KeysScreen
          draft={flow.draft}
          onDraftChange={flow.setDraft}
          focusField={fixField?.field}
          focusNonce={fixField?.nonce}
        />
      </SyncShell>
    )
  }

  return (
    <SyncShell
      lane="bucket"
      step="checks"
      container={container}
      title={checksHeading(probe.test)}
      onBack={goBack}
    >
      <ChecksScreen draft={flow.draft} probe={probe} onFix={onFix} />
    </SyncShell>
  )
}

/**
 * A repair: the one thing that broke, then the checks.
 *
 * Deliberately its own component rather than a mode on `BucketLane`. The two
 * lanes differ in what "back" means — here the first beat has nothing behind it
 * but the surface the user came from, so the chevron LEAVES rather than walking
 * them into a setup they finished long ago — and in what success means: no Done
 * screen, no hand-off, just a connection that works again.
 */
function RepairLane({
  flow,
  container,
  onRepaired,
}: {
  flow: ReturnType<typeof useSyncFlow>
  container: SyncContainer
  onRepaired: () => void
}) {
  const [fixField, setFixField] = useState<{ field: CheckFix['field']; nonce: number } | undefined>(
    undefined,
  )
  const lane = flow.lane as SyncLane
  const probe = useBucketProbe(flow.draft, onRepaired, flow.step === 'checks')
  const chooseLane = flow.chooseLane
  const goToStep = flow.goToStep

  // A repair's checks can blame something other than what the user came to
  // mend — a replaced key against a bucket whose CORS has ALSO been narrowed.
  // The Fix then moves between repair lanes rather than into the setup steps
  // those targets name, which is what keeps the rail at two beats throughout.
  const onFix = useCallback(
    (fix: CheckFix) => {
      setFixField({ field: fix.field, nonce: Date.now() })
      chooseLane(fix.step === 'console' ? 'repair-cors' : 'repair-keys')
    },
    [chooseLane],
  )

  const goBack = useCallback(() => {
    setFixField(undefined)
    // From the checks, back to the thing being mended. From that first beat
    // there is nowhere further back inside this lane, and the setup behind it
    // is not where this user came from.
    if (flow.step === 'checks') goToStep(lane === 'repair-cors' ? 'cors' : 'keys')
    else onRepaired()
  }, [flow.step, goToStep, lane, onRepaired])

  const keysFilled =
    flow.draft.accessKeyId.trim() !== '' && flow.draft.secretAccessKey.trim() !== ''

  if (flow.step === 'cors') {
    return (
      <SyncShell
        lane={lane}
        step="cors"
        container={container}
        title="Let this browser write again"
        onBack={goBack}
        footer={
          <Button
            type="button"
            className="rounded-full"
            data-testid="sync-next"
            onClick={() => goToStep('checks')}
          >
            Run the checks →
          </Button>
        }
      >
        <CorsScreen draft={flow.draft} />
      </SyncShell>
    )
  }

  if (flow.step === 'keys') {
    return (
      <SyncShell
        lane={lane}
        step="keys"
        container={container}
        title="Paste the new key"
        onBack={goBack}
        footer={
          <Button
            type="button"
            className="rounded-full"
            data-testid="sync-next"
            disabled={!keysFilled}
            onClick={() => goToStep('checks')}
          >
            Run the checks →
          </Button>
        }
      >
        <KeysScreen
          draft={flow.draft}
          onDraftChange={flow.setDraft}
          focusField={fixField?.field}
          focusNonce={fixField?.nonce}
        />
      </SyncShell>
    )
  }

  return (
    <SyncShell
      lane={lane}
      step="checks"
      container={container}
      title={checksHeading(probe.test)}
      onBack={goBack}
    >
      <ChecksScreen draft={flow.draft} probe={probe} onFix={onFix} />
    </SyncShell>
  )
}
