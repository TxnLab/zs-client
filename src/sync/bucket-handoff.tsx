import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Copy, EyeOff, Lock } from 'lucide-react'

import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { QrCanvas } from '@/components/qr-canvas'
import { assertUserVerification } from '../auth/webauthn'
import {
  connectionDeepLink,
  encodeConnectionString,
} from '../persistence/mirror/backends/s3/connection-string'
import { exportBucketConnection } from '../persistence/mirror/engine'

// Handing a connected bucket to the next device.
//
// Device 2 is the harder onboarding problem, not device 1. Every device needs
// the same six values, and a 40-character secret typed on a phone keyboard is
// where this feature is abandoned. So: one string to paste, and a QR of a deep
// link so a phone's own camera can open it — no in-app scanner, no camera
// permission, no QR-decoding dependency.
//
// **What is on screen is a bearer credential.** Anyone who photographs it can
// read and write the bucket. Hence the passkey gate before it appears, the
// timed hide, and the clear on unmount. None of that makes it safe to show in a
// meeting; it makes it deliberate rather than incidental.
//
// **One route at a time.** The two routes were side by side in a
// `[256px_1fr]` grid, which left the panel beside the QR 162px wide — narrower
// than the copy button in it, and far narrower than the one-line warning under
// it. Neither route fits beside the other at this container's width, so a
// toggle picks one and gives it the whole card. The passkey gate is above the
// toggle, not inside it: one reveal opens both tabs, because they are two
// presentations of the same credential and re-prompting to flip between them
// would be a gate on a value already on screen.

/**
 * How long the credential stays on screen.
 *
 * Long enough that a phone that has to be unlocked and have its camera opened
 * still gets there, short enough that walking away from the laptop does not
 * leave it up. Re-revealing costs another passkey prompt, which is the point.
 */
export const HANDOFF_VISIBLE_MS = 90_000

/** Which route the card is showing. The credential behind both is the same. */
type HandoffMode = 'scan' | 'paste'

/**
 * The height of the well the three states share.
 *
 * 288 for the QR's plate (256 + `QrCanvas`'s own `p-4`), 8 for the gap, 18 for
 * the countdown row. The point of pinning it is that the card must not resize
 * when the passkey clears or the tab flips — a card that grows on reveal
 * shoves the primary down at the moment the user is reaching for their phone.
 * A minimum rather than a fixed height: below the collapse the string can need
 * more room, and growing there beats clipping a credential.
 */
const WELL = 'min-h-[314px]'

/**
 * Is this page being served from a content-addressed URL?
 *
 * It matters because the QR encodes *this* origin, and a passkey is bound to
 * the origin that created it. A raw gateway address is a different origin per
 * release, so a phone opening the link would land somewhere its passkey does
 * not exist — and the credential would be filed under an account that is not
 * the user's. The custom-domain deployment is the supported one; this only
 * warns when it is clearly not in use.
 */
export function isContentAddressedOrigin(location: {
  hostname: string
  pathname: string
}): boolean {
  // Both gateway shapes. The subdomain form is the one public gateways
  // redirect to, and it is also the only one where the ORIGIN itself changes
  // per release — a path-form gateway keeps its origin and merely serves a
  // different build, which is the milder half of the same problem.
  return location.pathname.startsWith('/ipfs/') || /\.ipfs\./.test(location.hostname)
}

