/**
 * The full account-move journey UI (rail + per-phase screens + confirm
 * dialog), driven entirely by the shared `useAccountMove` engine. Both
 * `/recover` and `/migrate` render this — they differ only in `sourceKeyMode`
 * (which step-1 entry screen shows) and `intent` (rail copy). The load-bearing
 * mechanics live in the hook, so this is presentation + wiring only.
 */
import { useState } from 'react'
import { ArrowLeft } from 'lucide-react'

import { Button } from '@/components/ui/button'

import { suggestedPrfManagers } from '../auth/passkey-managers'
import { RAIL_STATE, shortAddress, stepsForMode, type RecoveryIntent } from '../recover/constants'
import { RecoveryRail } from '../recover/recovery-rail'
import { RecoveryConfirmDialog } from '../recover/confirm-dialog'
import {
  AssertionEntryScreen,
  DoneScreen,
  EmptyScreen,
  EnterPhraseScreen,
  ErrorScreen,
  PreviewScreen,
  StatusScreen,
} from '../recover/phase-screens'
import { explorerTxUrl } from '../algorand/algod'
import {
  type SolanaAccountState,
  type SolanaSweepResult,
  solanaAccountEmpty,
  solanaSweepBlocker,
} from '../auth/solana-account-sweep'
import { formatAlgo, formatHolding } from './onchain'
import { type AccountMove, type SourceKeyMode, solanaBlockerMessage } from './use-account-move'
import { MarketingLink } from '@/components/marketing-link'
import { solanaRailAvailable } from '../rail/rail'

function formatUsdc(base: bigint): string {
  return `${(Number(base) / 1e6).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  })} USDC`
}

function formatSol(lamports: bigint): string {
  return `${(Number(lamports) / 1e9).toLocaleString(undefined, { maximumFractionDigits: 6 })} SOL`
}

// Each thing the move takes: the USDC, the SOL, the rent pool's SOL, which
// the pool's close returns first, and the payments the move ends first.
function solanaHoldings(s: SolanaAccountState): string[] {
  const out: string[] = []
  if (s.usdc.exists) out.push(formatUsdc(s.usdc.amount))
  if (s.lamports > 0n) out.push(formatSol(s.lamports))
  if (s.pool.exists) out.push(`${formatSol(s.pool.lamports)} in payment slots`)
  const n = s.tickets.endable.length
  if (n > 0) out.push(`${n} unfinished payment${n === 1 ? '' : 's'} to close first`)
  return out
}

function blockedCopy(s: SolanaAccountState): string | null {
  const b = solanaSweepBlocker(s)
  return b ? solanaBlockerMessage(b) : null
}

function solanaMovedLine(r: SolanaSweepResult): string {
  return r.usdcMoved > 0n
    ? `${formatUsdc(r.usdcMoved)} · ${formatSol(r.solSent)}`
    : formatSol(r.solSent)
}

