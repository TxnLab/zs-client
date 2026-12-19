/**
 * "Balance & funds" on the Solana rail. One screen, in the Algorand panel's
 * visual family: the USDC balance, the SOL and ticket rent pool behind it,
 * the SDK's verdict when something stops a paid message, and the address to
 * send to. There is no auto-swap and no card lane on Solana yet, so funding
 * is a send from a wallet: USDC under the program's mint, and some SOL.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircle } from 'lucide-react'
import { useSelector, useStore } from 'react-redux'
import { rentPoolBackedSlots } from '@txnlab/zerosignal'

import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'

import { useSession } from '../auth/session-provider'
import { formatUsdcAmount } from '../funding/balances'
import { CryptoLaneContent } from '../funding/funding-screens'
import { type SolanaFunding, readSolanaFunding } from '../funding/solana-funding'
import { requestBalanceRefresh } from '../state/balance-refresh'
import { selectAnySettlementWindowOpen } from '../state/conversation/slice.ts'
import type { RootState } from '../state/store.ts'
import { CloseButton } from './balance-funds-modal'
import { solanaIsTestMoney } from '../rail/rail-choice'

const POLL_MS = 4_000

export function SolanaFundsModal({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const address = useSession().solanaAddress ?? null
  const [shown, setShown] = useState<Shown | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  // A slow RPC can take longer than a poll, and a read that answered late
  // could overwrite a newer one: one read at a time.
  const reading = useRef(false)

  // As in the Algorand panel: an open debits the ticket's max price and its
  // settle refunds the rest, so a read taken while a settlement window is open
  // is short by the reserve. None is issued then, and one that comes back
  // inside a window is dropped.
  const settlementWindowOpen = useSelector(selectAnySettlementWindowOpen)
  const store = useStore<RootState>()

  const refresh = useCallback(async () => {
    if (!address || reading.current) return
    reading.current = true
    try {
      const f = await readSolanaFunding(address)
      if (selectAnySettlementWindowOpen(store.getState())) return
      setShown((prev) => {
        const kept = prev?.address === address ? prev.usdc : null
        return { address, funding: f, usdc: readUsdc(f.readings) ?? kept }
      })
      setLoadError(null)
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Failed to read balances')
    } finally {
      reading.current = false
    }
  }, [address, store])

  useEffect(() => {
    if (!open || !address || settlementWindowOpen) return
    void refresh()
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, POLL_MS)
    return () => window.clearInterval(id)
  }, [open, address, refresh, settlementWindowOpen])

  const handleOpenChange = (next: boolean) => {
    // A deposit seen here should reach the sidebar and the gates now.
    if (!next) requestBalanceRefresh()
    onOpenChange(next)
  }

  // Another account's reading, after a passkey switch in this tab, isn't shown.
  const current = shown?.address === address ? shown : null
  const funding = current?.funding ?? null
  const r = funding?.readings
  const usdc = current?.usdc ?? null
  const testMoney = solanaIsTestMoney()

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        showCloseButton={false}
        data-testid="solana-funds-dialog"
        className="block w-full max-w-[min(calc(100%-2rem),540px)] overflow-hidden rounded-[18px] p-0 shadow-2xl sm:max-w-[min(calc(100%-2rem),540px)]"
      >
        <DialogTitle className="sr-only">Balance & funds</DialogTitle>
        <DialogDescription className="sr-only">
          Your Solana account&rsquo;s balance, and the address to send USDC and SOL to.
        </DialogDescription>

        <div className="flex flex-col px-5 py-6 sm:px-6.5">
          <div className="flex min-h-8.5 items-center gap-2.5">
            <h2 className="font-heading text-lg font-bold tracking-tight">Balance &amp; funds</h2>
            {testMoney ? (
              <Badge
                variant="outline"
                data-testid="solana-funds-test-money"
                className="border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
              >
                Devnet · test money
              </Badge>
            ) : null}
            <span className="flex-1" />
            <CloseButton onClick={() => handleOpenChange(false)} />
          </div>

          <div className="mt-2.5 flex flex-col">
            {!address ? (
              <p className="text-sm text-muted-foreground">Loading your account…</p>
            ) : (
              <>
                <div className="flex flex-col gap-1">
                  <span className="font-mono text-[10.5px] tracking-[0.2em] text-muted-foreground uppercase">
                    Balance
                  </span>
                  <div
                    data-testid="solana-funds-usdc"
                    className="relative font-heading text-[30px] leading-none font-bold tracking-tight tabular-nums"
                  >
                    <span className={cn(!r && 'invisible')}>
                      {usdc === null ? '—' : formatUsdcAmount(usdc)}
                    </span>
                    {!r ? (
                      <span
                        aria-hidden
                        className="absolute top-1/2 left-0 h-6 w-24 -translate-y-1/2 animate-pulse rounded bg-muted-foreground/15"
                      />
                    ) : null}
                  </div>
                  {loadError ? (
                    <p className="text-xs text-destructive wrap-break-word">{loadError}</p>
                  ) : null}
                </div>

                {r && !r.rpcErr ? (
                  <div className="mt-4 flex flex-col rounded-[14px] border border-border bg-[color-mix(in_srgb,var(--muted)_45%,transparent)] px-3 py-0.5 sm:px-3.5">
                    <FactRow
                      label="SOL for payment slots"
                      value={r.accountErr ? '—' : `${formatSol(r.lamports)} SOL`}
                      testId="solana-funds-sol"
                    />
                    {r.ticketRent > 0n ? (
                      <FactRow
                        label="Payment slots funded"
                        value={`${slotsBacked(r)} of ${r.slots}, ${r.openTickets} in use`}
                        testId="solana-funds-slots"
                        last
                      />
                    ) : null}
                  </div>
                ) : null}

                {funding ? <FundingNotice funding={funding} /> : null}

                <span className="mt-6 mb-3 font-mono text-[10.5px] tracking-[0.2em] text-muted-foreground uppercase">
                  Add money
                </span>
                {testMoney ? <RealFundsWarning /> : null}
                <CryptoLaneContent
                  address={address}
                  intro={
                    <>
                      Send USDC and a little SOL to this {networkLabel(r?.network)} address. USDC
                      pays for messages. SOL holds the rent on your payment slots, which comes back
                      as each message settles, and pays the fee when the app adds a slot or claims a
                      refund. The node pays each message&rsquo;s network fees, not you.
                      {r?.mint ? (
                        <>
                          {' '}
                          Only USDC with mint{' '}
                          <span className="font-mono text-[12px] break-all text-foreground">
                            {r.mint}
                          </span>{' '}
                          counts.
                        </>
                      ) : null}
                    </>
                  }
                  qrDescription="Scan this QR code to send USDC or SOL to your Solana account."
                  status={<ClusterHint network={r?.network} address={address} />}
                />
              </>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function FactRow({
  label,
  value,
  testId,
  last,
}: {
  label: string
  value: string
  testId: string
  last?: boolean
}) {
  return (
    <div
      className={cn(
        'flex items-center justify-between gap-3 py-2.25',
        !last && 'border-b border-b-(--zs-line-2)',
      )}
    >
      <span className="text-[13px] leading-tight text-muted-foreground">{label}</span>
      <span
        data-testid={testId}
        className="font-mono text-[13px] tabular-nums text-[color-mix(in_srgb,var(--foreground)_78%,transparent)]"
      >
        {value}
      </span>
    </div>
  )
}

/**
 * The one thing, if any, that stops a paid message, in the order the SDK's
 * checks run. Its verdicts decide; the words are the app's.
 */
