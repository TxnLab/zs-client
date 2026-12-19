import { useCallback, useEffect, useState } from 'react'
import { ExternalLink } from 'lucide-react'

import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  decodeConnectionString,
  type ConnectionStringResult,
} from '../persistence/mirror/backends/s3/connection-string'
import { providerById } from '../persistence/mirror/backends/s3/providers'
import {
  testS3Connection,
  type S3ConnectionTest,
  type S3ProbeStep,
} from '../persistence/mirror/backends/s3/setup'
import { connectBucket } from '../persistence/mirror/engine'
import { isContentAddressedOrigin } from './bucket-handoff'
import { checkRows, probeCopy, SyncChecks } from './checks'
import { connectionStringFailureCopy } from './sync-copy'

// Screen 2 — the case nearly every device after the first one is, and the only
// bucket screen designed for a phone. Two ways in: a scanned QR pre-fills the
// field, or the string is pasted by hand.

export function DeviceTwoScreen({
  /** Pre-filled from a scanned link's fragment, if there was one. */
  initialString,
  /** The scanned link decoded, but not into anything usable. */
  initialFailure,
  scanned,
  signedIn,
  /** Rendered in the primary's place while there is no session to connect under. */
  signInSlot,
  onConnected,
}: {
  initialString?: string | null
  initialFailure?: ConnectionStringResult & { ok: false }
  scanned: boolean
  signedIn: boolean
  signInSlot?: React.ReactNode
  onConnected: () => void
}) {
  const [raw, setRaw] = useState(initialString ?? '')
  const [test, setTest] = useState<S3ConnectionTest | null>(null)
  const [inFlight, setInFlight] = useState<S3ProbeStep | null>(null)
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const trimmed = raw.trim()
  // Recomputed for rendering; the probe below decodes again from `trimmed` so
  // the effect can depend on the string rather than on a fresh object every
  // keystroke.
  const decoded: ConnectionStringResult | null = trimmed
    ? decodeConnectionString(trimmed)
    : (initialFailure ?? null)

  const contentAddressed =
    typeof window !== 'undefined' && isContentAddressedOrigin(window.location)

  // Checks run on their own the moment a string parses — there is no Test
  // button, because passing the checks is what connecting means.
  useEffect(() => {
    const result = trimmed ? decodeConnectionString(trimmed) : null
    if (!result?.ok) {
      setTest(null)
      setInFlight(null)
      return
    }
    let live = true
    setTest(null)
    void (async () => {
      const outcome = await testS3Connection(result.config, undefined, (step, phase) => {
        // Only on `start`. Clearing on `passed` would drop every row back to
        // pending in the gap before the next request begins, which reads as the
        // run restarting.
        if (live && phase === 'start') setInFlight(step)
      })
      if (!live) return
      setInFlight(null)
      setTest(outcome)
    })()
    return () => {
      live = false
    }
  }, [trimmed])

  const onConnect = useCallback(async () => {
    if (!decoded?.ok) return
    setConnecting(true)
    setError(null)
    try {
      // `connectBucket` probes again before it persists, which is correct —
      // nothing is stored unless every step passes. Its progress is deliberately
      // NOT wired to `setInFlight`: the five ticks the user just watched turn
      // green stay green, and the second run shows on the button instead. Only
      // a re-probe that FAILS re-renders the rows, because then the verdict has
      // genuinely changed.
      const outcome = await connectBucket(decoded.config, decoded.providerId)
      if (outcome.ok) {
        onConnected()
        return
      }
      // A failure with no step named did not come from the probe at all — it is
      // `connectBucket`'s post-probe catch, which fires when SAVING the
      // connection or running the first pass throws, after all four steps have
      // already passed. Feeding that through the rows would paint "Reachable ✗"
      // over a bucket that answered every request.
      if (outcome.failedStep === undefined) {
        setError(probeCopy(outcome))
        return
      }
      setTest(outcome)
    } catch {
      setError('Could not connect the bucket. Try again.')
    } finally {
      setConnecting(false)
    }
  }, [decoded, onConnected])

  const rows = checkRows(test, inFlight)
  const allPassed = test?.ok === true
  const invalid = decoded !== null && !decoded.ok

  return (
    <>
      <div className="flex flex-col gap-2.5">
        <textarea
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
          aria-label="Connection string"
          data-testid="sync-paste"
          placeholder="zsmirror1:…"
          className={cn(
            'min-h-16 w-full resize-y rounded-[14px] border bg-[color-mix(in_srgb,var(--input)_30%,transparent)] px-4 py-3 font-mono text-[12.5px] leading-[1.6] break-all text-foreground outline-none placeholder:text-muted-foreground/70',
            invalid || contentAddressed
              ? 'border-destructive'
              : 'border-input focus:border-(--zs-accent) focus:shadow-[0_0_0_3px_var(--zs-glow-faint)]',
          )}
        />

        {contentAddressed ? (
          <div className="flex flex-col gap-2" data-testid="sync-origin-caution">
            <p className="text-[12.5px] leading-[1.55] text-destructive">
              This link was made for a different address. Copy the string instead and open the app
              at its usual address.
            </p>
            <Button asChild variant="outline" size="sm" className="self-start rounded-full">
              <a href="https://zerosignal.ai/sync">
                <ExternalLink aria-hidden />
                Open zerosignal.ai/sync
              </a>
            </Button>
          </div>
        ) : invalid ? (
          <p
            role="alert"
            data-testid="sync-decode-error"
            className="text-[12.5px] leading-[1.55] text-destructive"
          >
            {connectionStringFailureCopy(decoded.reason)}
          </p>
        ) : (
          <p className="text-[12.5px] leading-[1.55] text-muted-foreground">
            {scanned
              ? 'Filled in from the code you scanned.'
              : 'From Settings → Storage on a device that is already syncing. Scanning its QR code opens this page with everything filled in.'}
          </p>
        )}
      </div>

      {/* The target, never the key. What this screen has to answer before the
          user commits is "is this the bucket I meant" — one mono line, the same
          shape the checks screen carries. */}
      {decoded?.ok ? (
        <p
          data-testid="sync-target"
          className="text-right font-mono text-[12.5px] text-muted-foreground"
        >
          <span data-testid="sync-target-bucket">
            {decoded.config.prefix
              ? `${decoded.config.bucket}/${decoded.config.prefix}`
              : decoded.config.bucket}
          </span>
          {` · ${providerById(decoded.providerId).label}`}
        </p>
      ) : null}

      <SyncChecks rows={rows} className={cn(!decoded?.ok && 'opacity-45')} />

      {error ? (
        <p role="alert" className="text-[12.5px] text-destructive">
          {error}
        </p>
      ) : null}

      {signedIn ? (
        <Button
          type="button"
          onClick={() => void onConnect()}
          // `contentAddressed` is a refusal, not advice. The QR encoded a
          // gateway origin that changes with every release, so a passkey
          // created here will not exist on the next one — connecting would file
          // the credential under an account that is not the user's.
          disabled={!allPassed || connecting || contentAddressed}
          data-testid="sync-connect"
          className="self-end rounded-full @max-[1023px]:min-h-12 @max-[1023px]:w-full"
        >
          {connecting ? 'Connecting…' : 'Connect this device'}
        </Button>
      ) : (
        signInSlot
      )}
    </>
  )
}
