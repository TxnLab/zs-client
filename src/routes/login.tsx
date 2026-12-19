import { createFileRoute, Link, useRouter } from '@tanstack/react-router'
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { ArrowRight, Lock } from 'lucide-react'

import { useSession } from '../auth/session-provider'
import { passkeyFailureSteer, type PasskeyFailureSteer } from '../auth/webauthn'
import { PasskeyTile } from '../auth/passkey-tile'
import { InAppBrowserNotice } from '../auth/in-app-browser-notice'
import { useArrivalSource } from '../auth/use-arrival-source'
import { type ArrivalSource } from '@/lib/arrival-source'
import { preloadSessionCrypto } from '../auth/crypto-preload'
import { suggestedPrfManagers } from '../auth/passkey-managers'
import { markOnboardingPending } from '../chat/onboarding-storage'
import { requestOnboardingWelcome } from '../chat/onboarding-welcome-signal'
import { EXIT_MS, lockPanelCss } from '../chat/session-lock-panel'
import { ZeroSignalWordmark } from '@/components/zerosignal-logo'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { DocsLink } from '@/components/docs-link'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { MarketingLink } from '@/components/marketing-link'

// The dedicated sign-in surface. `/login` was previously a redirect to `/`
// (the home page carried the sign-in card inline); the marketing redesign
// gives sign-in its own page so auth-gated routes and logout have a real
// destination to send people, and the already-authenticated case is handled
// here in one place. `/` is now the marketing shell, whose "Try it free"
// CTAs link here.
export const Route = createFileRoute('/login')({
  component: LoginPage,
  head: () => ({
    meta: [{ title: 'Sign in — ZeroSignal' }],
  }),
})

type Action = 'login' | 'create'

type ActionError = {
  action: Action
  message: string
  // What to add or change for a rejection that "try again" does not cover —
  // a non-PRF manager, an unreachable authenticator, a possible WebView. One
  // classifier for every branch, so no surface can render one and miss
  // another; see passkeyFailureSteer.
  steer: PasskeyFailureSteer | null
}