export function AccountMoveView({
  move,
  sourceKeyMode,
  intent,
}: {
  move: AccountMove
  sourceKeyMode: SourceKeyMode
  intent: RecoveryIntent
}) {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const { phase } = move

  const railState = RAIL_STATE[phase.kind] ?? RAIL_STATE['enter-source']
  const steps = stepsForMode(sourceKeyMode)

  // The irreversible on-chain commit window — drop the rail's home link here so
  // a stray click can't strand the user mid-sweep. Every other phase is safe.
  const committing =
    phase.kind === 'minting' || phase.kind === 'sweeping' || phase.kind === 'carrying'

  // `loading-source` is a sub-state of the entry view (the grid/button stays,
  // it just spins). Treat the two as one view so the entrance animation key
  // doesn't change between them and remount/lose contents.
  const isEntryView = phase.kind === 'enter-source' || phase.kind === 'loading-source'
  const viewKey = isEntryView ? 'enter-source' : phase.kind
  const loading = phase.kind === 'loading-source'

  let screen: React.ReactNode = null
  switch (phase.kind) {
    case 'enter-source':
    case 'loading-source':
      screen =
        sourceKeyMode === 'phrase' ? (
          <EnterPhraseScreen
            words={move.words}
            badIndex={move.badIndex}
            count={move.wordCount}
            phraseError={move.phraseError}
            loading={loading}
            onWordsChange={move.onWordsChange}
            onClear={move.onClearWords}
            onContinue={move.submitPhrase}
          />
        ) : (
          <AssertionEntryScreen
            loading={loading}
            error={move.assertionError?.message ?? null}
            steer={move.assertionError?.steer ?? null}
            onContinue={move.loadFromCredential}
          />
        )
      break
    case 'empty':
      screen = (
        <EmptyScreen
          address={phase.sourceAddress}
          solanaRead={solanaRailAvailable()}
          onRetry={move.goToEnterSource}
        />
      )
      break
    case 'preview':
      screen = (
        <PreviewScreen
          address={phase.sourceAddress}
          balance={formatAlgo(phase.sourceState.algoMicroalgos)}
          holdings={phase.sourceState.holdings.map((h) =>
            formatHolding(h, phase.sourceState.usdcAssetId),
          )}
          solana={
            phase.solana && !solanaAccountEmpty(phase.solana)
              ? {
                  address: phase.solana.address,
                  holdings: solanaHoldings(phase.solana),
                  blocked: blockedCopy(phase.solana),
                }
              : undefined
          }
          backLabel={
            sourceKeyMode === 'phrase' ? 'Use a different phrase' : 'Use a different account'
          }
          historyChoice={move.historyChoice}
          onHistoryChoiceChange={move.setHistoryChoice}
          onDeviceAvailable={phase.sourceCredentialId !== null}
          backupFileName={move.backupFileName}
          backupError={move.backupError}
          onBackupFile={move.setBackupFile}
          onBack={move.goToEnterSource}
          onConfirm={() => setConfirmOpen(true)}
          blocker={
            phase.connectBlocker
              ? {
                  message: phase.connectBlocker.message,
                  onRetry: phase.connectBlocker.retryable ? move.retryConnectCheck : undefined,
                  checking: move.connectChecking,
                }
              : null
          }
        />
      )
      break
    case 'minting':
      screen = (
        <StatusScreen
          stage="minting"
          sourceShort={shortAddress(phase.sourceAddress)}
          destShort=""
        />
      )
      break
    case 'sweeping':
    case 'carrying':
      screen = (
        <StatusScreen
          stage="sweeping"
          sourceShort={shortAddress(phase.sourceAddress)}
          destShort={shortAddress(phase.destinationAddress)}
        />
      )
      break
    case 'done': {
      const { result, destinationAddress, sourceState, solana } = phase
      const assetsMoved = result
        ? [
            formatAlgo(sourceState.algoMicroalgos),
            ...sourceState.holdings.map((h) => formatHolding(h, sourceState.usdcAssetId)),
          ].join(' · ')
        : null
      screen = (
        <DoneScreen
          destShort={shortAddress(destinationAddress)}
          assetsMoved={assetsMoved}
          round={result ? result.confirmedRound.toString() : null}
          txShort={result ? shortAddress(result.groupTxId) : null}
          txUrl={result ? explorerTxUrl(result.groupTxId) : null}
          solanaMoved={solana ? solanaMovedLine(solana) : undefined}
          onFinish={move.finish}
        />
      )
      break
    }
    case 'error':
      screen = (
        <ErrorScreen
          message={phase.message}
          steer={phase.steer}
          partial={phase.partial}
          onRetry={move.goToEnterSource}
        />
      )
      break
  }

  return (
    <div className="@container">
      <div className="relative grid h-dvh grid-cols-[408px_1fr] overflow-hidden @max-[1023px]:grid-cols-1 @max-[1023px]:grid-rows-[auto_minmax(0,1fr)]">
        {/* Ambient cyan glow — desktop off the top-right; mobile one soft top-center. */}
        <div
          aria-hidden
          className="pointer-events-none absolute -top-85 -right-75 z-0 size-205 rounded-full bg-(--zs-glow-faint) blur-[150px] @max-[1023px]:hidden"
        />
        <div
          aria-hidden
          className="pointer-events-none absolute -top-50 left-1/2 z-0 hidden h-120 w-140 -translate-x-1/2 rounded-full bg-(--zs-glow-faint) blur-[130px] @max-[1023px]:block"
        />

        <RecoveryRail
          intent={intent}
          railState={railState}
          steps={steps}
          homeLinkDisabled={committing}
        />

        <main className="relative z-10 flex min-h-0 min-w-0 flex-col">
          <div className="flex h-15 shrink-0 items-center px-8.5 @max-[1023px]:h-auto @max-[1023px]:px-3.5 @max-[1023px]:pt-4 @max-[1023px]:pb-1">
            {/* Inert while committing, like the rail wordmark: leaving is a
                document load, which would kill the in-flight sweep mid-way. */}
            {committing ? (
              <Button
                variant="ghost"
                disabled
                className="h-9 gap-2.25 rounded-full px-3 text-sm font-medium text-muted-foreground [&_svg]:size-4.5"
              >
                <ArrowLeft aria-hidden />
                <span>Back</span>
              </Button>
            ) : (
              <Button
                asChild
                variant="ghost"
                className="h-9 gap-2.25 rounded-full px-3 text-sm font-medium text-muted-foreground [&_svg]:size-4.5"
              >
                <MarketingLink to="/">
                  <ArrowLeft aria-hidden />
                  <span>Back</span>
                </MarketingLink>
              </Button>
            )}
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <div className="mx-auto flex w-full max-w-150 flex-1 flex-col justify-center gap-6.5 px-8.5 pt-2 pb-14 @max-[767px]:max-w-none @max-[1023px]:justify-start @max-[1023px]:gap-5.5 @max-[1023px]:px-5.5 @max-[1023px]:pb-10">
              <div
                key={viewKey}
                className="rx-phase-rise flex flex-col gap-6.5 @max-[1023px]:gap-5.5"
              >
                {screen}
              </div>
            </div>
          </div>
        </main>

        <RecoveryConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          onConfirm={() => {
            setConfirmOpen(false)
            move.confirm()
          }}
          managers={suggestedPrfManagers()}
        />
      </div>
    </div>
  )
}
