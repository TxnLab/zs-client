/**
 * Who owns the sync-setup dialog.
 *
 * Modelled on `src/onboarding/onboarding-context.tsx`: one provider owns the
 * flow, mounted at the chat layout level so the entry points and the dialog
 * share a single source of truth.
 *
 * **Mounted outside the Settings dialog tree, deliberately.** Every entry point
 * is a control inside Settings → Storage, but a dialog nested in another
 * dialog inherits its dismissal and its focus trap — so closing Settings would
 * take the wizard with it mid-setup, and the passkey prompt on the Done screen
 * would be fighting two traps at once. The wizard is a sibling instead, and the
 * two surfaces hand off explicitly: opening the wizard closes Settings, and
 * closing the wizard puts Settings back where it was.
 *
 * Used outside a provider — a test that mounts the status card directly, or any
 * surface outside `/chat` — the hook returns an inert value, so the entry
 * points render and simply do nothing.
 */
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'

import { cn } from '@/lib/utils'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import type { S3FormValues } from '../persistence/mirror/backends/s3/setup'

import { SHELL_BOX } from './sync-shell'
import { SyncWizard, type SyncEntry } from './sync-wizard'
import { forgetGeneratedBucketName } from './use-sync-flow'

/** Which step a caller wants the wizard opened on. */
export type SyncSetupStep = 'keys' | 'console' | 'done'

export interface SyncSetupOptions {
  /** Omitted opens the lane choice — the first-time path. */
  step?: SyncSetupStep
  /** An explicit partial draft. The secret is dropped by `useSyncFlow`. */
  seed?: Partial<S3FormValues>
}

interface SyncSetupValue {
  open: boolean
  openSyncSetup: (options?: SyncSetupOptions) => void
  close: () => void
}

const INERT: SyncSetupValue = {
  open: false,
  openSyncSetup: () => {},
  close: () => {},
}

const SyncSetupContext = createContext<SyncSetupValue>(INERT)

export function useSyncSetup(): SyncSetupValue {
  return useContext(SyncSetupContext)
}

/**
 * The step a caller asked for, as an entry the wizard understands.
 *
 * `keys` and `console` are the two **Fix →** targets, and both describe a
 * connection that already exists — so they seed from it. `done` is the
 * hand-off-to-another-device entry, which needs no draft at all: the Done
 * screen reads the stored connection itself, behind a passkey.
 */
function entryFor(options: SyncSetupOptions | undefined): SyncEntry {
  const step = options?.step
  const seed = options?.seed
  if (step === 'done') return { lane: 'bucket', step: 'done', seed }
  // The two Fix targets open their own two-beat lane, not the middle of the
  // six-beat setup: what is broken, then the checks. See `isRepairLane`.
  if (step === 'keys') return { lane: 'repair-keys', step: 'keys', seedFromStored: true, seed }
  if (step === 'console') return { lane: 'repair-cors', step: 'cors', seedFromStored: true, seed }
  return { lane: null, step: 'choose', seed }
}

export function SyncSetupProvider({
  children,
  onOpen,
  onClose,
}: {
  children: ReactNode
  /** Called as the wizard opens — the layout closes Settings on this. */
  onOpen?: () => void
  /** Called as the wizard closes — the layout reopens Settings on this. */
  onClose?: () => void
}) {
  const [entry, setEntry] = useState<SyncEntry | null>(null)

  const openSyncSetup = useCallback(
    (options?: SyncSetupOptions) => {
      setEntry(entryFor(options))
      onOpen?.()
    },
    [onOpen],
  )

  const close = useCallback(() => {
    setEntry(null)
    // The generated bucket name is remembered for the whole page load so a
    // remount cannot hand the user a different one than they created in a
    // provider console. Closing the wizard is the one moment that is over.
    forgetGeneratedBucketName()
    onClose?.()
  }, [onClose])

  const value = useMemo<SyncSetupValue>(
    () => ({ open: entry !== null, openSyncSetup, close }),
    [entry, openSyncSetup, close],
  )

  return (
    <SyncSetupContext.Provider value={value}>
      {children}
      <Dialog
        open={entry !== null}
        onOpenChange={(next) => {
          if (!next) close()
        }}
      >
        {entry ? (
          <DialogContent
            className={cn(
              SHELL_BOX,
              'block gap-0 bg-background p-0 sm:max-w-[min(calc(100%-2rem),1040px)]',
              // The content pane inside carries `z-10`, and the close button is
              // a positioned sibling at `z-auto` — so without this the X is
              // painted under a transparent pane and every click on it lands on
              // the pane instead.
              '*:data-[slot=dialog-close]:z-20',
            )}
            // The wizard sends the user to a provider console in another tab,
            // opens the native folder picker, and raises a passkey prompt —
            // every one of which moves focus out of the dialog, and two of
            // which land a click outside it on the way back. Radix would read
            // all three as "dismiss", losing a half-filled form and, on the
            // Done screen, a credential the user was mid-scan on. Escape and
            // the close button stay.
            onInteractOutside={(event) => event.preventDefault()}
            onFocusOutside={(event) => event.preventDefault()}
            data-testid="sync-setup-dialog"
          >
            {/* Radix requires both for a11y; the wizard renders its own visible
                headings per step, and the rail carries the flow's name. */}
            <DialogTitle className="sr-only">Set up syncing</DialogTitle>
            <DialogDescription className="sr-only">
              Copy your chats to storage you own, so your other devices pick them up.
            </DialogDescription>
            {/* One `DialogContent` for the whole visit, above the step switch:
                the wizard swaps its screens inside this element rather than
                replacing it. See the note in `sync-shell.tsx`. */}
            <SyncWizard entry={entry} container="dialog" onClose={close} />
          </DialogContent>
        ) : null}
      </Dialog>
    </SyncSetupContext.Provider>
  )
}
