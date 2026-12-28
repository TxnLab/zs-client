import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { Ban, Check, Info, KeyRound, X } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { useSession } from '../../auth/session-provider'
import { preloadSessionCrypto } from '../../auth/crypto-preload'
import { PasskeyTile } from '../../auth/passkey-tile'
import { passkeyFailureSteer, type PasskeyFailureSteer } from '../../auth/webauthn'
import { resolveAlgodConfig, type Network } from '../../algorand/algod'
import { getLogoutInFlight, subscribeLogout } from '../../auth/logout-transition'
import { formatAlgoCeil, formatUsdDown, formatUsdExact } from '../amount'
import {
  deny,
  getApprovalState,
  markVerifiedHere,
  subscribeApproval,
  type ApprovalState,
} from '../approve'
import {
  isFramed,
  parseConnectRequest,
  type ConnectRequest,
  type ConnectRequestRefusal,
} from '../handoff'
import { connectOriginAllowed, connectOriginPolicy } from '../origin-policy'
import { ApprovalCard } from './approval-card'
import { AppIdentity, Outcome, OutcomeFooter, Shell, hostOf } from './shell'

// The ZeroSignal Connect popup, served at `/connect` (../../routes/connect).
// An app on another origin opens it from a click; the user approves an amount
// and the operators it may pay, a spending grant is made and funded from the
// user's account, and the app gets the grant's token, posted back to
// `window.opener`. The passkey and the rootKey never leave zerosignal.ai: the
// page is first party, so it reaches the user's SharedWorker session, and at
// worst asks for one unlock.
//
// No parent route, so no app shell. It needs the session, which the root's
// SessionProvider supplies to every route.

type Refusal = ConnectRequestRefusal | 'origin-not-allowed'

// `origin` only for an origin the policy refused: the one refusal whose origin
// parsed, and so the only one with a domain worth showing.
type Parsed =
  | { ok: true; request: ConnectRequest }
  | { ok: false; refusal: Refusal; origin?: string; asked?: Network; network: Network }

// Captured once per page load, as the approval state is (../approve): the
// HydrationGate can remount the outlet.
let parsed: Parsed | null = null

function captureRequest(): Parsed {
  if (parsed === null) {
    const network = resolveAlgodConfig().network
    const result = parseConnectRequest(window.location.search, network)
    if (!result.ok) {
      parsed = { ...result, network }
    } else if (connectOriginAllowed(result.request.origin, connectOriginPolicy(), network)) {
      parsed = result
    } else {
      parsed = {
        ok: false,
        refusal: 'origin-not-allowed',
        origin: result.request.origin,
        network,
      }
    }
  }
  return parsed
}

export function resetConnectPageForTests(): void {
  parsed = null
}

const REFUSAL_COPY: Record<Exclude<Refusal, 'wrong-network'>, string> = {
  'outdated-app':
    'This app connects to ZeroSignal in an older way that is no longer supported. It needs an update from whoever makes it.',
  'unsupported-version':
    'This app asked for a version of ZeroSignal Connect this site does not speak.',
  'unsupported-rail': 'This app asked to pay on a network ZeroSignal Connect does not support yet.',
  'bad-origin':
    'This app did not say which site it is, or named one that is not served over HTTPS.',
  'bad-nonce': 'This request is missing its one-time code.',
  'bad-cap': 'This app asked for an amount this site could not read.',
  'bad-models': 'This app asked for AI models in a way this site could not read.',
  'origin-not-allowed': 'This app is not one that can connect to ZeroSignal yet.',
}

function refusalCopy(refused: Extract<Parsed, { ok: false }>): string {
  if (refused.refusal !== 'wrong-network') return REFUSAL_COPY[refused.refusal]
  return refused.asked
    ? `This app asked for ${refused.asked}, but this site is on ${refused.network}.`
    : `This app asked for a network this site is not on. This site is on ${refused.network}.`
}

export function ConnectPage() {
  const [request, setRequest] = useState<Parsed | null>(null)
  const [hasOpener, setHasOpener] = useState(true)
  const [framed, setFramed] = useState(false)

  useEffect(() => {
    setRequest(captureRequest())
    setHasOpener(window.opener != null)
    setFramed(isFramed())
  }, [])

  if (request === null) return null
  if (framed) {
    return (
      <DeadEnd>
        ZeroSignal Connect only runs in a window of its own, not inside another page.
      </DeadEnd>
    )
  }
  if (!request.ok) {
    return <DeadEnd origin={request.origin}>{refusalCopy(request)}</DeadEnd>
  }
  if (!hasOpener) {
    return (
      <DeadEnd title="Open this from the app">
        ZeroSignal Connect only works in the window an app opens. Go back to the app and choose
        Connect again.
      </DeadEnd>
    )
  }
  return <ConnectFlow request={request.request} />
}