// 'locked' = the card is up; 'exiting' = a successful action is dissolving the
// card out (matching the session lock's blur-dissolve) before we navigate to
// /chat. Mirrors the lock panel's phase machinery, minus the backdrop layer.
type Phase = 'locked' | 'exiting'

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function LoginPage() {
  const session = useSession()
  const router = useRouter()
  const [busy, setBusy] = useState<Action | null>(null)
  const [phase, setPhase] = useState<Phase>('locked')
  const [errorFor, setErrorFor] = useState<ActionError | null>(null)
  // Lifted out of the notice: the band compacts when a tile is showing, and the
  // tile drops its sentence while the band is showing, so one owner has to hold
  // the answer for both.
  const { source: arrivalSource, dismiss: dismissNotice } = useArrivalSource()

  const authenticated = session.ready && session.publicKey !== null

  // Warm the ./crypto chunk while the user is reading the card, so neither
  // passkey action has a network fetch sitting between the tap and
  // `navigator.credentials.get()`. Both handlers below route into coldStart()/
  // warmStart(), which `await import('./crypto')` immediately before the
  // ceremony. See ../auth/crypto-preload for why that gap matters on iOS.
  useEffect(() => {
    preloadSessionCrypto()
  }, [])

  // Auth-state redirect: a visitor who's already signed in (warm rootKey
  // still loaded) has no business on the sign-in page, so bounce them to
  // /chat. Only the bare "landed already authenticated" case — `busy === null`
  // and `phase === 'locked'` — fires here; once an in-page action is underway
  // (warmStart/coldStart can flip `publicKey` mid-flight) the action owns the
  // exit + navigation instead, so this never races the dissolve. `replace: true`
  // keeps /login out of the back stack.
  useEffect(() => {
    if (authenticated && busy === null && phase === 'locked') {
      void router.navigate({ to: '/chat', replace: true })
    }
  }, [authenticated, busy, phase, router])

  // Once a successful action flips us to 'exiting', hold for the dissolve and
  // then navigate. The card stays mounted and animating until this fires. A
  // bare timer (no rAF) since — unlike the lock panel — there's no surface
  // beneath that needs a paint before we leave.
  useEffect(() => {
    if (phase !== 'exiting') return
    const timer = window.setTimeout(() => {
      void router.navigate({ to: '/chat', replace: true })
    }, EXIT_MS)
    return () => window.clearTimeout(timer)
  }, [phase, router])

  // Shared success tail: under reduced motion, navigate at once (today's hard
  // swap); otherwise enter the dissolve and let the effect above hand off. Busy
  // is intentionally NOT cleared here so the button holds its in-flight label
  // through the exit — the card unmounts on navigation.
  const leave = useCallback(async () => {
    if (prefersReducedMotion()) {
      await router.navigate({ to: '/chat', replace: true })
      return
    }
    setPhase('exiting')
  }, [router])

  const onLogin = useCallback(async () => {
    setBusy('login')
    setErrorFor(null)
    try {
      // Already-authenticated short-circuit: skip the WebAuthn ceremony
      // entirely if the worker still holds the rootKey. The redirect
      // useEffect normally bounces this case before the affordances mount.
      if (session.publicKey === null) {
        if (session.hasWarmRecord) {
          await session.warmStart()
        } else {
          await session.coldStart()
        }
      }
      await leave()
    } catch (err) {
      // Android's unreachable authenticator replaces the label; iOS's
      // cancel-or-WebView ambiguity keeps it and adds a hint. Either way the
      // raw line stays — it is what makes this diagnosable from a screenshot.
      const steer = passkeyFailureSteer(err)
      setErrorFor({ action: 'login', message: String(err), steer })
      setBusy(null)
    }
  }, [session, leave])

  const onCreate = useCallback(async () => {
    setBusy('create')
    setErrorFor(null)
    try {
      // Scope the immediate-after-register `authenticate()` to the
      // credential we just minted. Without this, a device with multiple
      // ZeroSignal passkeys may surface a sibling in the WebAuthn
      // picker, derive a different PRF, and silently bind the new
      // warm record to the wrong credential.
      // The authoritative PRF gate is coldStart()'s assertion, not create-time:
      // registerPasskey() always resolves (create-time `enabled` is an
      // unreliable signal — 1Password on iOS reports none yet asserts fine),
      // then coldStart()'s scoped assertion proves capability. If that
      // assertion yields no PRF output the credential is genuinely unusable and
      // authenticate() throws PrfUnsupportedError, which the catch below steers
      // to a PRF-capable manager. See register()/authenticate() in
      // ../auth/webauthn.
      const reg = await session.registerPasskey()
      // Brand-new identity: arm the first-run getting-started checklist
      // on the chat surface (deposit ALGO → start chatting). Only this
      // flow writes 'pending' — sign-in and recovery never do — so
      // returning users skip it. See ../chat/onboarding-storage.ts.
      //
      // Written BEFORE coldStart, not after: coldStart sets publicKey
      // partway through (which flips `authenticated` → the redirect effect
      // navigates to /chat → <OnboardingProvider> mounts and reads this
      // flag) and only then resolves. Writing the flag after `await
      // coldStart` loses that race — the provider reads 'no entry' at mount
      // and never re-checks. reg.credentialId is the id coldStart adopts, so the
      // key matches what the card looks up.
      markOnboardingPending(reg.credentialId)
      // Pop the funding modal once, as a welcome — only on this first-create
      // visit. A sticky latch (not a DOM event) so it survives the provider
      // mounting during the coldStart below; in-memory so it's gone on refresh.
      requestOnboardingWelcome(reg.credentialId)
      await session.coldStart({ allowCredentialId: reg.credentialId, signUp: true })
      await leave()
    } catch (err) {
      setErrorFor({ action: 'create', message: String(err), steer: passkeyFailureSteer(err) })
      setBusy(null)
    }
  }, [session, leave])

  // Hold the render until SessionProvider has resolved the warm-session
  // probe. During build-time prerender (`pnpm build`) `ready` is always
  // false — this keeps the sign-in markup out of `_shell.html`, which the
  // Vercel rewrite serves for every URL. Mirrors the equivalent gate in
  // <ChatViewLayout> and the old home route.
  if (!session.ready) return null

  // Render nothing while the redirect-to-/chat effect is in flight, but ONLY
  // for the bare "already signed in" case (`busy === null && phase === 'locked'`).
  // While an action is underway or the card is dissolving out, keep it mounted
  // so a mid-flight `publicKey` flip can't yank the card before its exit plays.
  if (authenticated && busy === null && phase === 'locked') return null

  const disabled = busy !== null || phase === 'exiting'

  // Full-viewport, theme-dark surface with the sign-in card centered over a
  // single soft cyan bloom. `session-lock` supplies the brand ease + glow vars
  // (and the reused keyframes) — see lockPanelCss. The card is the only thing
  // on the page: no masthead, no theme toggle, no footer chrome.
  return (
    <div className="session-lock relative flex min-h-dvh flex-col items-center justify-center bg-background px-5 py-10 text-foreground">
      <style>{lockPanelCss}</style>
      <section
        aria-label="Sign in to ZeroSignal"
        data-phase={phase}
        className="sl-wrap relative w-full max-w-100"
      >
        {/* Ambient bloom behind the card — the same breathing cyan glow as the
            session lock, accelerating while a passkey ceremony is in flight. */}
        <div aria-hidden="true" data-busy={busy !== null ? 'true' : 'false'} className="sl-glow" />
        <SignInCard
          busy={busy}
          disabled={disabled}
          errorFor={errorFor}
          arrivalSource={arrivalSource}
          onDismissNotice={dismissNotice}
          // Adaptive hierarchy: returning devices lead with sign-in, fresh
          // devices lead with create. Probed once in the session bootstrap
          // (settled before session.ready → no flash); unknown/empty → false
          // → create-primary. See SessionContextValue.hasDeviceAccount.
          isReturning={session.hasDeviceAccount}
          vaultErrorKind={session.vaultError?.kind ?? null}
          onLogin={onLogin}
          onCreate={onCreate}
        />
      </section>
    </div>
  )
}

