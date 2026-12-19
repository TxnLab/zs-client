import { useCallback, useState, useSyncExternalStore } from 'react'
import { Cloud, Folder, MonitorSmartphone, RefreshCw, Smartphone } from 'lucide-react'

import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { disconnectMirror, reconnectFolder, syncNow } from '../../persistence/mirror/engine'
import {
  getMirrorStatus,
  subscribeMirrorStatus,
  type MirrorStatus,
} from '../../persistence/mirror/status'
import { pausedCopy, providerCopy, syncedCopy } from '../../sync/sync-copy'
import { useSyncSetup } from '../../sync/sync-setup-context'

// Settings → Storage → "Sync your chats", after setup moved out of Settings.
//
// One card that says where sync stands and offers exactly the next action.
// What it is NOT is a setup surface: squeezing a multi-step external-console
// workflow into a Settings panel is what produced the reference manual this
// replaces. Everything that takes more than one button now lives in the sync
// wizard, which this opens as a dialog — `/sync` remains the same wizard for
// deep links and direct hits.

function useMirrorStatus(): MirrorStatus {
  return useSyncExternalStore(subscribeMirrorStatus, getMirrorStatus, getMirrorStatus)
}

export function SyncStatusCard() {
  const status = useMirrorStatus()
  // Setup is a dialog, not a navigation: the user opened Settings to do this,
  // and sending them to `/sync` would tear the app down around them and land
  // them back on `/chat` afterwards. The route still exists for deep links and
  // direct hits — see `src/routes/sync.tsx`.
  const { openSyncSetup } = useSyncSetup()
  // From the explicit flag, never from the phase: `paused` is also where a
  // FAILED connection attempt lands, and inferring connection from it renders
  // something that was never connected as though it were — complete with a
  // target name and status lines about syncing it.
  const connected = status.connected === true
  const paused = status.phase === 'paused'

  if (status.phase === 'unsupported') {
    return (
      <Card>
        <p
          data-testid="settings-storage-sync-unsupported"
          className="text-sm text-muted-foreground"
        >
          Syncing needs a browser feature this one doesn’t have. Use “Back up chats” below to move
          history between devices.
        </p>
      </Card>
    )
  }

  if (!connected) {
    return (
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="flex items-center gap-2.5 text-sm text-foreground">
            <MonitorSmartphone aria-hidden className="size-[18px] shrink-0 text-muted-foreground" />
            Your chats stay on this device.
          </span>
          <Button
            type="button"
            size="sm"
            className="shrink-0 rounded-full"
            data-testid="settings-storage-sync-setup"
            onClick={() => openSyncSetup()}
          >
            Set up sync →
          </Button>
        </div>
      </Card>
    )
  }

  return <ConnectedCard status={status} paused={paused} />
}

