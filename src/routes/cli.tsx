import { createFileRoute } from '@tanstack/react-router'
import { useCallback, useEffect, useState } from 'react'
import { Check, Copy, Lock, ShieldCheck, TerminalSquare } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { useSession } from '../auth/session-provider'
import {
  assertUserVerification,
  passkeyFailureSteer,
  type PasskeyFailureSteer,
} from '../auth/webauthn'
import { PasskeyTile } from '../auth/passkey-tile'
import { usePayer } from '../rail/payer'
import { railLabel } from '../rail/rail-choice'

// `/cli` — the browser end of the `zs-proxy wallet login` handoff. A local CLI
// opens this page (https://<client>/cli?port=<loopback>&state=<nonce>); the user
// approves with their passkey, and the 24-word recovery phrase is delivered back
// to the CLI over a one-shot loopback listener via a top-level navigation whose
// URL *fragment* carries the phrase. The fragment never leaves the browser /
// loopback, so the phrase never transits a remote server — consistent with the
// recovery-export privacy posture (see recovery-section.tsx).
//
// Cross-repo contract (proxy `internal/cli/wallet_login.go`): the fragment is
// NOT sent in the HTTP request line, so the CLI's `/cb` page must read it
// client-side. That page reads `location.hash`, immediately strips it from the
// address bar + history (`history.replaceState`) so the phrase doesn't linger,
// then POSTs it same-origin to a loopback `/deliver` (state-nonce-checked). Net:
// the phrase lands in neither a server log nor browser history. Keep the two
// sides in lockstep — the fragment layout here (`#state=…&phrase=…`) is what
// that page parses.
//
// Deliberately NO `beforeLoad` auth redirect (unlike /chat): bouncing an
// un-authed user to `/` would drop the `port`/`state` handoff params and break
// the flow. Auth (sign-in / unlock) is handled in-component instead, so we never
// navigate away from this URL until the handoff completes.
export const Route = createFileRoute('/cli')({
  validateSearch: (search: Record<string, unknown>): CliSearch => {
    const port = Number(search.port)
    return {
      port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 0,
      state: typeof search.state === 'string' ? search.state : '',
    }
  },
  component: CliConnectPage,
  head: () => ({ meta: [{ title: 'ZeroSignal — Connect CLI' }] }),
})

interface CliSearch {
  port: number
  state: string
}

