import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { NoGrantsError } from '@txnlab/zerosignal'
import { Ban, KeyRound, LoaderCircle, ShieldCheck, CircleAlert } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { resolveAlgodConfig } from '../../algorand/algod'
import { useSession } from '../../auth/session-provider'
import { assertUserVerification } from '../../auth/webauthn'
import { getRail } from '../../rail/rail'
import { formatUsdDown, formatUsdExact, parseUsdAmount } from '../amount'
import {
  NO_GRANTS_COPY,
  QUOTE_FAILED_COPY,
  approve,
  deny,
  getApprovalState,
  subscribeApproval,
} from '../approve'
import { ConnectWrongNetworkError } from '../chain'
import {
  AccountChangedError,
  OTHER_OPERATORS,
  QuoteFailedError,
  ceilingOf,
  heldUsdc,
  priceFunding,
  readFundOffer,
  type FundOffer,
  type SnapshotRefusal,
} from '../fund'
import { fundChainDeps } from '../fund-chain'
import { approvedOperators } from '../grant-read'
import type { ConnectRequest } from '../handoff'
import { readOldAccountUsdc } from '../old-account'
import { withConnectLock } from '../op-lock'
import { AmountScale, AmountScaleLoading, amountScaleRange, askedMark } from './amount-scale'
import { CostCard, CostCardLoading, type CostCardCopy } from './cost-card'
import { setsUp } from './cost-summary'
import { OperatorPicker, useOperatorPick } from './operator-picker'
import { STAGE_NAME } from '../progress'
import { AppIdentity, Outcome, Shell } from './shell'

// The approval sheet: who is asking, how much it may spend, which operators it
// may pay, the most that can leave the user's account, and the one decision.
// Everything it shows is read from chain when it opens and again, under the
// account's lock, when Approve is pressed; approve() refuses if the second
// read costs more than the first.

// What the field starts at when the app names no amount.
const DEFAULT_TARGET_USDC = 1_000_000n

// How long after a failed approval the chain is read once more. The failure
// messages ask the user to wait a minute; the figures are fresh before then.
const FAILED_REREAD_MS = 30_000

type OfferState =
  { kind: 'loading' } | { kind: 'ready'; offer: FundOffer } | { kind: 'failed'; message: string }

// Why Approve is off, from the read alone. approve() has its own wording for
// the same refusals when they turn up at the second read.
const REFUSAL_NOTE: Record<SnapshotRefusal, string> = {
  'needs-algo': 'Your account needs more ALGO to set this app up.',
  'no-usdc': 'Add funds to your ZeroSignal account before connecting an app.',
  'over-max': 'That is more than your account can give this app.',
}

// The popup's sentences in the shared cost card: the ALGO is a setup deposit
// when the plan pays one, else only fees.
const SETUP_DEPOSIT_ASIDE =
  'ALGO is the network’s own coin. All of this but the network’s fees is locked while the app is connected. The app can’t spend it, and it comes back to you when you switch the app off.'
const COST_COPY: CostCardCopy = {
  algoRow: (price) =>
    setsUp(price)
      ? { term: 'Setup deposit', aside: SETUP_DEPOSIT_ASIDE }
      : { term: 'Network fees', aside: null },
  swapAside:
    'Your account doesn’t hold the ALGO for the deposit, so some USDC buys it first. The total allows for the rate moving.',
}

function offerFailure(err: unknown): string {
  if (err instanceof NoGrantsError) return NO_GRANTS_COPY
  if (err instanceof AccountChangedError) {
    return 'Your ZeroSignal account changed in another tab. Close this window and connect again.'
  }
  if (err instanceof ConnectWrongNetworkError) {
    return 'Your Algorand node setting points at another network. Change it in Settings, then try again.'
  }
  if (err instanceof QuoteFailedError) return QUOTE_FAILED_COPY
  return 'Could not read what this app already has.'
}

