/**
 * LOCAL-DEV-ONLY "Close test account" dialog.
 *
 * Onboarding testing burns through fresh passkey accounts, each holding real
 * MainNet value. This closes the signed-in account out end to end: refund every
 * escrow pool, sweep all assets and the ALGO remainder to a target address with
 * `closeRemainderTo`, wipe the account's local data, and sign out — leaving the
 * chain as though the account never existed. The tester then deletes the passkey
 * from their password manager.
 *
 * DEV-ONLY. Mounted from ../conversation-sidebar behind a literal
 * `import.meta.env.DEV` gate, which Rollup folds to `false` so this component
 * and its whole module graph (../../algorand/dev-closeout-*, ./close-test-
 * account-wipe) tree-shake out of production builds. Verified by
 * `pnpm run verify:dce`.
 *
 * A shadcn `Dialog` rather than `AlertDialog`: this hosts two text inputs and a
 * multi-step progress/result flow, which fights AlertDialog's single
 * action/cancel shape.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ExternalLink, Loader2, TriangleAlert } from 'lucide-react'

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

import { explorerTxUrl } from '../../algorand/algod'
import {
  DEV_CLOSEOUT_SENTINEL,
  assertNoAppLocalState,
  runEscrowCloseouts,
  submitSourceSignedCloseSweep,
} from '../../algorand/dev-closeout-execute'
import {
  type CloseoutBlocker,
  type CloseoutPlan,
  type CloseoutSnapshot,
  preflightCloseout,
  resolveCloseoutTarget,
} from '../../algorand/dev-closeout-preflight'
import type { Signer } from '../../auth/sign-submit'
import { resumeAutoswap, suspendAutoswap } from '../../funding/autoswap-bus'
import { formatAlgo } from '../../funding/balances'
import { type LocalWipeSummary, wipeAccountLocalData } from './close-test-account-wipe'

/** Exact text the user must type before the destructive action enables. */
const CONFIRM_PHRASE = 'close'

export type CloseTestAccountDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  sourceAddress: string
  credentialId: string
  /** `{ sign: session.sign }` — memoise in the caller, the context value is a
   *  fresh object every render. */
  signer: Signer
  /** `useLogout().logout` — wipes the session and navigates away. */
  onFinished: () => Promise<void>
}

type UiState =
  | { kind: 'preflight' }
  | { kind: 'blocked'; reasons: CloseoutBlocker[]; snapshot: CloseoutSnapshot }
  | { kind: 'review'; plan: CloseoutPlan; snapshot: CloseoutSnapshot; changed: boolean }
  | { kind: 'local-only'; snapshot: CloseoutSnapshot }
  | { kind: 'running'; label: string }
  | { kind: 'failed'; step: string; error: string; groupTxId: string | null }
  | {
      kind: 'done'
      groupTxId: string | null
      escrowRefundedMicroalgos: bigint
      algoToTargetMicroalgos: bigint
      assetSummary: string[]
      wipe: LocalWipeSummary | null
    }