export function fundingNotice(funding: SolanaFunding): string | null {
  const { checks, readings: r } = funding
  if (checks.rpc?.status === 'fail') return 'Can’t reach Solana right now. Retrying…'
  if (checks.program?.status === 'fail') {
    // In the order the SDK's program check fails them.
    if (r.configErr) return 'Can’t read the payment program right now. Retrying…'
    if (r.ticketRent === 0n) {
      return 'This Solana cluster quotes no rent for payment tickets, so none can open.'
    }
    if (r.configGenesis !== r.genesis) {
      return 'This app’s Solana RPC serves another cluster than its payment program, so nothing can be paid through it.'
    }
    return 'Payments on Solana are paused right now.'
  }
  if (checks.usdc_account?.status === 'fail') {
    if (r.usdcErr) return 'Can’t read your USDC account right now. Retrying…'
    if (r.usdcFrozen) return 'Your USDC account is frozen, so it can’t pay for messages.'
    return 'No USDC account yet. Most wallets create it when they send USDC to this address.'
  }
  if (checks.sol?.status === 'fail') return 'Can’t read your SOL balance right now. Retrying…'
  if (checks.rent_pool?.status === 'fail') {
    return r.poolErr
      ? 'Can’t read your payment slots right now. Retrying…'
      : 'Add SOL. No payment slot is funded, and there isn’t enough SOL to fund one.'
  }
  if (checks.sol?.status === 'warn') {
    return 'No SOL left. Messages can use the payment slots already funded, but new slots and your own refunds need SOL.'
  }
  return null
}