function DeadEnd({
  title = 'Can’t connect this app',
  origin,
  children,
}: {
  title?: string
  origin?: string
  children: string
}) {
  return (
    <Shell footer={<OutcomeFooter closes={false} />}>
      <Outcome icon={<Ban className="size-6" />} title={title}>
        {origin ? (
          <p className="mt-3 text-[15px] leading-5.5 font-semibold wrap-anywhere">
            {hostOf(origin)}
          </p>
        ) : null}
        <p className="text-foreground/85 mt-2.5 max-w-80 text-[15px] leading-5.5">{children}</p>
      </Outcome>
    </Shell>
  )
}

function ConnectFlow({ request }: { request: ConnectRequest }) {
  const session = useSession()
  const logoutInFlight = useSyncExternalStore(subscribeLogout, getLogoutInFlight, getLogoutInFlight)
  const phase = useSyncExternalStore(subscribeApproval, getApprovalState, getApprovalState)
  // Before the session: Cancel on the signed-out screen ends it too.
  if (phase.kind === 'done') {
    return <Ended phase={phase} request={request} account={session.address} />
  }
  if (!session.ready) return null

  // Locked or signed out mid-approval (another tab can do either): the run
  // goes on, and Cancel could no longer stop it.
  const working = phase.kind === 'working'
  if (session.publicKey === null && !session.hasWarmRecord) {
    return <SignInHere request={request} working={working} />
  }
  if (session.publicKey === null && !logoutInFlight) {
    return <UnlockHere request={request} working={working} />
  }

  return session.address ? (
    <ApprovalCard
      request={request}
      accountAddress={session.address}
      credentialId={session.credentialId}
    />
  ) : null
}

// Signed out (no saved session on this device): sign in here rather than on
// /login, which always lands on /chat and would drop the request. Creating an
// account involves funding it, which a popup is the wrong place for, so that
// opens in a tab of its own; this window picks the session up from the shared
// worker once it exists.
function SignInHere({ request, working }: { request: ConnectRequest; working: boolean }) {
  const session = useSession()
  return (
    <BeforeSession
      request={request}
      working={working}
      verb="Sign in"
      heading="Sign in to connect an app"
      button="Continue with passkey"
      busyButton="Signing in…"
      failed="Sign-in didn’t finish. Try again."
      ceremony={session.coldStart}
      link={{ href: '/login', label: 'New to ZeroSignal? Create an account' }}
    />
  )
}

// Locked (a saved session, no key in the worker): the chat's lock panel would
// ask for the passkey before saying what wants it. Which account this is is
// unknown until the unlock, so the balance and the amount picker wait for it;
// what the app asks for does not.
function UnlockHere({ request, working }: { request: ConnectRequest; working: boolean }) {
  const session = useSession()
  return (
    <BeforeSession
      request={request}
      working={working}
      verb="Unlock"
      heading="Unlock to review this request"
      button="Unlock with passkey"
      busyButton="Unlocking…"
      failed="Unlock didn’t finish. Try again."
      ceremony={session.warmStart}
      link={{ href: '/recover', label: 'Lost your passkey? Recover your account' }}
    />
  )
}

function BeforeSession({
  request,
  working,
  verb,
  heading,
  button,
  busyButton,
  failed,
  ceremony,
  link,
}: {
  request: ConnectRequest
  /** Approve was pressed and its run has not ended. */
  working: boolean
  verb: 'Sign in' | 'Unlock'
  heading: string
  button: string
  busyButton: string
  failed: string
  ceremony: () => Promise<{ address: string }>
  link: { href: string; label: string }
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ detail: string; steer: PasskeyFailureSteer | null } | null>(
    null,
  )

  // The ceremony must start inside the click: on WKWebView-hosted browsers a
  // chunk fetch before navigator.credentials.get() costs it the user gesture.
  useEffect(() => {
    preloadSessionCrypto()
  }, [])

  const onPasskey = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const { address } = await ceremony()
      markVerifiedHere(address)
    } catch (err) {
      setError({ detail: String(err), steer: passkeyFailureSteer(err) })
      setBusy(false)
    }
  }, [ceremony])

  const asked = request.cap !== null ? <>It asks for ${formatUsdExact(request.cap)}. </> : null

  return (
    <Shell
      footer={
        <div className="flex flex-col items-center gap-3.5">
          <div className="flex w-full gap-2.5">
            {!working ? (
              <Button
                variant="outline"
                size="lg"
                className="flex-1"
                onClick={() => deny(request)}
                disabled={busy}
              >
                Cancel
              </Button>
            ) : null}
            {/* Focused, so Enter starts the ceremony; `focus:` because
                Chrome's :focus-visible skips a button focused on load. */}
            <Button
              size="lg"
              className="focus:border-ring focus:ring-ring/50 flex-1 focus:ring-[3px]"
              onClick={() => void onPasskey()}
              disabled={busy}
              autoFocus
            >
              {busy ? busyButton : button}
            </Button>
          </div>
          <a
            href={link.href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-muted-foreground text-[13px] underline underline-offset-4"
          >
            {link.label}
          </a>
        </div>
      }
    >
      <AppIdentity origin={request.origin} appName={request.appName}>
        It wants to pay for AI requests from your balance.
      </AppIdentity>
      <section className="border-border mt-7 flex gap-3 rounded-[18px] border p-4">
        <KeyRound className="text-muted-foreground mt-px size-4.5 shrink-0" aria-hidden="true" />
        <div className="flex flex-col gap-1">
          <h2 className="text-[15px] leading-5 font-semibold">
            {working ? `${verb} to see how it’s going` : heading}
          </h2>
          <p className="text-muted-foreground text-[13px]">
            {working ? (
              'Your approval is still running.'
            ) : (
              <>
                {asked}You choose the amount after you {verb.toLowerCase()}. Nothing is sent until
                you approve.
              </>
            )}
          </p>
        </div>
      </section>
      {error ? (
        <div className="mt-4">
          <PasskeyTile
            label={error.steer?.title ?? failed}
            lead={error.steer?.lead}
            sentence={error.steer?.sentence}
            raw={error.detail}
            terminal={error.steer?.terminal}
            action={error.steer?.action}
          />
        </div>
      ) : null}
    </Shell>
  )
}

