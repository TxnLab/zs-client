import { useCallback, useEffect, useRef, useState } from 'react'
import { Lock } from 'lucide-react'
import { Link } from '@tanstack/react-router'

import { useSession } from '../auth/session-provider'
import { preloadSessionCrypto } from '../auth/crypto-preload'
import { passkeyFailureSteer, type PasskeyFailureSteer } from '../auth/webauthn'
import { PasskeyTile } from '../auth/passkey-tile'
import { Button } from '@/components/ui/button'
import { armReveal, disarmReveal } from './session-lock-reveal-latch'

// Total exit duration. The backdrop reveal (0.44s) is the longest of the
// three exit layers and is the one the parent waits on, so the overlay
// unmounts on its clock. Keep in sync with the lp-bg-out / lp-out-dissolve /
// lp-glow-out durations in `lockPanelCss`. Exported so the /login sign-in card
// can reuse the same dissolve clock for its own exit.
export const EXIT_MS = 440

// 'locked' → 'unlocking' (warmStart in flight) → 'exiting' (blur dissolve) →
// onExited(). An error returns the panel to 'locked'.
type Phase = 'locked' | 'unlocking' | 'exiting'

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function SessionLockPanel({
  onExited,
  onUnlocked,
  frostIn = false,
}: {
  // Called once the blur-dissolve exit completes (or immediately, under
  // reduced motion) so the parent can unmount this overlay and leave the
  // chat that mounted beneath in place. Optional — a bare <SessionLockPanel/>
  // still unlocks, it just has nothing to hand the reveal off to.
  onExited?: () => void
  // Called with the account once THIS panel's own passkey ceremony succeeds,
  // and never otherwise: a panel that mounts mid-reveal, or a session that
  // arrives from another tab, runs no ceremony here. /connect counts it as
  // the user verifying at this window. Not onExited, which fires after the
  // dissolve from whichever instance survived the remount.
  onUnlocked?: (address: string) => void
  // Watchdog lock over a previously-live session: frost the backdrop in
  // (transparent → background) on mount instead of appearing as a plain
  // opaque surface (the cold-reload case).
  frostIn?: boolean
}) {
  const session = useSession()
  // Initialize from the session, not a fixed 'locked'. Unlocking flips
  // `publicKey` non-null and remounts this overlay's host (router.invalidate);
  // the remounted panel must resume mid-reveal rather than restart at 'locked'.
  // So: key present at mount ⇒ we're already past the ceremony ⇒ 'exiting'.
  const [phase, setPhase] = useState<Phase>(() => (session.publicKey ? 'exiting' : 'locked'))
  // `steer` carries what to add or change for a rejection that "try again"
  // does not cover: Android's unreachable authenticator (replaces the label)
  // or iOS's cancel-or-WebView ambiguity (keeps it, adds a hint).
  const [error, setError] = useState<{ detail: string; steer: PasskeyFailureSteer | null } | null>(
    null,
  )
  const unlockRef = useRef<HTMLButtonElement>(null)

  const finishExit = useCallback(() => {
    disarmReveal()
    onExited?.()
  }, [onExited])

  // Warm the ./crypto chunk the moment the lock goes up, so the unlock tap
  // isn't the thing that pays for it: warmStart() does `await
  // import('./crypto')` immediately before `navigator.credentials.get()`, and
  // a network fetch in that window costs the assertion its user gesture on
  // WKWebView-hosted browsers. See ../auth/crypto-preload.
  useEffect(() => {
    preloadSessionCrypto()
  }, [])

  const onUnlock = useCallback(async () => {
    // Arm the reveal latch BEFORE warmStart resolves, so the overlay survives
    // the publicKey-flip remount that follows (see session-lock-reveal-latch).
    armReveal()
    setPhase('unlocking')
    setError(null)
    try {
      const { address } = await session.warmStart()
      onUnlocked?.(address)
      // Under reduced motion, skip the dissolve and hand off at once (today's
      // hard swap). Otherwise enter the exit beat; the effect below hands off
      // once the dissolve lands. (If the remount fired first, a fresh panel
      // already took over in 'exiting' and this instance is gone — harmless.)
      if (prefersReducedMotion()) {
        finishExit()
        return
      }
      setPhase('exiting')
    } catch (err) {
      disarmReveal()
      setError({ detail: String(err), steer: passkeyFailureSteer(err) })
      setPhase('locked')
    }
  }, [session, finishExit, onUnlocked])

  // Focus the unlock button so Enter (or Space) starts the ceremony without a
  // click — it's the only action on the panel. Gated on the resting phase: a
  // successful unlock remounts this panel straight into 'exiting' (see the
  // phase initializer above) while the chat chrome mounts beneath, and focus
  // belongs to the surface being revealed, not to a button on its way out.
  // Re-runs on the error path ('unlocking' → 'locked') to re-arm Enter for the
  // retry — the browser blurs the button the moment `disabled` lands.
  useEffect(() => {
    if (phase !== 'locked') return
    const raf = requestAnimationFrame(() => unlockRef.current?.focus())
    return () => cancelAnimationFrame(raf)
  }, [phase])

  // Hold the overlay for the length of the exit, then hand off. A timer
  // (not animationend) because the layer the parent cares about — the
  // backdrop on <main> — is the longest of the three. An rAF before the
  // timer lets the freshly-mounted chat paint a frame beneath the still-
  // opaque backdrop before it starts thinning.
  useEffect(() => {
    if (phase !== 'exiting') return
    let timer = 0
    const raf = requestAnimationFrame(() => {
      timer = window.setTimeout(finishExit, EXIT_MS)
    })
    return () => {
      cancelAnimationFrame(raf)
      if (timer) window.clearTimeout(timer)
    }
  }, [phase, finishExit])

  // The button holds its in-flight state through the exit — it must never
  // flip back to the idle label while the card is leaving.
  const inFlight = phase === 'unlocking' || phase === 'exiting'

  return (
    <>
      <style>{lockPanelCss}</style>
      <main
        data-phase={phase}
        data-frost={frostIn ? 'true' : 'false'}
        className="session-lock sl-stage fixed inset-0 z-50 flex items-center justify-center px-6 py-12 text-foreground"
      >
        <section
          aria-labelledby="session-lock-heading"
          data-phase={phase}
          className="sl-wrap relative w-full max-w-[416px]"
        >
          <div
            aria-hidden="true"
            data-busy={phase === 'unlocking' ? 'true' : 'false'}
            className="sl-glow"
          />
          <div className="sl-card relative z-1 flex flex-col gap-3.5 rounded-2xl bg-card px-7 pt-7 pb-6 text-center shadow-2xl ring-1 ring-foreground/10">
            <h1
              id="session-lock-heading"
              className="font-heading text-2xl font-semibold tracking-tight"
            >
              Session locked
            </h1>
            <p className="text-sm leading-relaxed text-muted-foreground">
              Unlock to see your conversation history
            </p>

            {/* `focus:` on top of the variant's `focus-visible:` ring — the
                focus above is programmatic, and Chrome's :focus-visible
                heuristic doesn't match a button focused that way on a fresh
                page, so without this the button would be focused but look
                idle and the Enter affordance would be invisible. */}
            <Button
              ref={unlockRef}
              type="button"
              onClick={onUnlock}
              disabled={inFlight}
              className="mt-1.5 h-11 w-full gap-2 text-[14.5px] focus:border-ring focus:ring-[3px] focus:ring-ring/50 disabled:opacity-75"
            >
              <Lock data-icon="inline-start" aria-hidden="true" />
              {inFlight ? 'Unlocking…' : 'Unlock with passkey'}
            </Button>

            {error !== null ? (
              <PasskeyTile
                label={error.steer?.title ?? 'Unlock failed. Try again.'}
                lead={error.steer?.lead}
                sentence={error.steer?.sentence}
                raw={error.detail}
                terminal={error.steer?.terminal}
                action={error.steer?.action}
              />
            ) : null}

            <p className="text-xs text-muted-foreground">
              Lost your passkey?{' '}
              <Link
                to="/recover"
                className="underline underline-offset-2 transition-colors hover:text-foreground"
              >
                Recover
              </Link>
            </p>
          </div>
        </section>
      </main>
    </>
  )
}