function CliConnectPage() {
  const session = useSession()
  const payerRail = usePayer().rail
  const { port, state } = Route.useSearch()

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{
    label: string
    steer: PasskeyFailureSteer | null
    detail: string
  } | null>(null)
  // "Handing off" once the top-level nav has been kicked off. The browser
  // normally replaces this page immediately; if it lingers, the redirect was
  // blocked and the manual fallback below is the escape hatch.
  const [handedOff, setHandedOff] = useState(false)
  // Manual fallback: the phrase revealed for copy → paste into `wallet import`.
  // Only populated if the user opens the escape hatch; cleared on unmount.
  const [manualPhrase, setManualPhrase] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  // Never let the phrase linger in the React tree after the user leaves.
  useEffect(() => {
    return () => {
      setManualPhrase(null)
      setCopied(false)
    }
  }, [])

  const paramsValid = port > 0 && state.length > 0
  const authenticated = session.ready && session.publicKey !== null

  // Sign in / unlock in place (no navigation, so the handoff params survive).
  // Mirrors the home page's onLogin: warm record → unlock, else cold start.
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

  // Approve: verify with the passkey, export the phrase, and hand it to the CLI
  // over a top-level navigation to the loopback listener. The phrase lives only
  // in a local const and the URL fragment — never in React state, never logged.
  const onApprove = useCallback(async () => {
    if (!session.client || !paramsValid) return
    setBusy(true)
    setError(null)
    try {
      try {
        await assertUserVerification()
      } catch (err) {
        // Keep the rejection: assertUserVerification() throws a tagged
        // PasskeyCeremonyError, and an in-app browser fails verify exactly as it
        // fails the other ceremonies. Swallowing it left the one diagnosable
        // line off the screen.
        const steer = passkeyFailureSteer(err)
        setError({
          label: steer?.title ?? 'Verification needed to share your wallet with the CLI.',
          steer,
          detail: String(err),
        })
        return
      }
      const phrase = await session.client.exportPhrase()
      const url = `http://127.0.0.1:${port}/cb#state=${encodeURIComponent(
        state,
      )}&phrase=${encodeURIComponent(phrase)}`
      // Navigate first, then flip handedOff. assign() throws here only if the
      // navigation is rejected outright — in which case the catch below shows
      // the error and we must NOT also paint the "handing off" success notice.
      // A silently-blocked redirect (no throw, page lingers) still flips
      // handedOff, so the manual fallback appears.
      window.location.assign(url)
      setHandedOff(true)
    } catch (err) {
      const steer = passkeyFailureSteer(err)
      setError({
        label: steer?.title ?? 'Could not share your wallet with the CLI. Try again.',
        steer,
        detail: String(err),
      })
    } finally {
      setBusy(false)
    }
  }, [session.client, paramsValid, port, state])

  // Escape hatch if the top-level redirect is blocked: reveal the phrase for a
  // manual copy → `zs-proxy wallet import`. A second passkey check gates it.
  const onRevealManual = useCallback(async () => {
    if (!session.client) return
    setBusy(true)
    setError(null)
    try {
      try {
        await assertUserVerification()
      } catch (err) {
        const steer = passkeyFailureSteer(err)
        setError({
          label: steer?.title ?? 'Verification needed to reveal your recovery phrase.',
          steer,
          detail: String(err),
        })
        return
      }
      setManualPhrase(await session.client.exportPhrase())
    } catch (err) {
      const steer = passkeyFailureSteer(err)
      setError({
        label: steer?.title ?? 'Could not export the recovery phrase. Try again.',
        steer,
        detail: String(err),
      })
    } finally {
      setBusy(false)
    }
  }, [session.client])

  const onCopy = useCallback(async () => {
    if (!manualPhrase) return
    try {
      await navigator.clipboard.writeText(manualPhrase)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard may be unavailable — the phrase is on-screen for manual copy.
    }
  }, [manualPhrase])

  return (
    <main className="flex min-h-svh items-center justify-center px-4 py-12 text-foreground">
      <section aria-labelledby="cli-heading" className="w-full max-w-md">
        <Card>
          <CardContent className="flex flex-col gap-5">
            <div className="flex items-center gap-2">
              <TerminalSquare className="size-5 shrink-0 text-primary" aria-hidden="true" />
              <h1 id="cli-heading" className="text-lg font-semibold">
                Connect the zs-proxy CLI
              </h1>
            </div>

            {!paramsValid ? (
              <Notice tone="error">
                This page was opened without valid handoff parameters. Re-run{' '}
                <code className="font-mono">zs-proxy wallet login</code> in your terminal.
              </Notice>
            ) : !session.ready ? (
              <p className="text-sm text-muted-foreground">Loading your session…</p>
            ) : !authenticated ? (
              // Signed out / locked: unlock in place. We stay on /cli so the
              // port + state params are preserved for the handoff below.
              <div className="flex flex-col gap-4">
                <p className="text-sm leading-relaxed text-muted-foreground">
                  Sign in with your passkey first, then you can connect your CLI.
                </p>
                <Button
                  type="button"
                  onClick={() => void onSignIn()}
                  disabled={busy}
                  className="w-full"
                >
                  <Lock data-icon="inline-start" aria-hidden="true" />
                  {busy ? 'Unlocking…' : 'Sign in with passkey'}
                </Button>
              </div>
            ) : handedOff ? (
              <div className="flex flex-col gap-4">
                <Notice tone="ok">
                  Handing your wallet off to zs-proxy… You can close this tab once your terminal
                  confirms.
                </Notice>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Tab didn’t change? Your browser may have blocked the redirect. Use the manual
                  option below.
                </p>
                <ManualFallback
                  phrase={manualPhrase}
                  copied={copied}
                  busy={busy}
                  onReveal={() => void onRevealManual()}
                  onCopy={() => void onCopy()}
                />
              </div>
            ) : (
              // Consent screen.
              <div className="flex flex-col gap-4">
                <p className="text-sm leading-relaxed text-muted-foreground">
                  <span className="font-mono text-foreground">zs-proxy</span> — a command-line tool
                  on this machine — is asking for your recovery phrase so it can sign payments as
                  the <span className="font-medium text-foreground">same account</span>. Approve
                  only if you started this from your own terminal.
                </p>

                <div className="rounded-xl border border-(--zs-line) bg-muted/30 px-4 py-3">
                  <p className="text-[11px] uppercase tracking-wide text-muted-foreground">
                    This account
                  </p>
                  {/* The phrase restores both accounts, and the CLI confirms the
                      one for the network it was started with, so a passkey on
                      Solana is shown both. */}
                  {payerRail === 'solana' ? (
                    <dl className="mt-1 flex flex-col gap-1.5" data-testid="cli-accounts">
                      {(
                        [
                          ['solana', session.solanaAddress],
                          ['algorand', session.address],
                        ] as const
                      ).map(([rail, addr]) => (
                        <div key={rail}>
                          <dt className="text-[11px] text-muted-foreground">{railLabel(rail)}</dt>
                          <dd className="font-mono text-[13px] break-all tabular-nums text-foreground">
                            {addr ?? '—'}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  ) : (
                    <p
                      className="mt-1 font-mono text-[13px] break-all tabular-nums text-foreground"
                      data-testid="cli-account"
                    >
                      {session.address ?? '—'}
                    </p>
                  )}
                </div>

                <div className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
                  <ShieldCheck
                    className="mt-0.5 size-4 shrink-0 text-(--zs-accent-soft)"
                    aria-hidden="true"
                  />
                  <span>
                    Your phrase travels only between this browser and the CLI on this computer — it
                    never touches a server.
                  </span>
                </div>

                <Button
                  type="button"
                  onClick={() => void onApprove()}
                  disabled={busy || !session.client}
                  className="w-full"
                >
                  {busy ? 'Connecting…' : 'Approve & connect — requires your passkey'}
                </Button>

                <details className="text-xs text-muted-foreground">
                  <summary className="cursor-pointer select-none hover:text-foreground">
                    Browser didn’t redirect? Copy the phrase instead
                  </summary>
                  <div className="mt-3">
                    <ManualFallback
                      phrase={manualPhrase}
                      copied={copied}
                      busy={busy}
                      onReveal={() => void onRevealManual()}
                      onCopy={() => void onCopy()}
                    />
                  </div>
                </details>
              </div>
            )}

            {error ? (
              <PasskeyTile
                label={error.label}
                lead={error.steer?.lead}
                sentence={error.steer?.sentence}
                raw={error.detail}
                terminal={error.steer?.terminal}
                action={error.steer?.action}
              />
            ) : null}
          </CardContent>
        </Card>
      </section>
    </main>
  )
}

// ManualFallback degrades to today's manual flow: reveal the 24 words for copy,
// then paste them into `zs-proxy wallet import`. Held in memory only while shown.
function ManualFallback({
  phrase,
  copied,
  busy,
  onReveal,
  onCopy,
}: {
  phrase: string | null
  copied: boolean
  busy: boolean
  onReveal: () => void
  onCopy: () => void
}) {
  if (phrase === null) {
    return (
      <Button type="button" variant="outline" size="sm" onClick={onReveal} disabled={busy}>
        Reveal phrase — requires your passkey
      </Button>
    )
  }
  const words = phrase.split(/\s+/)
  return (
    <div className="flex flex-col gap-2">
      <ol className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-xl border border-(--zs-line-2) bg-muted/30 px-3 py-3 text-[13px] sm:grid-cols-3">
        {words.map((word, i) => (
          <li key={i} className="flex items-baseline gap-2 select-text">
            <span className="min-w-[18px] shrink-0 text-right text-[11px] text-muted-foreground tabular-nums">
              {i + 1}.
            </span>
            <span className="text-foreground">{word}</span>
          </li>
        ))}
      </ol>
      <div className="flex items-center justify-between gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onCopy}>
          {copied ? <Check /> : <Copy />}
          <span>{copied ? 'Copied' : 'Copy phrase'}</span>
        </Button>
        <span className="text-[11px] text-muted-foreground">
          Then run <code className="font-mono">zs-proxy wallet import</code>
        </span>
      </div>
    </div>
  )
}

function Notice({ tone, children }: { tone: 'ok' | 'error'; children: React.ReactNode }) {
  const color = tone === 'ok' ? 'text-(--zs-accent-soft)' : 'text-destructive'
  return <p className={`text-sm leading-relaxed ${color}`}>{children}</p>
}
