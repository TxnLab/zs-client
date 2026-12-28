import { ChevronDown, LoaderCircle } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { formatAlgo } from '../../funding/balances'
import { formatAlgoCeil, formatUsdCeil, formatUsdExact } from '../amount'
import type { FundingPrice } from '../fund'
import type { Subject } from '../top-up-copy'
import { costSummary, keptAfterSwap } from './cost-summary'

// The cost card shared by the approval popup and Settings: the most that can
// leave the user's account, and, behind Details, what that is made of. The
// sentences that depend on why the money moves are the caller's.

/** The sentences that differ between callers. */
export interface CostCardCopy {
  /** Who spends the USDC; an app when absent. */
  subject?: Subject
  /**
   * The ALGO row, when any leaves the account. A function of the price so a
   * setup deposit and the network's fees alone can be told apart.
   */
  algoRow: (price: FundingPrice) => { term: string; aside: string | null }
  /** Under "Converted to ALGO first". */
  swapAside: string
}

export interface CostCardProps {
  price: FundingPrice
  /** Dollars per ALGO, null when unknown. */
  algoUsdPrice: number | null
  copy: CostCardCopy
  // Controlled: the caller can unmount the card while it re-reads the chain,
  // and Details must still be open when it comes back.
  open: boolean
  onToggle: () => void
  /** The id of the Details body, for the toggle's aria-controls. */
  detailsId: string
  /** The margin above, which depends on what the caller puts there. */
  className?: string
}

export function CostCard({
  price,
  algoUsdPrice,
  copy,
  open,
  onToggle,
  detailsId,
  className = '',
}: CostCardProps) {
  const summary = costSummary(price, algoUsdPrice)
  return (
    <section
      aria-label="What leaves your account"
      className={`border-border rounded-[18px] border px-4 py-3.5 ${className}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-muted-foreground text-[12.5px]">Leaves your account, at most</span>
          <span className="text-[17px] leading-6 font-semibold tabular-nums">{summary.total}</span>
          {summary.note ? (
            <span className="text-muted-foreground text-[12.5px] tabular-nums">{summary.note}</span>
          ) : null}
        </div>
        <Button
          // The top-up dialog renders this inside its amount form, where a
          // button with no type submits the form and starts the top-up.
          type="button"
          variant="ghost"
          size="sm"
          className="text-muted-foreground shrink-0"
          aria-expanded={open}
          aria-controls={open ? detailsId : undefined}
          onClick={onToggle}
        >
          Details
          <ChevronDown
            className={open ? 'rotate-180 transition-transform' : 'transition-transform'}
            aria-hidden="true"
          />
        </Button>
      </div>
      {open ? <Details id={detailsId} price={price} copy={copy} /> : null}
    </section>
  )
}

/** The card while the cost is still being read. */
export function CostCardLoading() {
  return (
    <section
      aria-label="What leaves your account"
      className="border-border mt-4 flex flex-col gap-2 rounded-[18px] border px-4 py-3.5"
    >
      <span className="text-muted-foreground text-[12.5px]">Leaves your account, at most</span>
      <p role="status" className="text-muted-foreground flex items-center gap-2 text-[12.5px]">
        <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
        Reading the cost from the network.
      </p>
    </section>
  )
}

/** What the total is made of. */
function Details({ id, price, copy }: { id: string; price: FundingPrice; copy: CostCardCopy }) {
  const kept = keptAfterSwap(price)
  const algo = price.algoFromMain > 0n ? copy.algoRow(price) : null
  return (
    <div
      id={id}
      className="border-border mt-3 flex flex-col gap-3 border-t pt-3 text-[13.5px] leading-5"
    >
      {price.plan.usdcFromMain > 0n ? (
        <Row
          term={copy.subject === 'grant' ? 'Put in the grant' : 'For the app to spend'}
          value={`$${formatUsdExact(price.plan.usdcFromMain)}`}
        />
      ) : null}
      {algo ? (
        algo.aside ? (
          <div className="flex flex-col gap-1">
            <Row term={algo.term} value={`${formatAlgoCeil(price.algoFromMain)} ALGO`} />
            <Aside>{algo.aside}</Aside>
          </div>
        ) : (
          <Row term={algo.term} value={`${formatAlgoCeil(price.algoFromMain)} ALGO`} />
        )
      ) : null}
      {price.swapUsdc > 0n ? (
        <div className="flex flex-col gap-1">
          <Row
            term="Converted to ALGO first"
            value={`about $${formatUsdCeil(price.swapUsdc)} of your USDC`}
            note={`for about ${formatAlgo(price.swapAlgoBought, 3)} ALGO`}
          />
          <Aside>{copy.swapAside}</Aside>
          {kept ? <Aside>{kept}</Aside> : null}
        </div>
      ) : null}
    </div>
  )
}

function Row({ term, value, note }: { term: string; value: string; note?: string }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <span className="text-muted-foreground">{term}</span>
      <span className="flex flex-col items-end text-right tabular-nums">
        {value}
        {note ? <span className="text-muted-foreground text-[12.5px]">{note}</span> : null}
      </span>
    </div>
  )
}

function Aside({ children }: { children: React.ReactNode }) {
  return <p className="text-muted-foreground text-[12.5px] leading-4.5">{children}</p>
}