// The sign-in surface. A centered ZeroSignal wordmark lockup over a hairline
// rule gives the standalone page its own identity; below it, the adaptive
// primary/secondary passkey actions, a labelled separator, and a footer row.
// Themed entirely by the app's tokens (bg-card, text-foreground, …).
function SignInCard({
  busy,
  disabled,
  errorFor,
  arrivalSource,
  onDismissNotice,
  isReturning,
  vaultErrorKind,
  onLogin,
  onCreate,
}: {
  busy: Action | null
  disabled: boolean
  errorFor: ActionError | null
  arrivalSource: ArrivalSource | null
  onDismissNotice: () => void
  // Device-probe result: true → returning (sign-in is the cyan primary),
  // false → first-time (create is the cyan primary). Copy is byte-identical
  // between variants; only the emphasis and separator label move.
  isReturning: boolean
  vaultErrorKind: string | null
  onLogin: () => void
  onCreate: () => void
}) {
  // The two affordances, each carrying its own handler/label/error so they
  // can be slotted as primary or outline by the variant without duplicating
  // markup. Both share `disabled`. Full-width 46px pills, 15/600.
  const signInButton = (variant: 'primary' | 'outline') => (
    <>
      <Button
        type="button"
        onClick={onLogin}
        disabled={disabled}
        variant={variant === 'outline' ? 'outline' : undefined}
        className="h-11.5 w-full gap-2.25 text-[15px] font-semibold"
      >
        <Lock className="size-4" aria-hidden="true" />
        {busy === 'login' ? 'Unlocking…' : 'Sign in with passkey'}
      </Button>
      {errorFor?.action === 'login' ? (
        <PasskeyTile
          label={errorFor.steer?.title ?? 'Sign-in failed. Try again.'}
          lead={errorFor.steer?.lead}
          sentence={errorFor.steer?.sentence}
          raw={errorFor.message}
          terminal={errorFor.steer?.terminal}
          action={errorFor.steer?.action}
          noticeVisible={arrivalSource !== null}
        />
      ) : null}
    </>
  )

  const createButton = (variant: 'primary' | 'outline') => (
    <>
      <Button
        type="button"
        onClick={onCreate}
        disabled={disabled}
        variant={variant === 'outline' ? 'outline' : undefined}
        className="h-11.5 w-full text-[15px] font-semibold"
      >
        {busy === 'create' ? 'Creating…' : 'Create new account'}
      </Button>
      {errorFor?.action === 'create' ? (
        <PasskeyTile
          label={errorFor.steer?.title ?? 'Couldn’t create account. Try again.'}
          lead={errorFor.steer?.lead}
          sentence={errorFor.steer?.sentence}
          raw={errorFor.message}
          terminal={errorFor.steer?.terminal}
          action={errorFor.steer?.action}
          noticeVisible={arrivalSource !== null}
        />
      ) : null}
    </>
  )

  return (
    <Card className="sl-card relative z-1 gap-5.5 px-6.5 pt-7 pb-5.5 text-center shadow-2xl">
      {/* Header lockup: centered wordmark over a full-width hairline, so the
          standalone page is identifiable on a tab-switch without page chrome. */}
      <div className="flex flex-col items-center gap-4">
        <MarketingLink to="/" aria-label="ZeroSignal home" className="text-foreground">
          <ZeroSignalWordmark className="h-7" />
        </MarketingLink>
        <div className="h-px w-full bg-border" />
      </div>

      {/* Above the actions, not under them: for a tagged in-app-browser
          arrival the browser itself is the problem, so saying so after a
          failed ceremony is one ceremony too late. Renders nothing for
          everyone else. */}
      {arrivalSource !== null ? (
        <InAppBrowserNotice
          source={arrivalSource}
          compact={errorFor !== null}
          onDismiss={onDismissNotice}
        />
      ) : null}

      {/* Primary action + its hint as one tight group: the hint hugs the
          button (11px) while the card's section gap (22px) supplies the looser
          rhythm to the separator. Any per-action error slots under the button. */}
      <div className="flex flex-col">
        {isReturning ? signInButton('primary') : createButton('primary')}
        {errorFor?.action === (isReturning ? 'login' : 'create') ? null : (
          <p className="mt-2.75 text-[13px] leading-normal text-muted-foreground">
            {isReturning
              ? 'Use your passkey to unlock an account on this device.'
              : `Sets up a passkey in ${suggestedPrfManagers()}. No email, no password.`}
          </p>
        )}
      </div>

      <div
        role="separator"
        aria-hidden="true"
        className="flex items-center gap-3 font-mono text-xs uppercase tracking-[0.12em] text-muted-foreground"
      >
        <span className="h-px flex-1 bg-border" />
        <span>{isReturning ? 'or' : 'already have one'}</span>
        <span className="h-px flex-1 bg-border" />
      </div>

      <div className="flex flex-col">
        {isReturning ? createButton('outline') : signInButton('outline')}
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-border pt-4">
        <WhyNoEmailDialog>
          <button
            type="button"
            className="group flex items-center gap-2 text-[13px] text-foreground transition-colors hover:text-foreground/70"
          >
            <span>Why no email?</span>
            <ArrowRight
              aria-hidden="true"
              className="size-4 text-primary transition-transform group-hover:translate-x-0.5"
            />
          </button>
        </WhyNoEmailDialog>

        <Link
          to="/recover"
          className="text-[13px] text-muted-foreground underline underline-offset-2 transition-colors hover:text-foreground"
        >
          Recover or migrate an account
        </Link>
      </div>

      {vaultErrorKind ? (
        <p className="text-xs text-destructive" role="alert">
          Vault error ({vaultErrorKind}). Reload to retry.
        </p>
      ) : null}
    </Card>
  )
}