function countdownLabel(remainingMs: number): string {
  const total = Math.max(0, Math.ceil(remainingMs / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/**
 * The only thing on screen that says the window is closing.
 *
 * One component for both routes because it is the same window — it sits under
 * the code on the Scan tab and beside the copy button on the Paste tab, which
 * is where each tab's own eye already is.
 */
function HandoffCountdown({ remaining }: { remaining: number }) {
  return (
    <div
      className="flex h-[18px] items-center gap-2"
      data-testid="settings-storage-bucket-handoff-countdown"
    >
      <span className="h-0.5 w-16 overflow-hidden rounded-full bg-(--zs-line)">
        <span
          className="block h-full bg-(--zs-accent) transition-[width] duration-1000 ease-linear"
          style={{ width: `${(remaining / HANDOFF_VISIBLE_MS) * 100}%` }}
        />
      </span>
      <span className="font-mono text-[11px] text-muted-foreground">
        Hides in {countdownLabel(remaining)}
      </span>
    </div>
  )
}

export function BucketHandoff() {
  const [connectionString, setConnectionString] = useState<string | null>(null)
  const [mode, setMode] = useState<HandoffMode>('scan')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  // Distinguishes "not asked for yet" from "shown, and put away again". Same
  // control either way — the copy on it is the only thing that changes.
  const [everRevealed, setEverRevealed] = useState(false)
  const [hidesAt, setHidesAt] = useState<number | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mounted = useRef(true)

  const hide = useCallback(() => {
    setConnectionString(null)
    setCopied(false)
    setHidesAt(null)
    // The load-bearing clear. Hiding by hand has to cancel the timer the
    // reveal armed, or that timer survives into the NEXT reveal and takes the
    // credential off screen partway through a scan, on the previous reveal's
    // deadline, with nothing on screen to explain it. It also outlives unmount,
    // since the cleanup can only clear whatever the ref holds at the time.
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current)
    hideTimerRef.current = null
  }, [])

  const onReveal = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      try {
        await assertUserVerification()
      } catch {
        setError('Verification needed to share this bucket with another device.')
        return
      }
      // Two awaits precede the arming below, and the first is a passkey prompt
      // that can sit on screen for as long as the user takes. Navigating away
      // while it is up runs the unmount cleanup FIRST — so without this the
      // 90-second timer is armed after its only clear has already happened, and
      // its closure holds the decoded bearer credential for 90 seconds past
      // unmount. That is precisely what the cleanup exists to prevent.
      if (!mounted.current) return
      const stored = await exportBucketConnection()
      if (!mounted.current) return
      if (!stored) {
        setError('This device’s bucket settings could not be read. Reconnect the bucket and retry.')
        return
      }
      setConnectionString(encodeConnectionString(stored.config, stored.providerId))
      setEverRevealed(true)
      // Knowingly unreachable, and only because `hide` above does the real
      // work: this button renders only while `connectionString` is null, and
      // every path that nulls it goes through `hide`. Kept as belt and braces
      // because that invariant spans two functions — but the clear that
      // matters is the one there, not this one.
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current)
      hideTimerRef.current = setTimeout(hide, HANDOFF_VISIBLE_MS)
      setNow(Date.now())
      setHidesAt(Date.now() + HANDOFF_VISIBLE_MS)
    } catch {
      setError('Could not build a connection string. Try again.')
    } finally {
      setBusy(false)
    }
  }, [hide])

  // The visible countdown. An interval rather than a fourth ref because it is
  // purely cosmetic: it drives a label, it is armed only while the credential
  // is up, and it is torn down by the same effect that armed it.
  useEffect(() => {
    if (hidesAt === null) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [hidesAt])

  const onCopy = useCallback(async () => {
    if (!connectionString) return
    try {
      await navigator.clipboard.writeText(connectionString)
      setCopied(true)
      // Restart the window rather than inheriting the previous copy's
      // deadline: without this, a second copy inside 1500ms has the older
      // timer take its confirmation down partway through.
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard may be unavailable. The string is on screen to select by hand.
    }
  }, [connectionString])

  // Never leave a timer that would call setState on an unmounted component, and
  // never let one that is still being armed survive the teardown.
  //
  // React drops the tree — and every state update queued against it — on its
  // own, so clearing the string here would be a no-op. The timers are the real
  // work, and `mounted` is what stops `onReveal` arming a new one after this
  // has run.
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current)
    }
  }, [])

  const origin = typeof window === 'undefined' ? null : window.location.origin
  const contentAddressed =
    typeof window !== 'undefined' && isContentAddressedOrigin(window.location)
  const deepLink = connectionString && origin ? connectionDeepLink(origin, connectionString) : null
  const remaining = hidesAt === null ? 0 : Math.max(0, hidesAt - now)

  return (
    <div
      className="flex flex-col gap-4 rounded-[18px] border border-border bg-card p-5"
      data-testid="settings-storage-bucket-handoff"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h3 className="text-[15px] font-semibold text-foreground">Connect your next device</h3>
        {/* Live while hidden, deliberately: the hidden state's own copy tells
            the user to switch tabs, and making them spend a passkey prompt to
            find out what the other route looks like is the wrong order. */}
        <div
          role="tablist"
          aria-label="How to connect the next device"
          className="flex shrink-0 gap-0.5 rounded-full bg-muted p-0.75"
        >
          {(['scan', 'paste'] as const).map((option) => (
            <button
              key={option}
              type="button"
              role="tab"
              aria-selected={mode === option}
              data-testid={`settings-storage-bucket-handoff-tab-${option}`}
              onClick={() => setMode(option)}
              className={cn(
                'rounded-full px-3 py-1 text-[12.5px] font-medium transition-colors',
                mode === option
                  ? 'bg-background text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.08)]'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {option === 'scan' ? 'Scan' : 'Paste'}
            </button>
          ))}
        </div>
      </div>

      <div className={cn('flex flex-col', WELL)}>
        {connectionString === null ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-[10px] border border-dashed border-(--zs-line) bg-muted/40 px-6 text-center">
            <EyeOff aria-hidden className="size-6 text-muted-foreground" />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="rounded-full"
              disabled={busy}
              data-testid="settings-storage-bucket-handoff-reveal"
              onClick={() => void onReveal()}
            >
              {busy ? 'Checking…' : everRevealed ? 'Show again' : 'Reveal the code'}
            </Button>
            <p className="text-[12px] leading-[1.6] text-muted-foreground">
              {mode === 'scan' ? (
                <>
                  Passkey required. Point the other device’s camera at it, or switch to Paste and
                  copy the string into <span className="font-mono">/sync</span> there.
                </>
              ) : (
                <>
                  Passkey required. Copy the string into <span className="font-mono">/sync</span> on
                  the other device, or switch to Scan and point its camera at the code.
                </>
              )}
            </p>
          </div>
        ) : mode === 'scan' ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2">
            {/* White in both themes by necessity: a dark plate drops the
                contrast a camera needs to read the symbol. `QrCanvas` brings
                its own plate — the second one this used to sit inside was
                double-plating the same code. */}
            {deepLink ? (
              <QrCanvas
                value={deepLink}
                label="Scan to set up syncing on another device"
                // Longer than an address, so a bigger symbol at the lower
                // correction level — the combination that stays scannable.
                width={256}
                errorCorrectionLevel="L"
                data-testid="settings-storage-bucket-handoff-qr"
              />
            ) : null}
            <HandoffCountdown remaining={remaining} />
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 flex-col gap-2.5">
            <p className="text-[13px] leading-snug text-muted-foreground">
              Open <span className="font-mono">/sync</span> on the other device and paste this.
            </p>
            <pre
              data-testid="settings-storage-bucket-handoff-string"
              className="min-h-0 flex-1 overflow-auto rounded-lg border border-input bg-input/30 p-2.5 font-mono text-[11px] leading-[1.6] break-all whitespace-pre-wrap text-foreground"
            >
              {connectionString}
            </pre>
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="rounded-full"
                data-testid="settings-storage-bucket-handoff-copy"
                onClick={() => void onCopy()}
              >
                {copied ? <Check /> : <Copy />}
                <span>{copied ? 'Copied' : 'Copy connection string'}</span>
              </Button>
              <HandoffCountdown remaining={remaining} />
            </div>
          </div>
        )}
      </div>

      {/* One line at this card's width, which is the whole reason the routes
          stopped sharing a row: an icon set against mono text only reads as an
          icon while the text beside it is a single line. `items-start` and the
          nudge keep it on the first line if a narrow container wraps it. */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <p className="flex items-start gap-1.5 font-mono text-[11px] tracking-[0.02em] text-muted-foreground">
          <Lock aria-hidden className="mt-px size-3.5 shrink-0 text-(--zs-accent)" />
          <span>A key to your bucket — treat it like a password</span>
        </p>
        {connectionString ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 shrink-0 rounded-full px-2.5 text-[12.5px] text-muted-foreground"
            data-testid="settings-storage-bucket-handoff-hide"
            onClick={hide}
          >
            <EyeOff />
            <span>Hide</span>
          </Button>
        ) : null}
      </div>

      {contentAddressed && connectionString ? (
        <p
          className="text-[11.5px] leading-[1.55] text-destructive"
          data-testid="settings-storage-bucket-handoff-origin-caution"
        >
          This page is being served from a content-addressed address, which changes with every
          release. The code above points at this one, and a passkey created here will not exist on
          the next. Copy the string instead, and open the app at its usual address on the other
          device.
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="text-[11px] text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}
