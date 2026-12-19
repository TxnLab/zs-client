// Settings → App accounts' Top up: how much to add to an app's account, the
// most that can leave the user's account for it, and the one decision. On
// Top up it closes, and the row shows the run (../top-up-store).
//
// A Dialog, not an AlertDialog: it has a field. No passkey prompt: a top-up
// hands nothing out, and sends a shown, capped amount to an account the user
// already chose to fund. So nothing here reaches the popup's approve or
// handoff.
//
// The figures are read through the run's own pinned deps (topUpFundDeps), so
// what is priced here is what the run will check, and the ceiling handed to
// the run is exactly what the card below rendered.

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { CircleAlert, TriangleAlert } from 'lucide-react'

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
import { Label } from '@/components/ui/label'

import { parseUsdAmount } from '../amount'
import { ConnectWrongNetworkError } from '../chain'
import {
  AccountChangedError,
  PinnedCardError,
  QuoteFailedError,
  priceFunding,
  readFundOffer,
  type FundCeiling,
  type FundOffer,
} from '../fund'
import { GenerationWalkError } from '../generation'
import {
  ACCOUNT_CHANGED_COPY,
  ADD_LABEL,
  NOT_AN_AMOUNT,
  QUOTE_FAILED_COPY,
  READ_FAILED_COPY,
  TOP_UP_CAUTION,
  TOP_UP_LABEL,
  TOP_UP_SWAP_ASIDE,
  WRONG_NETWORK_COPY,
  pinRefusalCopy,
  topUpAlgoRow,
  topUpHeld,
  topUpLimit,
  topUpPriceNote,
  topUpTitle,
} from '../top-up-copy'
import { topUpFundDeps, type TopUpFundArgs } from '../top-up-store'
import { CostCard, CostCardLoading, type CostCardCopy } from './cost-card'

const COST_COPY: CostCardCopy = { algoRow: topUpAlgoRow, swapAside: TOP_UP_SWAP_ASIDE }

export interface TopUpConfirm {
  /** The card and session the dialog read and priced with, for the run to use as they are. */
  fund: TopUpFundArgs
  /** USDC (base units) to add. */
  addUsdc: bigint
  /** What the dialog showed it would cost. */
  ceiling: FundCeiling
}

type OfferState =
  | { kind: 'loading' }
  | { kind: 'ready'; offer: FundOffer }
  /** `retry`: reading again can be expected to do better. */
  | { kind: 'failed'; message: string; retry: boolean }

function offerFailure(err: unknown): { message: string; retry: boolean } {
  if (err instanceof PinnedCardError) return { message: pinRefusalCopy(err.reason), retry: false }
  // Every generation up to the walk's limit is revoked, the row's among them.
  if (err instanceof GenerationWalkError) {
    return { message: pinRefusalCopy('switched-off'), retry: false }
  }
  if (err instanceof AccountChangedError) return { message: ACCOUNT_CHANGED_COPY, retry: false }
  if (err instanceof ConnectWrongNetworkError) {
    return { message: WRONG_NETWORK_COPY, retry: false }
  }
  if (err instanceof QuoteFailedError) return { message: QUOTE_FAILED_COPY, retry: true }
  return { message: READ_FAILED_COPY, retry: true }
}