function describeBlocker(reason: CloseoutBlocker): string {
  switch (reason.code) {
    case 'invalid-target':
      return `Target address is not a valid Algorand address: "${reason.address}".`
    case 'target-not-found':
      return `Target account ${reason.address} holds no ALGO — it does not exist on chain yet. Fund it first, or closing into it would strand everything.`
    case 'target-is-source':
      return 'Target is the signed-in account. Pick a different address.'
    case 'foreign-app-local-state':
      return `Account is opted into app(s) ${reason.appIds.join(', ')} that this tool cannot close out of. An account cannot be closed while it holds app local state — opt out manually first.`
    case 'live-tickets':
      return `Escrow app ${reason.appId} has ${reason.openTickets} open ticket(s) — a live settlement window. Wait for the ticket reconciler to settle, then retry.`
    case 'target-not-opted-in':
      return `Target is not opted into asset ${reason.assetId}${reason.unitName ? ` (${reason.unitName})` : ''}, which this account holds a balance of. Opt the target in, then retry.`
    case 'frozen-holding':
      return `Holding of asset ${reason.assetId} is frozen — it can neither be transferred nor closed out.`
    case 'asset-unreadable':
      return `Asset ${reason.assetId} could not be read (${reason.message}). A zero balance in a destroyed asset needs manual handling.`
    case 'created-assets':
      return `This account created asset(s) ${reason.assetIds.join(', ') || '(see algod)'}. A creator cannot close out of its own asset — destroy them first.`
    case 'created-apps':
      return `This account created app(s) ${reason.appIds.join(', ') || '(see algod)'}. An account that created an app cannot be closed.`
    case 'too-many-assets':
      return `${reason.count} asset holdings exceeds the ${reason.max} that fit one closing group. Move some out manually first.`
    case 'insufficient-algo-for-fees':
      return `Not enough ALGO to pay the close-out fees — short by ${formatAlgo(reason.shortfallMicroalgos, 6)} ALGO. Send a little ALGO to the account and retry.`
  }
}