export function ApprovalCard({
  request,
  accountAddress,
  credentialId,
}: {
  request: ConnectRequest
  accountAddress: string
  credentialId: string | null
}) {
  const session = useSession()
  const phase = useSyncExternalStore(subscribeApproval, getApprovalState, getApprovalState)
  const client = session.client
  const sign = session.sign
  const rail = getRail(credentialId)
  const detailsId = useId()
  const [detailsOpen, setDetailsOpen] = useState(false)

  const fund = useMemo(
    () =>
      client
        ? fundChainDeps({
            origin: request.origin,
            mainAddress: accountAddress,
            credentialId,
            client,
            sign,
          })
        : null,
    [client, sign, request.origin, accountAddress, credentialId],
  )

  const [offer, setOffer] = useState<OfferState>({ kind: 'loading' })
  // null until the first read lands and the field is filled from it.
  const [amount, setAmount] = useState<string | null>(null)
  const loads = useRef(0)

  const load = useCallback(async () => {
    if (!fund || rail !== 'algorand') return
    const mine = ++loads.current
    setOffer({ kind: 'loading' })
    try {
      const read = await readFundOffer(fund)
      if (mine === loads.current) setOffer({ kind: 'ready', offer: read })
    } catch (err) {
      if (mine === loads.current) setOffer({ kind: 'failed', message: offerFailure(err) })
    }
  }, [fund, rail])

  useEffect(() => {
    void load()
  }, [load])

  // Again when an approval fails: by then the figures the user approved may no
  // longer be what an approval costs. Only on the way INTO the failure, so the
  // retry that follows is not reading alongside its own approval.
  const failed = phase.kind === 'error'
  const wasFailed = useRef(failed)
  useEffect(() => {
    if (failed && !wasFailed.current) void load()
    wasFailed.current = failed
  }, [failed, load])

  // And once more a little later. Only a swap the approval's watch could not
  // decide (no block readable for two minutes) can have landed unseen, and only
  // within the few rounds it was signed for; the other tab can then sell its
  // ALGO back once the lock is let go. The read above can come from a node
  // still behind on either. Dropped when the user retries, so it never reads
  // alongside an approval.
  useEffect(() => {
    if (!failed) return
    const t = window.setTimeout(() => void load(), FAILED_REREAD_MS)
    return () => window.clearTimeout(t)
  }, [failed, load])

  const network = resolveAlgodConfig().network
  const [oldUsdc, setOldUsdc] = useState(0n)
  useEffect(() => {
    if (!client || rail !== 'algorand') return
    let gone = false
    const { origin } = request
    void readOldAccountUsdc({
      client,
      credentialId,
      mainAddress: accountAddress,
      network,
      origin,
    }).then((usdc) => {
      if (!gone) setOldUsdc(usdc)
    })
    return () => {
      gone = true
    }
  }, [client, rail, credentialId, accountAddress, network, request])

  const ready = offer.kind === 'ready' ? offer.offer : null
  const connected = ready !== null && ready.snapshot.grant.held !== null
  const held = ready ? heldUsdc(ready.snapshot) : 0n
  // State, so it outlasts a re-read, whose loading would put the list away.
  const [approved, setApproved] = useState<bigint[] | null>(null)
  useEffect(() => {
    if (!ready) return
    const grant = ready.snapshot.grant.held
    setApproved(grant === null ? [] : approvedOperators(grant))
  }, [ready])
  const pick = useOperatorPick(approved, request.models)
  const pickOk = pick.status === 'ready' && pick.problem === null
  // The most the grant can be brought to. It is the account's limit, whatever
  // amount is in the field, so the ruler's end does not move under a drag.
  const max = useMemo(
    () =>
      ready
        ? priceFunding(ready.snapshot, ready.usdcPerAlgo, held, OTHER_OPERATORS).maxTargetUsdc
        : null,
    [ready, held],
  )
  const scale = useMemo(() => (max === null ? null : amountScaleRange(held, max)), [held, max])

  useEffect(() => {
    if (!ready || max === null || amount !== null) return
    const asked = request.cap ?? (held > 0n ? held : DEFAULT_TARGET_USDC)
    const within = asked < held ? held : asked > max ? max : asked
    // At the limit, the figure the hint shows: the limit to the micro-dollar
    // reads as noise, and rounded down it is still within it. Not when the
    // limit is what the grant holds: rounded down, that is less than it holds.
    setAmount(within === max && max > held ? formatUsdDown(max) : formatUsdExact(within))
  }, [ready, max, amount, held, request.cap])

  const typed = amount === null ? null : parseUsdAmount(amount)
  // The grant's balance can be raised here, never lowered: a target under what
  // it holds sends nothing.
  const target = typed === null ? null : typed < held ? held : typed
  const operators = useMemo(
    () => (pickOk ? [...pick.picked] : OTHER_OPERATORS),
    [pickOk, pick.picked],
  )
  const price =
    ready && target !== null
      ? priceFunding(ready.snapshot, ready.usdcPerAlgo, target, operators)
      : null

  const onApprove = useCallback(() => {
    if (!client || !fund || !price || target === null || !pickOk) return
    void approve({
      request,
      credentialId,
      accountAddress,
      network,
      rail,
      targetUsdc: target,
      operators,
      ceiling: ceilingOf(price),
      assertUserVerification,
      withLock: (fn) => withConnectLock(accountAddress, fn),
      fund,
      connectGrantSeed: (origin, grantId) => client.connectGrantSeed(origin, grantId),
    })
  }, [
    client,
    fund,
    price,
    target,
    operators,
    pickOk,
    request,
    credentialId,
    accountAddress,
    network,
    rail,
  ])

  if (rail !== 'algorand') {
    return (
      <Shell
        account={accountAddress}
        footer={
          <Button variant="outline" size="lg" className="w-full" onClick={() => deny(request)}>
            Cancel
          </Button>
        }
      >
        <Outcome icon={<Ban className="size-6" />} title="Can’t connect this app">
          <p className="text-foreground/85 mt-2.5 max-w-80 text-[15px] leading-5.5">
            This passkey pays on Solana. Apps can only connect to an account that pays on Algorand.
          </p>
        </Outcome>
      </Shell>
    )
  }

  const working = phase.kind === 'working'
  const refusal = price?.refusal ?? null
  // Zero ALGO too: an approval can pay only to refund requests no node answered.
  const sendsNothing = price !== null && price.plan.calls.length === 0 && price.algoFromMain === 0n
  // A new grant with no money in it is of no use to the app. One it already has
  // is: approving hands its key over again, whatever is left on it.
  const canApprove =
    !working &&
    price !== null &&
    refusal === null &&
    pickOk &&
    target !== null &&
    (connected || target > 0n)

  // An approval that failed is announced; what the read or the field says is
  // shown, not announced, or each keystroke past the limit would interrupt.
  const notes: { message: string; urgent: boolean }[] = []
  if (phase.kind === 'error') notes.push({ message: phase.message, urgent: true })
  // An account with nothing to give is refused nothing for a target of $0.00,
  // the only one there is.
  const why = refusal ?? (!connected && max === 0n ? 'no-usdc' : null)
  if (why !== null && !notes.some((n) => n.message === REFUSAL_NOTE[why])) {
    notes.push({ message: REFUSAL_NOTE[why], urgent: false })
  }
  if (amount !== null && typed === null) {
    notes.push({ message: 'Enter an amount in dollars.', urgent: false })
  }
  if (typed !== null && typed < held) {
    notes.push({
      message: `It already has $${formatUsdDown(held)}, and this can’t take any back. Switch the app off in Settings → App accounts to do that.`,
      urgent: false,
    })
  }

  const askedNote =
    request.cap !== null ? `The app asked for $${formatUsdExact(request.cap)}` : null
  // The amount is set large for seven characters, which fit the narrowest
  // sheet. Six decimals can be typed, so a longer one steps down and is never
  // cut off.
  const amountPending = amount === null && offer.kind === 'loading'
  const amountChars = (amount ?? '').length
  const amountSize =
    amountChars <= 7 ? 'text-[48px]' : amountChars <= 10 ? 'text-[36px]' : 'text-[28px]'

  return (
    <Shell
      account={accountAddress}
      footer={
        <div className="flex gap-2.5">
          <Button
            variant="outline"
            size="lg"
            className="flex-1"
            onClick={() => deny(request)}
            disabled={working}
          >
            Cancel
          </Button>
          {phase.kind === 'working' ? (
            <div
              role="progressbar"
              aria-label="Connecting"
              aria-valuemin={0}
              aria-valuemax={phase.of}
              aria-valuenow={phase.step}
              // A progressbar's children are not read out; this is.
              aria-valuetext={`${STAGE_NAME[phase.stage]}, step ${phase.step} of ${phase.of}`}
              className="bg-muted relative h-10 flex-1 overflow-hidden rounded-4xl"
            >
              <div
                className="bg-primary/75 absolute inset-y-0 left-0 transition-[width] duration-300"
                style={{ width: `${(phase.step / phase.of) * 100}%` }}
              />
              <span className="relative flex h-full items-center justify-center gap-2 font-medium">
                <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                {STAGE_NAME[phase.stage]} · {phase.step} of {phase.of}
              </span>
            </div>
          ) : (
            <Button size="lg" className="flex-1" onClick={onApprove} disabled={!canApprove}>
              Approve
            </Button>
          )}
        </div>
      }
    >
      <AppIdentity origin={request.origin} appName={request.appName}>
        {connected
          ? `It is already connected, with $${formatUsdDown(held)} left to spend.`
          : 'It wants to pay for AI requests from your balance.'}
      </AppIdentity>

      <div className="mt-5 flex flex-col items-center gap-1">
        <label htmlFor={`${detailsId}-amount`} className="text-muted-foreground text-[13px]">
          {held > 0n ? 'It can spend, after you approve' : 'Let it spend up to'}
        </label>
        <div className="flex items-start justify-center gap-0.75">
          <span
            aria-hidden="true"
            className="text-muted-foreground mt-2 text-[22px] leading-7 font-semibold"
          >
            $
          </span>
          <input
            id={`${detailsId}-amount`}
            // As wide as what is typed, so the "$" and the amount centre as
            // one; a fixed width leaves a short amount off to the left. Sized
            // to the text where the browser can; elsewhere a character count,
            // which a narrow "." leaves a few pixels wide.
            // Until the first read fills it, the empty field is its own
            // placeholder: a block where the amount will be, so the sheet
            // opens at the size it will have and not as a lone "$".
            className={`field-sizing-content h-13 w-[calc(var(--chars)*1ch+0.15ch)] max-w-full rounded-[10px] border-0 leading-13 font-bold tracking-[-0.035em] tabular-nums outline-none supports-[field-sizing:content]:w-auto disabled:opacity-60 ${amountSize} ${
              amountPending
                ? 'bg-muted min-w-[2.4ch] animate-pulse bg-clip-content py-2'
                : 'min-w-[1ch] bg-transparent p-0'
            }`}
            style={{ '--chars': Math.max((amount ?? '').length, 1) } as React.CSSProperties}
            inputMode="decimal"
            autoComplete="off"
            aria-label={
              held > 0n ? 'What it can spend after you approve, in dollars' : 'Amount, in dollars'
            }
            value={amount ?? ''}
            disabled={working || !ready}
            onChange={(e) => setAmount(e.target.value)}
          />
        </div>
      </div>

      {scale ? (
        <AmountScale
          range={scale}
          value={target}
          asked={max === null ? null : askedMark(request.cap, held, max)}
          label={held > 0n ? 'What it can spend after you approve' : 'Amount'}
          disabled={working}
          onChange={setAmount}
          className="mt-3.5"
        />
      ) : offer.kind === 'loading' ? (
        <AmountScaleLoading className="mt-3.5" />
      ) : null}

      {max !== null ? (
        <p
          className={`text-muted-foreground flex gap-3 text-[13px] leading-4.5 tabular-nums ${scale ? 'mt-2.5' : 'mt-2'} ${askedNote ? 'justify-between' : scale ? 'justify-end' : 'justify-center'}`}
        >
          {askedNote ? <span>{askedNote}</span> : null}
          <span>Up to ${formatUsdDown(max)}</span>
        </p>
      ) : offer.kind === 'loading' ? (
        // The captions' places as they will be: what the app asked is known
        // already, and the limit is a bar where "Up to" will sit.
        <p
          className={`text-muted-foreground mt-2.5 flex h-4.5 items-center gap-3 text-[13px] leading-4.5 tabular-nums ${askedNote ? 'justify-between' : 'justify-end'}`}
        >
          {askedNote ? <span>{askedNote}</span> : null}
          <span
            aria-hidden="true"
            className="bg-muted inline-block h-2.5 w-16 animate-pulse rounded-full"
          />
        </p>
      ) : null}

      {notes.map(({ message, urgent }) => (
        <ErrorLine key={message} urgent={urgent}>
          {message}
        </ErrorLine>
      ))}
      {offer.kind === 'failed' ? (
        <div className="mt-3.5 flex flex-col items-start gap-2">
          <ErrorLine urgent flush>
            {offer.message}
          </ErrorLine>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      ) : null}

      {offer.kind !== 'failed' ? (
        <section className="border-border mt-4.5 flex flex-col gap-3 rounded-[18px] border px-4 py-3.5">
          <div className="flex flex-col gap-0.5">
            <h2 id={`${detailsId}-operators`} className="text-[13.5px] font-semibold">
              It can only pay these operators
            </h2>
            <p className="text-muted-foreground text-[12.5px] leading-4.5">
              They run the AI models the app can use.
            </p>
          </div>
          <OperatorPicker
            pick={pick}
            models={request.models}
            disabled={working}
            headingId={`${detailsId}-operators`}
          />
        </section>
      ) : null}

      {offer.kind === 'loading' ? <CostCardLoading /> : null}

      {sendsNothing ? (
        <section
          aria-label="What leaves your account"
          className="border-border mt-4 flex flex-col gap-0.5 rounded-[18px] border px-4 py-3.5"
        >
          <span className="text-muted-foreground text-[12.5px]">Leaves your account, at most</span>
          <span className="text-[17px] leading-6 font-semibold tabular-nums">$0.00</span>
          <span className="text-muted-foreground text-[12.5px]">
            Nothing more will be sent
            {held > 0n ? ': it has what it needs.' : ', and it has nothing left to spend.'}
          </span>
        </section>
      ) : null}

      {price && !sendsNothing ? (
        <CostCard
          price={price}
          algoUsdPrice={ready?.snapshot.algoUsdPrice ?? null}
          copy={COST_COPY}
          open={detailsOpen}
          onToggle={() => setDetailsOpen((open) => !open)}
          detailsId={`${detailsId}-details`}
          className="mt-4"
        />
      ) : null}

      {oldUsdc > 0n && !working ? (
        <p className="text-muted-foreground mt-3 px-1 text-[13px] leading-4.5">
          This app also has ${formatUsdDown(oldUsdc)} in an account an earlier version gave it.
          Switch that off in Settings → App accounts to get the money back.
        </p>
      ) : null}

      {phase.kind === 'working' && phase.stage !== 'verifying' ? (
        <section role="status" className="bg-muted mt-2.5 flex gap-3 rounded-[18px] px-4 py-3.5">
          <KeyRound className="mt-px size-4.5 shrink-0" aria-hidden="true" />
          <div className="flex flex-col gap-1">
            <p className="text-[13.5px] font-semibold">Approved with your passkey</p>
            <p className="text-foreground/80 text-[13px]">
              Setting the money aside. Keep this window open: it closes by itself when it’s done.
            </p>
          </div>
        </section>
      ) : offer.kind !== 'failed' ? (
        <section aria-label="Before you approve" className="mt-3 flex gap-3 px-1">
          <ShieldCheck className="mt-px size-4.5 shrink-0" aria-hidden="true" />
          <div className="flex flex-col gap-1">
            <p className="text-[13.5px] font-semibold">The app can only spend it on AI requests.</p>
            <p className="text-foreground/80 text-[13px]">
              It can’t take the money out, send it elsewhere or reach your own account. It decides
              which requests to make, so set an amount you’re fine with it using up. You can switch
              it off at any time.
            </p>
          </div>
        </section>
      ) : null}
    </Shell>
  )
}

function ErrorLine({
  children,
  urgent,
  flush = false,
}: {
  children: string
  urgent: boolean
  flush?: boolean
}) {
  return (
    <p
      role={urgent ? 'alert' : undefined}
      className={`text-destructive flex gap-2 text-[13.5px] leading-4.75 ${flush ? '' : 'mt-3.5'}`}
    >
      <CircleAlert className="mt-px size-4 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  )
}
