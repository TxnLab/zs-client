import { useCallback, useEffect, useRef, useState } from 'react'

import type { S3MirrorConfig } from '../persistence/mirror/backends/s3/client'
import type { S3ProviderId } from '../persistence/mirror/backends/s3/providers'
import {
  normalizeS3Config,
  testS3Connection,
  type S3ConnectionTest,
  type S3FormValues,
  type S3ProbeStep,
} from '../persistence/mirror/backends/s3/setup'
import { connectBucket } from '../persistence/mirror/engine'
import { probeCopy } from './checks'

/**
 * The screen-7 run.
 *
 * Lives in a hook rather than in `ChecksScreen` because the step *heading*
 * reports it — "Checking the bucket" / "One check failed" / "Everything checks
 * out" — and the heading is rendered by the shell, one level above the screen.
 * Pushing the state up is cheaper than pushing a string down through a
 * callback, and it keeps the screen presentational.
 */
export interface BucketProbe {
  test: S3ConnectionTest | null
  inFlight: S3ProbeStep | null
  connecting: boolean
  error: string | null
  recheck: () => void
  connect: () => Promise<void>
}

/**
 * @param active Whether the checks screen is the one on show.
 *
 * Load-bearing, and not merely an optimisation. The component that owns this
 * hook renders every step of the bucket lane, so it mounts at lane entry —
 * three screens before the user has typed a key. A run started then would probe
 * with an empty `accessKeyId` and `secretAccessKey`, fire a real unauthenticated
 * request at the user's provider, and freeze that verdict for the screen they
 * eventually arrive at. The draft is read when a run STARTS rather than when
 * the hook mounts, for the same reason.
 */
export function useBucketProbe(
  draft: S3FormValues,
  onConnected: () => void,
  active: boolean,
): BucketProbe {
  const [test, setTest] = useState<S3ConnectionTest | null>(null)
  const [inFlight, setInFlight] = useState<S3ProbeStep | null>(null)
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  // Always the latest draft, read at run start. Deliberately a ref rather than
  // an effect dependency: the draft is a fresh object every render, so a
  // dependency on it would restart the probe on every keystroke.
  const latest = useRef(draft)
  latest.current = draft

  // What the current run is actually probing, snapshotted so the rows and the
  // Connect button cannot describe a different configuration from the one that
  // was tested.
  const config = useRef<S3MirrorConfig | null>(null)
  const providerId = useRef<S3ProviderId>(draft.providerId)

  useEffect(() => {
    if (!active) {
      // Leaving the screen discards the verdict, so coming back — after a Fix
      // and an edit — runs again rather than showing the old answer about a
      // configuration that has since changed.
      setTest(null)
      setInFlight(null)
      setError(null)
      return
    }
    let live = true
    setTest(null)
    setInFlight(null)
    const target = normalizeS3Config(latest.current)
    config.current = target
    providerId.current = latest.current.providerId
    void (async () => {
      const outcome = await testS3Connection(target, undefined, (step, phase) => {
        // Only on `start`. Clearing on `passed` drops every row back to pending
        // in the gap before the next request, which reads as a restart.
        if (live && phase === 'start') setInFlight(step)
      })
      if (!live) return
      setInFlight(null)
      setTest(outcome)
    })()
    return () => {
      live = false
    }
  }, [active, attempt])

  const recheck = useCallback(() => setAttempt((n) => n + 1), [])

  const connect = useCallback(async () => {
    const target = config.current
    if (!target) return
    setConnecting(true)
    setError(null)
    try {
      // `connectBucket` probes again before it persists, which is correct —
      // nothing is stored unless every step passes. Its progress is
      // deliberately NOT wired to `setInFlight`: the five ticks the user just
      // watched turn green stay green, and the second run shows on the button.
      const outcome = await connectBucket(target, providerId.current)
      if (outcome.ok) {
        onConnected()
        return
      }
      // A failure with no step named did not come from the probe at all — it is
      // `connectBucket`'s post-probe catch, which fires when SAVING the
      // connection or running the first pass throws, after all four steps have
      // already passed. Feeding that through the rows would paint "Reachable ✗"
      // over a bucket that answered every request, so it goes to the error line
      // and the ticks keep the verdict they earned.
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
  }, [onConnected])

  return { test, inFlight, connecting, error, recheck, connect }
}

/** The step heading, which reports the run rather than naming the screen. */
export function checksHeading(test: S3ConnectionTest | null): string {
  if (test === null) return 'Checking the bucket'
  return test.ok ? 'Everything checks out' : 'One check failed'
}
