// Settings → App accounts' New grant: a named amount a CI job or another agent
// of the user's can spend, made and funded in one group, then its secret.
//
// The figures are read through the run's own deps (../agent-fund), and the
// ceiling handed to the run is exactly what the card below rendered. The run is
// module state (../grant-runs), so closing this keeps it going; the secret is
// only ever this dialog's, and is asked for again in Secrets.

import { useCallback, useEffect, useId, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { CONNECT_TICKET_SLOTS } from '@txnlab/zerosignal/connect'

import { assertUserVerification } from '../../auth/webauthn'
import { agentCreateDeps } from '../agent-fund'
import { cleanGrantName, MAX_GRANT_NAME } from '../agent-names'
import { createDepositAside, createPriceNote, createReadFailure } from '../agent-row-copy'
import { parseUsdAmount } from '../amount'
import { OTHER_OPERATORS, type FundOffer, ceilingOf, priceFunding, readFundOffer } from '../fund'
import { NO_LIMIT } from '../grant-plan'
import { type GrantProgress, type StartAgentCreateArgs, startAgentCreate } from '../grant-runs'
import { NOT_AN_AMOUNT, TOP_UP_SWAP_ASIDE, topUpLimit } from '../top-up-copy'
import { CostCard, CostCardLoading } from './cost-card'
import {
  ErrorLine,
  type ExpiryChoice,
  ExpiryField,
  Field,
  MAX_SLOTS,
  SlotsField,
  UsdField,
  expiryOf,
  limitOf,
  slotsOf,
} from './grant-fields'
import { OperatorPicker, useOperatorPick } from './operator-picker'
import { SecretPanel } from './secret-panel'

/** The session a grant is made with, as New grant was pressed. */
export type NewGrantSession = Pick<StartAgentCreateArgs, 'mainAddress' | 'client' | 'sign'> & {
  credentialId: string
}

export interface NewGrantDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  session: NewGrantSession | null
  /** The run that makes a grant, whoever started it. */
  progress: GrantProgress
  /** A run on another grant of the account's is under way. */
  busy: boolean
  onSettled: () => void
}