type Done = Extract<ApprovalState, { kind: 'done' }>

// How it ended. Connected, and a cancel that sent nothing, close the window
// by themselves: there is nothing left to read. A cancel after money was set
// aside does not: it says how to finish or get the money back, and the window
// waits for the user.
function Ended({
  phase,
  request,
  account,
}: {
  phase: Done
  request: ConnectRequest
  account: string | null
}) {
  const sent = phase.status === 'denied' ? phase.sent : null
  const closes = sent === null

  useEffect(() => {
    if (!closes) return
    // Long enough to read; the app already has the reply.
    const t = window.setTimeout(() => window.close(), 1200)
    return () => window.clearTimeout(t)
  }, [closes])

  const host = <strong className="text-foreground font-semibold">{hostOf(request.origin)}</strong>

  if (phase.status === 'approved') {
    return (
      <Shell account={account} footer={<OutcomeFooter closes />}>
        <Outcome icon={<Check className="size-6.5" />} accent title="Connected">
          <p className="mt-2 max-w-80 text-[15px] leading-5.5">
            {host} can now spend up to ${formatUsdDown(phase.usdc)} on AI requests.
          </p>
          <p className="text-muted-foreground mt-3 max-w-75 text-[13px]">
            You can see it, or switch it off, in Settings → App accounts.
          </p>
        </Outcome>
      </Shell>
    )
  }

  if (sent === null) {
    return (
      <Shell account={account} footer={<OutcomeFooter closes />}>
        <Outcome icon={<X className="size-6.5" />} title="Not connected">
          <p className="text-foreground/85 mt-2 max-w-80 text-[15px] leading-5.5">
            {phase.told ? <>{host} has been told you cancelled. </> : null}
            {phase.status === 'denied' && phase.spent
              ? 'Nothing was set aside for it.'
              : 'Nothing left your account.'}
          </p>
        </Outcome>
      </Shell>
    )
  }

  const amounts = sent === 'unknown' ? null : sentAmounts(sent)
  return (
    <Shell account={account} footer={<OutcomeFooter closes={false} />}>
      <Outcome icon={<Info className="size-6.5" />} title="Not connected">
        <p className="text-foreground/85 mt-2 max-w-82.5 text-[15px] leading-5.5">
          {amounts === null ? (
            // A group was sent and nothing has said whether it landed.
            phase.told ? (
              <>
                {host} has been told you cancelled, but the payment that sets money aside for it may
                still go through.
              </>
            ) : (
              <>The payment that sets money aside for {host} may still go through.</>
            )
          ) : phase.told ? (
            <>
              {host} has been told you cancelled, but {amounts} had already been set aside for it.
            </>
          ) : (
            <>
              {amounts} had already been set aside for {host}.
            </>
          )}
        </p>
        <section className="border-border mt-5 flex w-full flex-col gap-2.5 rounded-[18px] border px-4 py-3.5 text-left text-[13.5px] leading-4.75">
          <p>
            <strong className="font-semibold">To finish,</strong>{' '}
            <span className="text-muted-foreground">
              connect from the app again. Nothing more is sent for the setup.
            </span>
          </p>
          <p>
            <strong className="font-semibold">To get it back,</strong>{' '}
            <span className="text-muted-foreground">
              switch the app off in Settings → App accounts. All of it comes back to you, less the
              network’s fees.
            </span>
          </p>
        </section>
      </Outcome>
    </Shell>
  )
}

function sentAmounts(sent: { usdc: bigint; algo: bigint }): string {
  const algo = `${formatAlgoCeil(sent.algo)} ALGO`
  if (sent.usdc === 0n) return algo
  const usdc = `$${formatUsdExact(sent.usdc)}`
  return sent.algo === 0n ? usdc : `${usdc} and ${algo}`
}