export function TopUpDialog({
  open,
  onOpenChange,
  originLabel,
  fund,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  originLabel: string
  /** The row's card and the session; null while no row is chosen. */
  fund: TopUpFundArgs | null
  onConfirm: (confirm: TopUpConfirm) => void
}) {
  return (
    <Dialog open={open && fund !== null} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} className="sm:max-w-115" data-testid="top-up-dialog">
        {/* Mounted afresh on each open, so each open reads the chain again
            and starts from an empty field. */}
        {fund ? (
          <TopUpBody
            originLabel={originLabel}
            fund={fund}
            onCancel={() => onOpenChange(false)}
            onConfirm={onConfirm}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function TopUpBody({
  originLabel,
  fund,
  onCancel,
  onConfirm,
}: {
  originLabel: string
  fund: TopUpFundArgs
  onCancel: () => void
  onConfirm: (confirm: TopUpConfirm) => void
}) {
  const id = useId()
  // The row and session as they were when the dialog opened: a list read
  // again under an open dialog must not move what it prices to another card
  // or network, and the run is handed these same args, so it is held to the
  // card the ceiling was priced for.
  const [opened] = useState(fund)
  const [deps] = useState(() => topUpFundDeps(opened))
  const [offer, setOffer] = useState<OfferState>({ kind: 'loading' })
  const [amount, setAmount] = useState('')
  const [detailsOpen, setDetailsOpen] = useState(false)
  // A read answers late. Only the newest may land, and none after the dialog
  // has closed.
  const loads = useRef(0)

  const load = useCallback(async () => {
    const mine = ++loads.current
    setOffer({ kind: 'loading' })
    try {
      const read = await readFundOffer(deps)
      if (mine === loads.current) setOffer({ kind: 'ready', offer: read })
    } catch (err) {
      if (mine === loads.current) setOffer({ kind: 'failed', ...offerFailure(err) })
    }
  }, [deps])

  useEffect(() => {
    void load()
    return () => {
      loads.current++
    }
  }, [load])

  const ready = offer.kind === 'ready' ? offer.offer : null
  const held = ready ? (ready.snapshot.card.usdc ?? 0n) : 0n
  const typed = amount.trim() === '' ? null : parseUsdAmount(amount)
  const adding = typed !== null && typed > 0n ? typed : null
  const limit = ready
    ? priceFunding(ready.snapshot, ready.usdcPerAlgo, held).maxTargetUsdc - held
    : null
  const price =
    ready && adding !== null ? priceFunding(ready.snapshot, ready.usdcPerAlgo, held + adding) : null

  let note: string | null = null
  if (amount.trim() !== '' && typed === null) note = NOT_AN_AMOUNT
  else if (price?.refusal) note = topUpPriceNote(price.refusal)

  const canConfirm = price !== null && price.refusal === null
  const confirm = () => {
    if (price === null || adding === null || price.refusal !== null) return
    // The figures the card below the field rendered, and no others.
    onConfirm({
      fund: opened,
      addUsdc: adding,
      ceiling: {
        algoFromMain: price.plan.algoFromMain,
        usdcToCard: price.plan.usdcFromMain,
        swapUsdc: price.swapUsdc,
      },
    })
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle className="break-all">{topUpTitle(originLabel)}</DialogTitle>
        <DialogDescription className="tabular-nums">
          {ready ? (
            topUpHeld(held)
          ) : offer.kind === 'loading' ? (
            <span aria-hidden="true" className="bg-muted inline-block h-2.5 w-40 rounded-full" />
          ) : null}
        </DialogDescription>
      </DialogHeader>

      {offer.kind === 'failed' ? (
        <div className="flex flex-col items-start gap-2">
          <ErrorLine urgent>{offer.message}</ErrorLine>
          {offer.retry ? (
            <Button variant="outline" size="sm" onClick={() => void load()}>
              Try again
            </Button>
          ) : null}
        </div>
      ) : (
        <form
          className="flex flex-col"
          onSubmit={(e) => {
            e.preventDefault()
            confirm()
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-amount`}>{ADD_LABEL}</Label>
            <div className="relative">
              <span
                aria-hidden="true"
                className="text-muted-foreground pointer-events-none absolute inset-y-0 left-3 flex items-center"
              >
                $
              </span>
              <Input
                id={`${id}-amount`}
                className="pl-6 tabular-nums"
                inputMode="decimal"
                autoComplete="off"
                aria-describedby={`${id}-limit`}
                aria-invalid={note !== null}
                disabled={!ready}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </div>
            <p
              id={`${id}-limit`}
              className="text-muted-foreground flex h-4.5 items-center text-[12.5px] tabular-nums"
            >
              {limit !== null ? (
                topUpLimit(limit)
              ) : (
                <span
                  aria-hidden="true"
                  className="bg-muted inline-block h-2.5 w-16 rounded-full"
                />
              )}
            </p>
          </div>
          {/* Shown, not announced: each keystroke past the limit would interrupt. */}
          {note ? (
            <div className="mt-3">
              <ErrorLine urgent={false}>{note}</ErrorLine>
            </div>
          ) : null}
          {offer.kind === 'loading' ? <CostCardLoading /> : null}
          {ready && price ? (
            <CostCard
              price={price}
              algoUsdPrice={ready.snapshot.algoUsdPrice}
              copy={COST_COPY}
              open={detailsOpen}
              onToggle={() => setDetailsOpen((o) => !o)}
              detailsId={`${id}-details`}
              className="mt-4"
            />
          ) : null}
          <section
            aria-label="Before you top up"
            className="bg-muted mt-2.5 flex gap-3 rounded-[18px] px-4 py-3.5"
          >
            <TriangleAlert className="mt-px size-4.5 shrink-0" aria-hidden="true" />
            <div className="flex flex-col gap-1">
              <p className="text-[13.5px] font-semibold">{TOP_UP_CAUTION.lead}</p>
              <p className="text-foreground/80 text-[13px]">{TOP_UP_CAUTION.rest}</p>
            </div>
          </section>
        </form>
      )}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        {offer.kind !== 'failed' ? (
          <Button type="button" disabled={!canConfirm} onClick={confirm}>
            {TOP_UP_LABEL}
          </Button>
        ) : null}
      </DialogFooter>
    </>
  )
}

function ErrorLine({ children, urgent }: { children: string; urgent: boolean }) {
  return (
    <p
      role={urgent ? 'alert' : undefined}
      className="text-destructive flex gap-2 text-[13.5px] leading-4.75"
    >
      <CircleAlert className="mt-px size-4 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  )
}