export function CloseTestAccountDialog({
  open,
  onOpenChange,
  sourceAddress,
  credentialId,
  signer,
  onFinished,
}: CloseTestAccountDialogProps) {
  const [target, setTarget] = useState(() => resolveCloseoutTarget())
  const [typed, setTyped] = useState('')
  const [state, setState] = useState<UiState>({ kind: 'preflight' })

  // Ownership of the autoswap suspension. Held from the moment execution starts
  // until sign-out — NOT released when Phase B confirms. Releasing there would
  // re-arm the watchers while this dialog rests on its result screen against an
  // account that now has zero ALGO and no funder: the next tick would transact
  // against a closed account and write stall evidence into the bus. The failure
  // paths release immediately, since the account still exists there and normal
  // watcher behavior is what's wanted.
  const suspendedRef = useRef(false)
  const acquireAutoswapHold = useCallback(() => {
    if (suspendedRef.current) return
    suspendedRef.current = true
    suspendAutoswap()
  }, [])
  const releaseAutoswapHold = useCallback(() => {
    if (!suspendedRef.current) return
    suspendedRef.current = false
    resumeAutoswap()
  }, [])

  // Backstop. Without it, dismissing the dialog from the `done` screen without
  // clicking through to sign-out would leave the suspend counter held and the
  // watchers off for the rest of the tab's life.
  useEffect(() => releaseAutoswapHold, [releaseAutoswapHold])

  const runPreflight = useCallback(
    async (addr: string) => {
      setState({ kind: 'preflight' })
      try {
        const result = await preflightCloseout(sourceAddress, addr)
        if (result.kind === 'ready') {
          setState({ kind: 'review', plan: result.plan, snapshot: result.snapshot, changed: false })
        } else if (result.kind === 'local-only') {
          setState({ kind: 'local-only', snapshot: result.snapshot })
        } else {
          setState({ kind: 'blocked', reasons: result.reasons, snapshot: result.snapshot })
        }
      } catch (err) {
        setState({
          kind: 'failed',
          step: 'pre-flight',
          error: err instanceof Error ? err.message : String(err),
          groupTxId: null,
        })
      }
    },
    [sourceAddress],
  )

  // Fresh reads every time the dialog opens — a preview built minutes ago
  // against a since-changed account must never be what gets executed.
  useEffect(() => {
    if (!open) return
    setTyped('')
    // `target` is read but deliberately NOT a dependency: re-running on every
    // keystroke would hammer algod. The field re-checks on blur instead.
    void runPreflight(target)
  }, [open, runPreflight])

  const wipeAndSignOut = useCallback(async () => {
    setState({ kind: 'running', label: 'Deleting local data…' })
    let wipe: LocalWipeSummary | null = null
    try {
      wipe = await wipeAccountLocalData(credentialId)
    } catch (err) {
      // The wipe is internally best-effort, so this is close to unreachable —
      // but a local-cleanup failure must not trap the user in a closed account.
      console.warn(`[${DEV_CLOSEOUT_SENTINEL}] local wipe failed`, err)
    }
    console.info(`[${DEV_CLOSEOUT_SENTINEL}] local data wiped`, wipe)
    releaseAutoswapHold()
    await onFinished()
  }, [credentialId, releaseAutoswapHold, onFinished])

  const execute = useCallback(async () => {
    // Re-read against the (possibly edited) target. If anything moved since the
    // preview, fall back to review/blocked rather than executing a stale plan.
    setState({ kind: 'preflight' })
    let fresh: Awaited<ReturnType<typeof preflightCloseout>>
    try {
      fresh = await preflightCloseout(sourceAddress, target)
    } catch (err) {
      setState({
        kind: 'failed',
        step: 'pre-flight',
        error: err instanceof Error ? err.message : String(err),
        groupTxId: null,
      })
      return
    }
    if (fresh.kind === 'blocked') {
      setState({ kind: 'blocked', reasons: fresh.reasons, snapshot: fresh.snapshot })
      return
    }
    if (fresh.kind === 'local-only') {
      setState({ kind: 'local-only', snapshot: fresh.snapshot })
      return
    }

    const { plan } = fresh
    acquireAutoswapHold()

    let step = 'escrow refund'
    let groupTxId: string | null = null
    try {
      const escrowRefunded = plan.escrows.reduce((sum, e) => sum + e.poolMicroalgos, 0n)
      if (plan.escrows.length > 0) {
        await runEscrowCloseouts(signer, sourceAddress, plan.escrows, (appId, index, total) => {
          setState({
            kind: 'running',
            label: `Refunding escrow pool ${index + 1}/${total} (app ${appId})…`,
          })
        })
      }

      step = 'close sweep'
      setState({ kind: 'running', label: 'Verifying app opt-outs…' })
      await assertNoAppLocalState(sourceAddress)

      setState({ kind: 'running', label: 'Sweeping assets and closing the account…' })
      const sweep = await submitSourceSignedCloseSweep({
        sourceAddress,
        signer,
        targetAddress: plan.targetAddress,
        assetLegs: plan.assetLegs,
      })
      groupTxId = sweep.groupTxId

      setState({
        kind: 'done',
        groupTxId: sweep.groupTxId,
        escrowRefundedMicroalgos: escrowRefunded,
        algoToTargetMicroalgos: plan.estimatedAlgoToTargetMicroalgos,
        assetSummary: plan.assetLegs.map((leg) =>
          leg.kind === 'opt-out'
            ? `asset ${leg.assetId}${leg.unitName ? ` (${leg.unitName})` : ''} — opted out to creator`
            : `${leg.amount} of asset ${leg.assetId}${leg.unitName ? ` (${leg.unitName})` : ''} → target`,
        ),
        wipe: null,
      })
    } catch (err) {
      // Raw message, no wrapping — this is a dev tool and the underlying algod /
      // contract error is the whole diagnostic.
      releaseAutoswapHold()
      setState({
        kind: 'failed',
        step,
        error: err instanceof Error ? err.message : String(err),
        groupTxId,
      })
    }
  }, [sourceAddress, target, signer, acquireAutoswapHold, releaseAutoswapHold])

  const busy = state.kind === 'running' || state.kind === 'preflight'
  const confirmEnabled = state.kind === 'review' && typed === CONFIRM_PHRASE

  const escrowTotal = useMemo(() => {
    if (state.kind !== 'review') return 0n
    return state.plan.escrows.reduce((sum, e) => sum + e.poolMicroalgos, 0n)
  }, [state])

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // Not dismissable mid-flight: the phases are irreversible and half of
        // them are already on chain.
        if (!next && busy) return
        onOpenChange(next)
      }}
    >
      <DialogContent className="sm:max-w-[560px]" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>Close test account</DialogTitle>
          <DialogDescription>
            Local dev only. This runs against <strong>MainNet with real funds</strong> and is
            irreversible: every asset and the remaining ALGO are swept to the target, the account is
            closed on chain, this account&apos;s local data is deleted, and you are signed out.
          </DialogDescription>
        </DialogHeader>

        {state.kind === 'preflight' && (
          <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Reading account state…
          </p>
        )}

        {state.kind === 'running' && (
          <p className="flex items-center gap-2 py-4 text-sm text-foreground">
            <Loader2 className="size-4 animate-spin" />
            {state.label}
          </p>
        )}

        {state.kind === 'blocked' && (
          <div className="space-y-3 py-2">
            <p className="flex items-center gap-2 text-sm font-medium text-destructive">
              <AlertTriangle className="size-4" />
              Cannot close this account yet
            </p>
            <ul className="space-y-2 text-sm text-muted-foreground">
              {state.reasons.map((reason, i) => (
                <li key={i} className="rounded-md bg-muted/40 p-2">
                  {describeBlocker(reason)}
                </li>
              ))}
            </ul>
            <div className="space-y-1">
              <label className="text-xs text-muted-foreground" htmlFor="closeout-target-retry">
                Refund target
              </label>
              <Input
                id="closeout-target-retry"
                value={target}
                onChange={(e) => setTarget(e.target.value.trim())}
                className="font-mono text-xs"
                spellCheck={false}
              />
            </div>
          </div>
        )}

        {state.kind === 'local-only' && (
          <p className="py-2 text-sm text-muted-foreground">
            Nothing to move on chain — no escrow deposit, no asset holdings, and only dust ALGO.
            Only the local data for this account will be deleted.
          </p>
        )}

        {state.kind === 'review' && (
          <div className="space-y-4 py-2">
            {state.changed && (
              <p className="flex items-center gap-2 text-sm text-destructive">
                <TriangleAlert className="size-4" />
                The account changed since the last check — review the plan again.
              </p>
            )}

            <div className="space-y-1">
              <label className="text-xs text-muted-foreground" htmlFor="closeout-target">
                Refund target (everything is swept here)
              </label>
              <Input
                id="closeout-target"
                value={target}
                onChange={(e) => {
                  setTarget(e.target.value.trim())
                  // Any edit invalidates the plan the user typed `close` against.
                  setTyped('')
                }}
                onBlur={() => {
                  if (target !== state.plan.targetAddress) void runPreflight(target)
                }}
                className="font-mono text-xs"
                spellCheck={false}
              />
            </div>

            <dl className="space-y-1.5 rounded-md bg-muted/40 p-3 text-sm">
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">Escrow pool refunds</dt>
                <dd className="tabular-nums">
                  {state.plan.escrows.length === 0
                    ? 'none'
                    : `${formatAlgo(escrowTotal, 6)} ALGO from ${state.plan.escrows.length} app(s)`}
                </dd>
              </div>
              {state.plan.escrows.map((e) => (
                <div key={String(e.appId)} className="flex justify-between gap-4 pl-3 text-xs">
                  <dt className="text-muted-foreground">
                    app {String(e.appId)}
                    {e.isCurrent ? ' (current)' : ' (retired)'}
                  </dt>
                  <dd className="tabular-nums text-muted-foreground">
                    {String(e.poolMicroalgos)} µALGO
                  </dd>
                </div>
              ))}
              {state.plan.assetLegs.map((leg) => (
                <div key={String(leg.assetId)} className="flex justify-between gap-4 text-xs">
                  <dt className="text-muted-foreground">
                    asset {String(leg.assetId)}
                    {leg.unitName ? ` (${leg.unitName})` : ''}
                  </dt>
                  <dd className="tabular-nums text-muted-foreground">
                    {leg.kind === 'opt-out'
                      ? 'zero balance — opt out to creator'
                      : `${String(leg.amount)} → target`}
                  </dd>
                </div>
              ))}
              <div className="flex justify-between gap-4 border-t border-border pt-1.5">
                <dt className="text-muted-foreground">Estimated ALGO to target</dt>
                <dd className="tabular-nums">
                  {formatAlgo(state.plan.estimatedAlgoToTargetMicroalgos, 6)} ALGO
                </dd>
              </div>
              <div className="flex justify-between gap-4 text-xs">
                <dt className="text-muted-foreground">Fees</dt>
                <dd className="tabular-nums text-muted-foreground">
                  {String(state.plan.estimatedFeeMicroalgos)} µALGO
                </dd>
              </div>
            </dl>

            <div className="space-y-1">
              <label className="text-xs text-muted-foreground" htmlFor="closeout-confirm">
                Type <code className="font-mono text-foreground">{CONFIRM_PHRASE}</code> to enable
                the button below
              </label>
              <Input
                id="closeout-confirm"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                data-testid="closeout-confirm-input"
              />
            </div>
          </div>
        )}

        {state.kind === 'done' && (
          <div className="space-y-3 py-2">
            <dl className="space-y-1.5 rounded-md bg-muted/40 p-3 text-sm">
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">Escrow refunded</dt>
                <dd className="tabular-nums">
                  {formatAlgo(state.escrowRefundedMicroalgos, 6)} ALGO
                </dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">ALGO to target</dt>
                <dd className="tabular-nums">{formatAlgo(state.algoToTargetMicroalgos, 6)} ALGO</dd>
              </div>
              {state.assetSummary.map((line, i) => (
                <div key={i} className="text-xs text-muted-foreground">
                  {line}
                </div>
              ))}
              {state.groupTxId && (
                <a
                  href={explorerTxUrl(state.groupTxId)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1.5 pt-1 text-xs text-(--zs-accent) hover:underline"
                >
                  <ExternalLink className="size-3" />
                  <span className="font-mono">{state.groupTxId}</span>
                </a>
              )}
            </dl>
            <p className="flex items-start gap-2 rounded-md border border-destructive/40 p-3 text-sm text-foreground">
              <TriangleAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
              <span>Delete this account&apos;s passkey from your password manager.</span>
            </p>
          </div>
        )}

        {state.kind === 'failed' && (
          <div className="space-y-2 py-2">
            <p className="text-sm font-medium text-destructive">Failed during {state.step}</p>
            <pre className="max-h-48 overflow-auto rounded-md bg-muted/40 p-3 text-xs whitespace-pre-wrap">
              {state.error}
            </pre>
            {state.groupTxId && (
              <a
                href={explorerTxUrl(state.groupTxId)}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs text-(--zs-accent) hover:underline"
              >
                {state.groupTxId}
              </a>
            )}
            <p className="text-xs text-muted-foreground">
              Nothing is retried automatically. Re-open this dialog to run a fresh pre-flight — if
              the escrow refund already landed, the next run skips straight to the sweep.
            </p>
          </div>
        )}

        <DialogFooter>
          {state.kind === 'review' && (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                disabled={!confirmEnabled}
                onClick={() => void execute()}
                data-testid="closeout-confirm-button"
              >
                Close account &amp; sweep to target
              </Button>
            </>
          )}
          {state.kind === 'local-only' && (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button variant="destructive" onClick={() => void wipeAndSignOut()}>
                Delete local data &amp; sign out
              </Button>
            </>
          )}
          {state.kind === 'done' && (
            <Button
              variant="destructive"
              onClick={() => void wipeAndSignOut()}
              data-testid="closeout-wipe-button"
            >
              Wipe local data &amp; sign out
            </Button>
          )}
          {(state.kind === 'blocked' || state.kind === 'failed') && (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                Close
              </Button>
              <Button onClick={() => void runPreflight(target)}>Re-check</Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