/** sendBlockingNotice's answer when a read it needed failed. */
export const UNDECIDED = Symbol('undecided')

/**
 * The notice that stops the composer: a paid message can't open a ticket, by
 * the SDK's verdict, until the user acts. A read that failed is UNDECIDED, so
 * a flaky RPC neither disables Send nor clears a real block, and a pool still
 * holding funded slots (`sol` warn) serves. The USDC balance itself is the
 * low-balance gate's.
 */
export function sendBlockingNotice(funding: SolanaFunding): string | null | typeof UNDECIDED {
  const { checks, readings: r } = funding
  if (checks.rpc?.status === 'fail') return UNDECIDED
  if (checks.program?.status === 'fail') return r.configErr ? UNDECIDED : fundingNotice(funding)
  if (checks.usdc_account?.status === 'fail') return r.usdcErr ? UNDECIDED : fundingNotice(funding)
  if (checks.sol?.status === 'fail') return UNDECIDED
  if (checks.rent_pool?.status === 'fail') return r.poolErr ? UNDECIDED : fundingNotice(funding)
  return null
}

interface Shown {
  address: string
  funding: SolanaFunding
  /** The last USDC balance read for address, which a failed read keeps. */
  usdc: bigint | null
}

// The USDC this reading saw, or null when it didn't read the token account.
function readUsdc(r: SolanaFunding['readings']): bigint | null {
  if (r.rpcErr || r.configErr || r.usdcErr) return null
  return r.usdcAccount && !r.usdcFrozen ? r.usdcBalance : 0n
}

// A Solana address is the same on every cluster, so a wallet on mainnet sends
// to it without complaint. The funds land, but on a cluster this app never
// reads, which looks to the user exactly like money lost.
function RealFundsWarning() {
  return (
    <div
      data-testid="solana-funds-real-funds-warning"
      className="mb-4 flex items-start gap-2.5 rounded-[12px] border border-amber-500/30 bg-amber-500/8 px-3 py-2.5 text-[13px] leading-snug"
    >
      <AlertCircle
        className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
        aria-hidden
      />
      <span className="text-amber-700 dark:text-amber-300">
        Devnet only. Don&rsquo;t send real USDC or SOL to this address: funds sent on Solana mainnet
        won&rsquo;t show up here.
      </span>
    </div>
  )
}

function FundingNotice({ funding }: { funding: SolanaFunding }) {
  const text = fundingNotice(funding)
  if (text === null) return null
  return (
    <div className="mt-3 flex items-start gap-2.5 text-[13px] text-muted-foreground">
      <AlertCircle
        className="mt-px size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
        aria-hidden
      />
      <span data-testid="solana-funds-notice" className="text-amber-700 dark:text-amber-300">
        {text}
      </span>
    </div>
  )
}

function ClusterHint({ network, address }: { network: string | undefined; address: string }) {
  if (network === 'devnet') {
    return (
      <p className="text-[12.5px] leading-snug text-muted-foreground">
        Devnet USDC is free from{' '}
        <a
          href="https://faucet.circle.com"
          target="_blank"
          rel="noreferrer"
          className="underline underline-offset-2 hover:text-foreground"
        >
          faucet.circle.com
        </a>{' '}
        (pick Solana Devnet), and devnet SOL from{' '}
        <a
          href="https://faucet.solana.com"
          target="_blank"
          rel="noreferrer"
          className="underline underline-offset-2 hover:text-foreground"
        >
          faucet.solana.com
        </a>
        .
      </p>
    )
  }
  if (network === 'localnet') {
    return (
      <p className="text-[12.5px] leading-snug text-muted-foreground">
        On localnet, <span className="font-mono">make localnet-fund ADDR={address}</span> in
        zerosignal-contracts&rsquo; <span className="font-mono">solana/</span> funds this address.
      </p>
    )
  }
  return null
}

function networkLabel(network: string | undefined): string {
  return network === 'devnet' || network === 'localnet' ? `Solana ${network}` : 'Solana'
}

function slotsBacked(r: SolanaFunding['readings']): bigint {
  return rentPoolBackedSlots({
    exists: r.poolExists,
    lamports: r.poolLamports,
    openTickets: r.openTickets,
    ticketRent: r.ticketRent,
    poolRent: r.poolRent,
  })
}

function formatSol(lamports: bigint): string {
  return (Number(lamports) / 1e9).toLocaleString('en-US', { maximumFractionDigits: 4 })
}