// The "Why no email?" explainer, opened from the sign-in card. Spells out the
// passkey-not-account model in three numbered points, then a short
// supported-managers reassurance (the full PRF caveat stays on the card).
function WhyNoEmailDialog({ children }: { children: ReactNode }) {
  const points = [
    {
      title: 'A passkey, not a personal account',
      body: `Your device creates a passkey, unlocked by your face or fingerprint. No email, no password, no phone number. This is all you need to get started.`,
    },
    {
      title: 'Keys never leave your device',
      body: `Your passkey derives your wallet keys locally, in the browser. They're never sent anywhere, nothing to store, nothing to leak.`,
    },
    {
      title: 'The keys are your wallet',
      body: 'The same keys are a wallet only you control. It pays per request, no subscription, no card on file.',
    },
  ]

  return (
    <Dialog>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="sm:max-w-xl sm:p-7 lg:max-w-2xl">
        <DialogHeader className="gap-3">
          <p className="font-mono text-xs uppercase tracking-[0.18em] text-primary">
            Why no email?
          </p>
          <DialogTitle className="font-heading text-2xl leading-tight">
            No personal information, nothing to hand over.
          </DialogTitle>
          <p className="text-sm leading-relaxed text-muted-foreground">
            An email, a phone, a card, each one is a record of you. ZeroSignal requires none of
            them.
          </p>
        </DialogHeader>

        <ol className="flex flex-col gap-5">
          {points.map((point, i) => (
            <li
              key={point.title}
              className="flex flex-col gap-1 border-t border-border pt-4 first:border-t-0 first:pt-0"
            >
              <div className="flex items-baseline gap-3">
                <span className="font-mono text-xs text-primary">
                  {String(i + 1).padStart(2, '0')}
                </span>
                <span className="font-medium text-foreground">{point.title}</span>
              </div>
              <p className="pl-8 text-sm leading-relaxed text-muted-foreground">{point.body}</p>
            </li>
          ))}
        </ol>

        <p className="border-t border-border pt-4 text-xs leading-relaxed text-muted-foreground">
          Works with {suggestedPrfManagers()}.
        </p>

        <DocsLink
          topic="passkeys"
          data-testid="why-no-email-docs-link"
          className="self-start text-xs text-muted-foreground underline underline-offset-2 transition-colors hover:text-foreground"
        >
          Learn more about passkeys
        </DocsLink>
      </DialogContent>
    </Dialog>
  )
}