export function NewGrantDialog({ open, onOpenChange, session, ...rest }: NewGrantDialogProps) {
  return (
    <Dialog open={open && session !== null} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-115"
        data-testid="new-grant-dialog"
      >
        {/* Mounted afresh on each open: an empty form, and no secret of an earlier one. */}
        {open && session ? (
          <NewGrantBody session={session} onClose={() => onOpenChange(false)} {...rest} />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

type OfferState =
  | { kind: 'loading' }
  | { kind: 'ready'; offer: FundOffer }
  | { kind: 'failed'; message: string; retry: boolean }

function NewGrantBody({
  session,
  progress,
  busy,
  onSettled,
  onClose,
}: Omit<NewGrantDialogProps, 'open' | 'onOpenChange' | 'session'> & {
  session: NewGrantSession
  onClose: () => void
}) {
  const id = useId()
  // The session as it was when the dialog opened, for the read and the run
  // both: the ceiling is that account's.
  const [opened] = useState(session)
  const [name, setName] = useState('')
  const [amount, setAmount] = useState('')
  const [expiry, setExpiry] = useState<ExpiryChoice>('30')
  const [daily, setDaily] = useState('')
  const [slotsText, setSlotsText] = useState(String(CONNECT_TICKET_SLOTS))
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [offer, setOffer] = useState<OfferState>({ kind: 'loading' })
  // This dialog's own run, by the progress it started from: a result left by an
  // earlier one is not this one's.
  const [submitted, setSubmitted] = useState(false)
  const [made, setMade] = useState<string | null>(null)
  const pick = useOperatorPick(NONE_APPROVED)

  // A read answers late. Only the newest may land, and none after the dialog
  // has closed.
  const loads = useRef(0)
  const load = useCallback(async () => {
    const mine = ++loads.current
    setOffer({ kind: 'loading' })
    try {
      const deps = agentCreateDeps({
        ...opened,
        name: '',
        // For the most a grant can take, so the router's rate is here if any
        // number of requests typed below needs a conversion.
        setup: { expiresAt: NO_LIMIT, dailyLimit: NO_LIMIT, slots: BigInt(MAX_SLOTS) },
      })
      const read = await readFundOffer(deps)
      if (mine === loads.current) setOffer({ kind: 'ready', offer: read })
    } catch (err) {
      if (mine === loads.current) setOffer({ kind: 'failed', ...createReadFailure(err) })
    }
  }, [opened])
  useEffect(() => {
    void load()
    return () => {
      loads.current++
    }
  }, [load])

  const working = submitted && progress.kind === 'working'
  const failure = submitted && progress.kind === 'failed' ? progress : null
  // What it read is from before the run that failed, and a conversion may have
  // changed the account since.
  const failedNow = failure !== null
  useEffect(() => {
    if (failedNow) void load()
  }, [failedNow, load])

  const cleanName = cleanGrantName(name)
  const typed = amount.trim() === '' ? null : parseUsdAmount(amount)
  const usdc = typed !== null && typed > 0n ? typed : null
  const dailyLimit = limitOf(daily)
  const slots = slotsOf(slotsText)
  const operators = pick.status === 'ready' && pick.problem === null ? [...pick.picked] : null
  const ready = offer.kind === 'ready' ? offer.offer : null
  const priced = (target: bigint) =>
    ready && slots !== null
      ? priceFunding(
          { ...ready.snapshot, setup: { expiresAt: NO_LIMIT, dailyLimit: NO_LIMIT, slots } },
          ready.usdcPerAlgo,
          target,
          operators ?? OTHER_OPERATORS,
        )
      : null
  const limit = priced(1n)?.maxTargetUsdc ?? null
  const price = usdc !== null ? priced(usdc) : null

  let note: string | null = null
  if (amount.trim() !== '' && typed === null) note = NOT_AN_AMOUNT
  else if (price?.refusal) note = createPriceNote(price.refusal)

  const canCreate =
    cleanName !== '' &&
    price !== null &&
    price.refusal === null &&
    dailyLimit !== null &&
    operators !== null &&
    !working &&
    !busy &&
    failure?.retryable !== false

  const create = () => {
    if (!canCreate || usdc === null || dailyLimit === null || slots === null) return
    setSubmitted(true)
    startAgentCreate({
      ...opened,
      name: cleanName,
      setup: { expiresAt: expiryOf(expiry, NO_LIMIT, Date.now()), dailyLimit, slots },
      usdc,
      operators,
      // The figures the card below the fields rendered, and no others.
      ceiling: ceilingOf(price),
      verify: () => assertUserVerification(opened.credentialId),
      onSecret: ({ token }) => setMade(token),
      onSettled,
    })
  }

  if (submitted && (made !== null || progress.kind === 'finished')) {
    return (
      <>
        <DialogHeader>
          <DialogTitle className="break-all">{cleanName} is ready</DialogTitle>
          <DialogDescription>
            {made === null
              ? 'Its secret couldn’t be shown here. Open Secrets on the grant to see it.'
              : 'This is its secret. You can see it again later, under Secrets.'}
          </DialogDescription>
        </DialogHeader>
        {made !== null ? <SecretPanel token={made} label={`Secret of ${cleanName}`} /> : null}
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </>
    )
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>New grant</DialogTitle>
        <DialogDescription>
          Money set aside for a CI job, a server or another agent. Its secret can spend that and
          nothing else.
        </DialogDescription>
      </DialogHeader>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          create()
        }}
      >
        <fieldset disabled={working} className="flex min-w-0 flex-col gap-4">
          <Field id={`${id}-name`} label="Name" hint="Only you can see it.">
            <Input
              id={`${id}-name`}
              autoComplete="off"
              maxLength={MAX_GRANT_NAME}
              placeholder="Nightly CI"
              aria-describedby={`${id}-name-hint`}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <UsdField
            id={`${id}-amount`}
            label="Amount"
            hint={limit === null ? 'Up to what your account can spare' : topUpLimit(limit)}
            value={amount}
            onChange={setAmount}
            invalid={note !== null}
          />
          <div className="flex flex-wrap gap-4">
            <ExpiryField id={`${id}-expiry`} label="Ends" value={expiry} onChange={setExpiry} />
            <UsdField
              id={`${id}-daily`}
              label="Daily limit"
              value={daily}
              onChange={setDaily}
              invalid={dailyLimit === null}
              placeholder="None"
            />
          </div>
          <SlotsField
            id={`${id}-slots`}
            hint={
              slots === null
                ? `A whole number from 1 to ${MAX_SLOTS}.`
                : 'How many can be running at the same time. Each takes some of the deposit.'
            }
            value={slotsText}
            onChange={setSlotsText}
            invalid={slots === null}
          />
          <div className="flex flex-col gap-2">
            <h3 id={`${id}-operators`} className="text-sm leading-none font-medium">
              Operators it can pay
            </h3>
            <OperatorPicker pick={pick} disabled={working} headingId={`${id}-operators`} />
          </div>
        </fieldset>
        {/* Shown, not announced: each keystroke past the limit would interrupt. */}
        {note ? <ErrorLine urgent={false}>{note}</ErrorLine> : null}
        {offer.kind === 'loading' ? <CostCardLoading /> : null}
        {offer.kind === 'failed' ? (
          <div className="flex flex-col items-start gap-2">
            <ErrorLine urgent>{offer.message}</ErrorLine>
            {offer.retry ? (
              <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
                Try again
              </Button>
            ) : null}
          </div>
        ) : null}
        {ready && price ? (
          <CostCard
            price={price}
            algoUsdPrice={ready.snapshot.algoUsdPrice}
            copy={{
              subject: 'grant',
              algoRow: () => ({
                term: 'Setup deposit',
                aside: createDepositAside(slots ?? 1n),
              }),
              swapAside: TOP_UP_SWAP_ASIDE,
            }}
            open={detailsOpen}
            onToggle={() => setDetailsOpen((o) => !o)}
            detailsId={`${id}-details`}
          />
        ) : null}
        {failure ? <ErrorLine urgent>{failure.message}</ErrorLine> : null}
        <DialogFooter>
          {working ? (
            <p role="status" className="text-muted-foreground mr-auto self-center text-[12.5px]">
              {progress.label}
            </p>
          ) : null}
          <Button type="button" variant="outline" onClick={onClose}>
            {working || failure?.retryable === false ? 'Close' : 'Cancel'}
          </Button>
          <Button type="submit" disabled={!canCreate}>
            Create grant
          </Button>
        </DialogFooter>
      </form>
    </>
  )
}

// One array, or the pick would start over on every render.
const NONE_APPROVED: readonly bigint[] = []