function ConnectedCard({ status, paused }: { status: MirrorStatus; paused: boolean }) {
  const { openSyncSetup } = useSyncSetup()
  const [busy, setBusy] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const bucket = status.backend === 's3'
  const caveat = paused ? null : providerCopy(status)

  const run = useCallback(async (action: () => Promise<void>) => {
    setBusy(true)
    try {
      await action()
    } finally {
      setBusy(false)
    }
  }, [])

  return (
    <Card>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <span
            data-testid="settings-storage-sync-target"
            className="flex items-center gap-2 text-sm text-foreground"
          >
            {bucket ? (
              <Cloud aria-hidden className="size-[17px] shrink-0 text-muted-foreground" />
            ) : (
              <Folder aria-hidden className="size-[17px] shrink-0 text-muted-foreground" />
            )}
            <span className="font-mono text-[12.5px] break-all">
              {status.targetName ?? (bucket ? 'Connected bucket' : 'Connected folder')}
            </span>
          </span>

          <span
            data-testid={paused ? 'settings-storage-sync-paused' : 'settings-storage-sync-status'}
            className={cn(
              'flex items-start gap-2 text-[12.5px] leading-[1.5]',
              paused ? 'text-(--zs-warn)' : 'text-muted-foreground',
            )}
          >
            <span
              aria-hidden
              className={cn(
                'mt-1.5 size-[7px] shrink-0 rounded-full',
                paused ? 'bg-(--zs-warn)' : 'bg-(--zs-accent)',
              )}
            />
            {paused ? pausedCopy(status) : syncedCopy(status)}
          </span>
        </div>

        {caveat ? (
          <p
            data-testid="settings-storage-sync-provider"
            className="text-[12.5px] text-muted-foreground"
          >
            {caveat}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          {paused ? <FixAction status={status} busy={busy} onRun={run} /> : null}

          {/* Bucket only, and not because a folder has no second device — it is
              that a folder's second device is set up by the sync client that
              owns it, and there is nothing here we could hand over. A bucket's
              whole configuration fits in one string, which is the only reason
              this affordance exists. */}
          {!paused && bucket ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="rounded-full"
              data-testid="settings-storage-sync-another-device"
              onClick={() => openSyncSetup({ step: 'done' })}
            >
              <Smartphone aria-hidden />
              Connect another device
            </Button>
          ) : null}

          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="rounded-full"
            disabled={busy}
            data-testid="settings-storage-sync-disconnect"
            onClick={() => setConfirmOpen(true)}
          >
            Disconnect
          </Button>
        </div>
      </div>

      <DisconnectDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        bucket={bucket}
        onConfirm={() => {
          setConfirmOpen(false)
          void run(disconnectMirror)
        }}
      />
    </Card>
  )
}

/**
 * What to offer about a paused sync, which depends on what is actually wrong.
 *
 * A bucket's credentials and its CORS rule are fixed on different screens of
 * the wizard, and a folder's lapsed permission is not fixed on a screen at all
 * — it is a permission prompt, which has to be raised from a real click here.
 * Every other reason (the network, a full bucket, another tab) has no step that
 * would help, so it gets "Check now" rather than a Fix that leads nowhere.
 */
function FixAction({
  status,
  busy,
  onRun,
}: {
  status: MirrorStatus
  busy: boolean
  onRun: (action: () => Promise<void>) => Promise<void>
}) {
  const { openSyncSetup } = useSyncSetup()
  const bucket = status.backend === 's3'
  const reason = status.pausedReason

  if (bucket && (reason === 'permission-lapsed' || reason === 'bucket-blocked')) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="rounded-full"
        data-testid="settings-storage-sync-fix"
        onClick={() => openSyncSetup({ step: reason === 'permission-lapsed' ? 'keys' : 'console' })}
      >
        Fix →
      </Button>
    )
  }

  if (!bucket && reason === 'permission-lapsed') {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="rounded-full"
        disabled={busy}
        data-testid="settings-storage-sync-reconnect"
        onClick={() => void onRun(reconnectFolder)}
      >
        Reconnect
      </Button>
    )
  }

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="rounded-full"
      disabled={busy}
      data-testid="settings-storage-sync-refresh"
      onClick={() => void onRun(syncNow)}
    >
      <RefreshCw aria-hidden />
      Check now
    </Button>
  )
}

/**
 * The one sentence this card cannot lose.
 *
 * "Does stopping delete what is already there?" is the question every user has
 * at that button, and the answer is no. It used to sit permanently under the
 * old control; here it is the body of the confirm, which is the moment it is
 * actually being asked.
 */
function DisconnectDialog({
  open,
  onOpenChange,
  bucket,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  bucket: boolean
  onConfirm: () => void
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent className="gap-4 sm:max-w-[440px]">
        <AlertDialogHeader className="gap-3">
          <AlertDialogTitle className="font-heading text-[19px] font-bold tracking-[-0.015em]">
            Stop syncing to this {bucket ? 'bucket' : 'folder'}?
          </AlertDialogTitle>
          <AlertDialogDescription
            className="text-[13.5px] leading-[1.6]"
            data-testid="settings-storage-sync-disconnect-body"
          >
            Stopping leaves everything already saved exactly as it is — it just stops this browser
            adding to it.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            data-testid="settings-storage-sync-disconnect-confirm"
            onClick={onConfirm}
          >
            Stop syncing
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function Card({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="rounded-[14px] border border-border bg-card px-[18px] py-4"
      data-testid="settings-storage-sync-card"
    >
      {children}
    </div>
  )
}