// Motion + the ambient glow — the pieces Tailwind can't express. `--zs-ease`
// and `--zs-glow` are re-derived locally here (same OKLCH expressions as the
// global tokens in styles.css, light default + `.dark` lift). Every animation is gated
// on prefers-reduced-motion: no-preference; the reduced-motion fallback is
// today's behavior — hard swap, static glow.
//
// Exported so the /login sign-in card can reuse the exact same enter (sl-rise +
// glow-in → breathe), exit (sl-out-dissolve + glow-out), and ambient glow.
// Login drives only `.sl-wrap[data-phase]` + `.sl-glow[data-busy]`; it leaves
// the stage without a `data-phase`/`data-frost`, so the backdrop frost/dissolve
// rules (which key off `.sl-stage[...]`) simply never activate there.
export const lockPanelCss = `
.session-lock {
  --zs-ease: cubic-bezier(0.22, 0.61, 0.36, 1);
  --zs-glow: oklch(from var(--primary) l c h / 0.22);
}
.dark .session-lock {
  --zs-glow: oklch(from var(--primary) calc(l + 0.27) c h / 0.55);
}
.sl-stage { background-color: var(--background); }
/* Dark only, per principles/app.md: the bloom exists to lift a floating surface
   off a dark ground, and in light mode there is no ground to lift off — it just
   reads as a smudge. Hidden rather than zeroed so nothing paints at all. */
.sl-glow { display: none; }
.dark .sl-glow {
  display: block;
  position: absolute;
  inset: -34% -26%;
  z-index: 0;
  pointer-events: none;
  background: radial-gradient(closest-side, var(--zs-glow) 0%, transparent 72%);
  opacity: 0.55;
  filter: blur(40px);
}
@media (prefers-reduced-motion: no-preference) {
  /* Enter: card rises; glow eases in, then the breathing loop takes over
     (0.7s delay so there's no jump). The selector spans the resting and
     unlocking phases so flipping locked→unlocking doesn't restart the
     animation — only the breathe period changes, via [data-busy] below. */
  .sl-wrap:not([data-phase="exiting"]) .sl-card {
    animation: sl-rise 0.5s var(--zs-ease) both;
  }
  .sl-wrap:not([data-phase="exiting"]) .sl-glow {
    animation:
      sl-glow-in 0.7s var(--zs-ease) both,
      sl-breathe 7s var(--zs-ease) 0.7s infinite;
  }
  /* Ceremony wait: the breathing loop accelerates 7s → 3.2s. Only the
     duration changes, so the running animation continues uninterrupted. */
  .sl-wrap:not([data-phase="exiting"]) .sl-glow[data-busy="true"] {
    animation-duration: 0.7s, 3.2s;
  }
  /* Watchdog lock over a live session: frost the backdrop in. */
  .sl-stage[data-frost="true"]:not([data-phase="exiting"]) {
    animation: sl-bg-in 0.5s var(--zs-ease) both;
  }
  /* Exit — blur dissolve. All three layers run on one clock; the glow
     finishes just ahead of the card so there's no orphaned orb, and the
     backdrop thins to reveal the chat mounted beneath. */
  .sl-wrap[data-phase="exiting"] .sl-card {
    animation: sl-out-dissolve 0.42s var(--zs-ease) both;
  }
  .sl-wrap[data-phase="exiting"] .sl-glow {
    animation: sl-glow-out 0.35s var(--zs-ease) both;
  }
  .sl-stage[data-phase="exiting"] {
    animation: sl-bg-out 0.44s var(--zs-ease) both;
  }
}
@keyframes sl-rise {
  from { opacity: 0; transform: translateY(14px); }
  to   { opacity: 1; transform: none; }
}
@keyframes sl-glow-in {
  from { opacity: 0; }
  to   { opacity: 0.45; }
}
@keyframes sl-breathe {
  0%, 100% { opacity: 0.45; transform: scale(1); }
  50%      { opacity: 0.72; transform: scale(1.05); }
}
@keyframes sl-glow-out {
  to { opacity: 0; transform: scale(1.12); }
}
@keyframes sl-out-dissolve {
  to { opacity: 0; transform: scale(0.985); filter: blur(6px); }
}
@keyframes sl-bg-in {
  from { background-color: transparent; }
}
@keyframes sl-bg-out {
  to { background-color: transparent; }
}
`
