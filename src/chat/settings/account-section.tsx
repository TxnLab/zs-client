import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { useRouter } from '@tanstack/react-router'
import { ArrowLeftRight, Check, Copy } from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { DISPLAY_NAME_MAX, useDisplayName } from '../../auth/display-name'
import { useSession } from '../../auth/session-provider'
import { setRecoveryInFlight } from '../../auth/route-gate'
import { setMigrationSourceCredentialId } from '../../migration/migration-source'
import { CodecContext } from '../../state/provider'
import { solanaRailAvailable, useRail } from '../../rail/rail'
import { usePayer } from '../../rail/payer'
import { RailChoiceButtons, railChoiceDescription, useSwitchRail } from '../../rail/rail-choice'
import { Fieldset, SettingRow } from './setting-row'

// Where the ZeroSignal Connect check (connect/move-gate) left a move it held
// back. Its copy comes from that module, so this file carries none.
type MoveCheck =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'held'; message: string; action: string | null; retryable: boolean }

export function AccountSection({
  onOpenAppAccounts,
}: {
  /** Switches Settings to App accounts, where a held move is unblocked. */
  onOpenAppAccounts?: () => void
} = {}) {
  const session = useSession()
  const router = useRouter()
  const [copied, setCopied] = useState(false)
  const [moveOpen, setMoveOpen] = useState(false)
  const [moveCheck, setMoveCheck] = useState<MoveCheck>({ kind: 'idle' })

  // An app's account answers only to keys this account derives, and the new
  // account a move mints derives none of them: so the apps are checked while
  // this account is still signed in, before the move's own dialog opens.
  const checkMove = useCallback(async () => {
    // The literal again, inside: the hook stays in a build without Connect,
    // and this is what drops the dynamic import, and its chunk, from it.
    if (import.meta.env.VITE_ZS_CONNECT !== '1') return
    setMoveCheck({ kind: 'checking' })
    try {
      const { checkConnectMoveGate } = await import('../../connect/move-gate')
      const result = await checkConnectMoveGate({
        client: session.client,
        mainAddress: session.address,
        credentialId: session.credentialId,
        slot: 'primary',
      })
      if (result.kind === 'clear') {
        setMoveCheck({ kind: 'idle' })
        setMoveOpen(true)
      } else if (result.kind === 'blocked') {
        setMoveCheck({
          kind: 'held',
          message: result.message,
          action: result.action,
          retryable: false,
        })
      } else {
        setMoveCheck({
          kind: 'held',
          message: result.message,
          action: null,
          retryable: result.retryable,
        })
      }
    } catch {
      // The check's chunk did not load. Held, never waved through.
      setMoveCheck({
        kind: 'held',
        message: 'Something went wrong. Try again.',
        action: null,
        retryable: true,
      })
    }
  }, [session.client, session.address, session.credentialId])

  // Move-to-a-new-account entry. The deliberate /migrate flow runs logged-out
  // (minting the new account as PRIMARY needs the slot free, and the shared
  // route guard bounces authenticated sessions), so we stash the current
  // credentialId for the scoped source assertion, sign out, then land on
  // /migrate.
  //
  // Order matters for the flash: navigate to /migrate FIRST so /chat unmounts
  // before the sign-out exposes any intermediate locked state (publicKey null
  // while a warm record still reads present — the SessionLockPanel branch in
  // chat-view.tsx). The route's authenticated-bounce is suppressed by the
  // in-flight marker for the brief window where the gate still reads the
  // pre-clear authenticated state; the first logged-out beforeLoad eval clears
  // the marker again. clear() then frees the primary slot well before the user
  // reaches the confirm/mint step.
  const onMove = useCallback(async () => {
    // Deliberately do NOT close the dialog here. The Action's onClick calls
    // e.preventDefault(), which already suppresses Radix's auto-close, so the
    // dialog + its overlay stay up through the navigation — /chat (and this
    // settings modal beneath the overlay) unmount on the route change with
    // nothing exposed, avoiding a flash of the settings/chat UI. Closing it
    // (setMoveOpen(false)) would reveal that UI for a frame before navigating.
    setMigrationSourceCredentialId(session.credentialId)
    setRecoveryInFlight(true)
    await router.navigate({ to: '/migrate' })
    try {
      await session.clear()
    } catch {
      // Even if sign-out hiccups, proceed — /migrate is a logged-out route and
      // will re-assert from scratch.
    }
  }, [router, session])
  // The name is encrypted at rest under the account codec; read it null-safely
  // (the codec is absent pre-unlock / in tests). Local input state seeded once
  // from the decrypted value keeps typing responsive while encryption + persist
  // happen behind the scenes.
  const codec = useContext(CodecContext)
  const { name: storedName, loaded, setName } = useDisplayName(codec)
  const [draftName, setDraftName] = useState('')
  const seededRef = useRef(false)
  useEffect(() => {
    if (loaded && !seededRef.current) {
      seededRef.current = true
      setDraftName(storedName)
    }
  }, [loaded, storedName])
  const rail = useRail()
  const switchRail = useSwitchRail()
  const payerAddress = usePayer().address
  const onCopy = useCallback(async () => {
    if (!payerAddress) return
    try {
      await navigator.clipboard.writeText(payerAddress)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard may be unavailable (insecure context, denied
      // permission). Best-effort; mirror the sidebar's posture.
    }
  }, [payerAddress])

  return (
    <section data-testid="settings-account-section" className="flex flex-col gap-5">
      <Fieldset title="Identity" aside="Stored only on this device">
        <SettingRow
          label="Display name"
          labelFor="settings-display-name"
          description="Used to personalize greetings. Leave blank to turn greetings off."
        >
          <Input
            id="settings-display-name"
            data-testid="settings-display-name-input"
            value={draftName}
            maxLength={DISPLAY_NAME_MAX}
            placeholder="Your name (optional)"
            autoComplete="off"
            onChange={(e) => {
              setDraftName(e.target.value)
              setName(e.target.value)
            }}
          />
        </SettingRow>
      </Fieldset>

      <Separator />

      <Fieldset title="Wallet">
        {solanaRailAvailable() && (
          <SettingRow
            label={
              <span className="inline-flex items-center gap-2">
                Network
                <Badge variant="outline" data-testid="settings-rail-experimental">
                  Experimental
                </Badge>
              </span>
            }
            description={railChoiceDescription()}
          >
            <RailChoiceButtons current={rail} onChoose={switchRail} testIdPrefix="settings-rail" />
          </SettingRow>
        )}
        <SettingRow
          label="Address"
          description={`Your self-custodial ${rail === 'solana' ? 'Solana' : 'Algorand'} address, minted by your passkey on this device.`}
        >
          <div className="flex flex-col gap-2.5">
            <p
              data-testid="settings-account-address"
              className="select-text break-all rounded-md border border-border bg-muted/40 px-3 py-2 text-xs tabular-nums text-foreground"
            >
              {payerAddress ?? '—'}
            </p>
            <div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  void onCopy()
                }}
                disabled={!payerAddress}
                data-testid="settings-copy-address"
              >
                {copied ? <Check /> : <Copy />}
                <span>{copied ? 'Copied' : 'Copy address'}</span>
              </Button>
            </div>
          </div>
        </SettingRow>
      </Fieldset>

      <Separator />

      <Fieldset title="Account migration">
        <SettingRow
          label="Move to a new account"
          description="Switch to a brand-new passkey on this device — for example, changing passkey managers or retiring a recovery phrase you no longer trust. Carries your funds, chat history, and settings; the old account is closed."
        >
          <div>
            <AlertDialog open={moveOpen} onOpenChange={setMoveOpen}>
              <AlertDialogTrigger
                asChild
                // The literal, so a build without Connect folds this away and
                // the trigger opens the dialog as it always has.
                onClick={
                  import.meta.env.VITE_ZS_CONNECT === '1'
                    ? (e) => {
                        // Stops the trigger opening the dialog: the check does.
                        e.preventDefault()
                        void checkMove()
                      }
                    : undefined
                }
              >
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="settings-move-account"
                  disabled={moveCheck.kind === 'checking'}
                >
                  <ArrowLeftRight />
                  <span>Start migration</span>
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent className="sm:max-w-115">
                <AlertDialogHeader>
                  <AlertDialogTitle>Move to a new account?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This signs you out and starts the move. You&rsquo;ll verify this account with
                    its passkey, then mint a new one — your balance, chats, and settings come with
                    you, and the old account is closed. Nothing moves until you confirm on the next
                    screen.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction
                    onClick={(e) => {
                      e.preventDefault()
                      void onMove()
                    }}
                  >
                    Continue
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
            {import.meta.env.VITE_ZS_CONNECT === '1' && moveCheck.kind === 'held' ? (
              <div
                data-testid="settings-move-held"
                className="mt-2.5 flex flex-col items-start gap-2"
              >
                <p role="alert" className="text-xs text-foreground">
                  {moveCheck.message}
                </p>
                {moveCheck.action && onOpenAppAccounts ? (
                  <Button type="button" variant="outline" size="sm" onClick={onOpenAppAccounts}>
                    {moveCheck.action}
                  </Button>
                ) : null}
                {moveCheck.retryable ? (
                  <Button type="button" variant="ghost" size="sm" onClick={() => void checkMove()}>
                    Try again
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        </SettingRow>
      </Fieldset>
    </section>
  )
}
