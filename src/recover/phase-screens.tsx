/**
 * Presentational screens for each phase of the recovery journey. The route
 * (`recover.tsx`) drives the state machine and passes already-formatted values
 * in; these components own no recovery logic. Each renders inside the stage's
 * 600px-max content column and rises in on entry (motion-gated in styles.css).
 */
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Coins,
  ExternalLink,
  Fingerprint,
  HardDrive,
  Info,
  Loader2,
  Lock,
  Upload,
} from 'lucide-react'

import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

import type { PasskeyFailureSteer } from '../auth/webauthn'
import { CopyPageLinkButton, MenuChipText, PasskeyTile } from '../auth/passkey-tile'
import { PhraseGrid, WORD_COUNT } from './phrase-grid'
import { FlowDiagram } from './flow-diagram'

/**
 * Shared pill geometry for the journey's primary/secondary actions. Icons are
 * spaced by the gap (not the Button's `data-icon` padding trim) so a leading or
 * trailing glyph keeps the full 22px edge padding, matching the prototype.
 * Below md the buttons go full-width + taller for the stacked layout; at md+
 * they're auto-width pills sitting side-by-side (see ActionRow).
 */
const ACTION_BTN =
  'h-[46px] gap-2.25 rounded-full px-[22px] text-[15px] [&_svg]:size-4.5 @max-[767px]:h-[50px] @max-[767px]:w-full'

/* ---- shared building blocks ---------------------------------------------- */

function Heading({
  title,
  sub,
  children,
}: {
  title: string
  sub: React.ReactNode
  /** Anything that belongs with the sub, inside its tight 7px rhythm. */
  children?: React.ReactNode
}) {
  return (
    <div className="flex flex-col gap-1.75">
      <h2 className="font-heading text-[25px] leading-[1.1] font-bold tracking-[-0.02em] @max-[1023px]:text-[24px]">
        {title}
      </h2>
      <p className="text-[14.5px] leading-normal text-muted-foreground">{sub}</p>
      {children}
    </div>
  )
}

function ActionRow({
  justify = 'between',
  children,
}: {
  justify?: 'between' | 'end'
  children: React.ReactNode
}) {
  return (
    <div
      className={cn(
        // Stacked (primary on top via -reverse) below md; side-by-side at md+.
        'flex items-center gap-3 @max-[767px]:flex-col-reverse @max-[767px]:items-stretch',
        justify === 'between' ? 'justify-between' : 'justify-end',
      )}
    >
      {children}
    </div>
  )
}

function RecoveryCard({
  glow = false,
  className,
  children,
}: {
  glow?: boolean
  className?: string
  children: React.ReactNode
}) {
  return (
    <div
      className={cn(
        'flex flex-col gap-4 rounded-2xl border border-(--zs-line) bg-card px-6.5 py-6 ring-1 ring-foreground/10',
        glow && 'shadow-[0_0_50px_-8px_var(--zs-glow)]',
        className,
      )}
    >
      {children}
    </div>
  )
}

function CardLabel({ children }: { children: React.ReactNode }) {
  return (
    <span className="font-mono text-[11px] tracking-[0.16em] text-muted-foreground uppercase">
      {children}
    </span>
  )
}

function Notice({
  variant = 'info',
  children,
}: {
  variant?: 'info' | 'amber'
  children: React.ReactNode
}) {
  const Icon = variant === 'amber' ? AlertTriangle : Info
  return (
    <div className="flex gap-3.25 rounded-[14px] border border-(--zs-line) bg-[color-mix(in_srgb,var(--muted)_40%,transparent)] p-4">
      <span
        className={cn(
          'grid size-8.5 shrink-0 place-items-center rounded-[9px] [&_svg]:size-4.5',
          variant === 'amber'
            ? 'bg-[color-mix(in_srgb,#d9a441_16%,transparent)] text-[#c98a1f] dark:text-[#e6b860]'
            : 'bg-[color-mix(in_srgb,var(--zs-accent)_12%,transparent)] text-(--zs-accent)',
        )}
      >
        <Icon aria-hidden />
      </span>
      <div className="text-[13.5px] leading-[1.55] text-[color-mix(in_srgb,var(--foreground)_86%,transparent)] *:[strong]:font-semibold *:[strong]:text-foreground">
        {children}
      </div>
    </div>
  )
}

function StatusBlock({
  children,
  title,
  sub,
  acctLine,
}: {
  children: React.ReactNode
  title: string
  sub: string
  acctLine?: string
}) {
  return (
    <div className="flex flex-col items-center gap-5.5 py-7.5 text-center">
      {children}
      <div className="flex flex-col items-center gap-2.75">
        <h2 className="font-heading text-[22px] font-bold tracking-[-0.02em]">{title}</h2>
        <p className="max-w-95 text-sm leading-[1.55] text-muted-foreground">{sub}</p>
        {acctLine && (
          <span className="font-mono text-[12.5px] text-muted-foreground">{acctLine}</span>
        )}
      </div>
    </div>
  )
}

/* ---- 1. enter the phrase -------------------------------------------------- */

export function EnterPhraseScreen({
  words,
  badIndex,
  count,
  phraseError,
  loading,
  onWordsChange,
  onClear,
  onContinue,
}: {
  words: string[]
  badIndex: number
  count: number
  phraseError: string | null
  // True while the phrase is being reconstructed/read on-chain. The grid stays
  // put and the Continue button becomes a spinner, rather than swapping to a
  // separate view that would flash by on the fast path.
  loading: boolean
  onWordsChange: (next: string[]) => void
  onClear: () => void
  onContinue: () => void
}) {
  const showTip = !phraseError && count > 0 && count < WORD_COUNT
  return (
    <>
      <Heading
        title="Enter your recovery phrase"
        sub="Paste all 24 words at once, or type them one by one. They're checked here on your device — never sent anywhere."
      />
      <PhraseGrid words={words} badIndex={badIndex} disabled={loading} onChange={onWordsChange} />
      <div className="flex items-center justify-between font-mono text-[13px]">
        {phraseError ? (
          <span
            role="alert"
            className="inline-flex items-center gap-1.75 text-destructive [&_svg]:size-3.5"
          >
            <AlertTriangle aria-hidden />
            {phraseError}
          </span>
        ) : (
          <span className="text-muted-foreground">
            <b className="font-medium text-foreground">{count}</b> / {WORD_COUNT} words
          </span>
        )}
        {showTip && <span className="text-(--zs-accent)">Tip: space jumps to the next word</span>}
      </div>
      <ActionRow>
        <Button
          variant="ghost"
          className={ACTION_BTN}
          onClick={onClear}
          disabled={count === 0 || loading}
        >
          Clear
        </Button>
        <Button
          className={ACTION_BTN}
          onClick={onContinue}
          disabled={count !== WORD_COUNT || loading}
          aria-busy={loading}
          data-testid="recover-submit-phrase"
        >
          {/* Label stays "Continue"; only the trailing icon swaps arrow→spinner
              so a sub-100ms loading flash isn't a jarring text+layout change. */}
          Continue
          {loading ? <Loader2 className="animate-spin" aria-hidden /> : <ArrowRight aria-hidden />}
        </Button>
      </ActionRow>
    </>
  )
}

/* ---- 1b. confirm current passkey (/migrate assertion entry) -------------- */

export function AssertionEntryScreen({
  loading,
  error,
  steer = null,
  onContinue,
}: {
  loading: boolean
  error: string | null
  // What to add above the raw line for a ceremony rejection: Android's
  // unreachable authenticator (adds its title) or iOS's cancel-or-WebView
  // ambiguity (hint only, since it may really have been a cancel).
  steer?: PasskeyFailureSteer | null
  onContinue: () => void
}) {
  return (
    <>
      <Heading
        title="Confirm your current account"
        sub="Verify the account you’re moving from with its passkey on this device. We’ll load it just long enough to move everything to a brand-new key."
      />
      <RecoveryCard glow>
        <CardLabel>How this works</CardLabel>
        <div className="flex flex-col gap-2.25">
          <SummaryLine>You approve a passkey prompt for your current account</SummaryLine>
          <SummaryLine>A fresh passkey is minted on this device to take over</SummaryLine>
          <SummaryLine>Funds and chat history move; the old account closes</SummaryLine>
        </div>
      </RecoveryCard>
      {error && (
        <PasskeyTile
          label={steer?.title ?? 'Couldn’t confirm. Try again.'}
          lead={steer?.lead}
          sentence={steer?.sentence}
          raw={error}
          terminal={steer?.terminal}
          action={steer?.action}
        />
      )}
      <ActionRow justify="end">
        <Button
          className={ACTION_BTN}
          onClick={onContinue}
          disabled={loading}
          aria-busy={loading}
          data-testid="migrate-verify-passkey"
        >
          <Fingerprint aria-hidden />
          Verify with your passkey
          {loading && <Loader2 className="animate-spin" aria-hidden />}
        </Button>
      </ActionRow>
    </>
  )
}

function SummaryLine({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2.5 text-[13.5px] text-[color-mix(in_srgb,var(--foreground)_85%,transparent)] [&_svg]:size-3.75 [&_svg]:text-(--zs-accent)">
      <CheckCircle2 aria-hidden />
      {children}
    </div>
  )
}

/* ---- 3a. nothing to recover ---------------------------------------------- */

export function EmptyScreen({
  address,
  solanaRead = false,
  onRetry,
}: {
  address: string
  /** Whether the Solana account was read too, so the copy can say it's empty. */
  solanaRead?: boolean
  onRetry: () => void
}) {
  return (
    <>
      <Heading
        title="Nothing to move here"
        sub={`That phrase is valid and resolves to a real address — but it holds no ALGO and no assets${solanaRead ? ', and nothing on Solana' : ''}. It may already have been recovered, or was never funded.`}
      />
      <RecoveryCard>
        <CardLabel>Derived address</CardLabel>
        <span
          data-testid="recover-source-address"
          className="font-mono text-[14px] leading-normal break-all"
        >
          {address}
        </span>
      </RecoveryCard>
      <ActionRow justify="end">
        <Button variant="outline" className={ACTION_BTN} onClick={onRetry}>
          Try a different phrase
        </Button>
      </ActionRow>
    </>
  )
}

/* ---- 3b. confirm the account --------------------------------------------- */

export function PreviewScreen({
  address,
  balance,
  holdings,
  backLabel,
  historyChoice,
  onHistoryChoiceChange,
  onDeviceAvailable,
  backupFileName,
  backupError,
  onBackupFile,
  onBack,
  onConfirm,
  solana,
  blocker,
}: {
  address: string
  balance: string
  holdings: string[]
  /**
   * Something else holding the move back, said in the caller's words; with
   * `onRetry` when checking again may clear it. Holds the confirm.
   * `checking`: the retry is under way.
   */
  blocker?: { message: string; onRetry?: () => void; checking?: boolean } | null
  /**
   * The source's Solana account, in a build with the Solana rail. `blocked`
   * says why the move can't take it now, which holds the confirm.
   */
  solana?: { address: string; holdings: string[]; blocked: string | null } | undefined
  backLabel: string
  historyChoice: 'on-device' | 'file'
  onHistoryChoiceChange: (choice: 'on-device' | 'file') => void
  // Whether on-device history is available (its profile DB was located on this
  // device). When false, only the uploaded-backup source can carry history.
  onDeviceAvailable: boolean
  backupFileName: string | null
  backupError: string | null
  onBackupFile: (file: File | null) => void
  onBack: () => void
  onConfirm: () => void
}) {
  return (
    <>
      <Heading
        title="Confirm the account"
        sub="This is the account you’re moving from. Check it’s the right one — the next step moves everything off it."
      />
      <RecoveryCard glow>
        <div className="flex items-center justify-between gap-3">
          <CardLabel>Account found</CardLabel>
          <span className="inline-flex items-center gap-1.75 rounded-full border border-[color-mix(in_srgb,var(--zs-accent)_35%,var(--zs-line))] px-2.5 py-1 font-mono text-[11.5px] text-(--zs-accent) [&_svg]:size-3.25">
            <CheckCircle2 aria-hidden />
            Verified on-device
          </span>
        </div>
        <span
          data-testid="recover-source-address"
          className="font-mono text-[14px] leading-normal break-all"
        >
          {address}
        </span>
        <dl className="grid grid-cols-[max-content_1fr] gap-x-5.5 gap-y-2.5 border-t border-(--zs-line-2) pt-1">
          <dt className="text-[13.5px] text-muted-foreground">Balance</dt>
          <dd className="m-0 text-right font-mono text-[14px] tabular-nums">{balance}</dd>
          <dt className="text-[13.5px] text-muted-foreground">Assets</dt>
          <dd className="m-0">
            <div className="flex flex-col items-end gap-1.75">
              {holdings.length === 0 ? (
                <span className="font-mono text-[14px] text-muted-foreground">(none)</span>
              ) : (
                holdings.map((holding) => (
                  <span
                    key={holding}
                    className="inline-flex items-center gap-2 font-mono text-[14px] tabular-nums [&_svg]:size-3.5 [&_svg]:text-(--zs-accent)"
                  >
                    <Coins aria-hidden />
                    {holding}
                  </span>
                ))
              )}
            </div>
          </dd>
        </dl>
      </RecoveryCard>

      {solana ? (
        <RecoveryCard>
          <CardLabel>Solana account</CardLabel>
          <span
            data-testid="recover-source-solana-address"
            className="font-mono text-[14px] leading-normal break-all"
          >
            {solana.address}
          </span>
          <div className="flex flex-col items-end gap-1.75 border-t border-(--zs-line-2) pt-2">
            {solana.holdings.length === 0 ? (
              <span className="font-mono text-[14px] text-muted-foreground">(none)</span>
            ) : (
              solana.holdings.map((holding) => (
                <span
                  key={holding}
                  data-testid="recover-source-solana-holding"
                  className="inline-flex items-center gap-2 font-mono text-[14px] tabular-nums [&_svg]:size-3.5 [&_svg]:text-(--zs-accent)"
                >
                  <Coins aria-hidden />
                  {holding}
                </span>
              ))
            )}
          </div>
        </RecoveryCard>
      ) : null}

      <HistorySourcePicker
        choice={historyChoice}
        onChange={onHistoryChoiceChange}
        onDeviceAvailable={onDeviceAvailable}
        backupFileName={backupFileName}
        backupError={backupError}
        onBackupFile={onBackupFile}
      />

      {blocker ? (
        <Notice variant="amber">
          <span className="flex flex-col items-start gap-2">
            {/* Polite: a retry that reads a different answer is announced. */}
            <span data-testid="recover-move-blocked" aria-live="polite">
              {blocker.message}
            </span>
            {blocker.onRetry ? (
              <Button
                variant="outline"
                size="sm"
                onClick={blocker.onRetry}
                disabled={blocker.checking}
                data-testid="recover-move-blocked-retry"
              >
                {blocker.checking ? 'Checking…' : 'Try again'}
              </Button>
            ) : null}
          </span>
        </Notice>
      ) : null}
      {solana?.blocked ? (
        <Notice variant="amber">
          <span data-testid="recover-solana-blocked">{solana.blocked}</span>
        </Notice>
      ) : solana ? (
        <Notice>
          The next step creates a <strong>new passkey</strong> on this device, then moves everything
          above into it. The Solana account moves first, in up to two transactions; if that fails,
          nothing on Algorand moves and you can try again. The Algorand account then moves in a{' '}
          <strong>single atomic transaction</strong>.
        </Notice>
      ) : (
        <Notice>
          The next step creates a <strong>new passkey</strong> on this device, then moves every
          position above into it in a <strong>single atomic transaction</strong>. If any part fails,
          nothing moves — your funds stay where they are.
        </Notice>
      )}
      <ActionRow>
        <Button variant="ghost" className={ACTION_BTN} onClick={onBack}>
          {backLabel}
        </Button>
        <Button
          className={ACTION_BTN}
          onClick={onConfirm}
          disabled={Boolean(solana?.blocked) || Boolean(blocker)}
          data-testid="recover-confirm"
        >
          <Lock aria-hidden />
          Create passkey &amp; move
        </Button>
      </ActionRow>
    </>
  )
}

/* ---- history-source picker (preview sub-control) ------------------------- */

function HistorySourcePicker({
  choice,
  onChange,
  onDeviceAvailable,
  backupFileName,
  backupError,
  onBackupFile,
}: {
  choice: 'on-device' | 'file'
  onChange: (choice: 'on-device' | 'file') => void
  onDeviceAvailable: boolean
  backupFileName: string | null
  backupError: string | null
  onBackupFile: (file: File | null) => void
}) {
  return (
    <RecoveryCard>
      <CardLabel>Chat history</CardLabel>
      <p className="-mt-1 text-[13px] leading-normal text-muted-foreground">
        Your conversations move to the new account too. Choose where to read them from.
      </p>
      <div className="flex flex-col gap-2.5">
        <HistoryOption
          icon={HardDrive}
          selected={choice === 'on-device'}
          disabled={!onDeviceAvailable}
          title="This device"
          desc={
            onDeviceAvailable
              ? 'Read your chats from this device’s encrypted store.'
              : 'No chats for this account were found on this device.'
          }
          onSelect={() => onChange('on-device')}
        />
        <HistoryOption
          icon={Upload}
          selected={choice === 'file'}
          title="Upload a backup file"
          desc="Use a “Back up chats” file exported from your account."
          onSelect={() => onChange('file')}
        />
      </div>
      {choice === 'file' && (
        <div className="flex flex-col gap-2">
          <label className="inline-flex w-fit cursor-pointer items-center gap-2 rounded-full border border-(--zs-line) bg-card px-4 py-2 text-[13px] font-medium hover:border-(--zs-accent) [&_svg]:size-3.75">
            <Upload aria-hidden />
            {backupFileName ? 'Choose a different file' : 'Choose backup file'}
            <input
              type="file"
              accept="application/json,.json"
              className="hidden"
              data-testid="migrate-backup-file"
              onChange={(e) => onBackupFile(e.target.files?.[0] ?? null)}
            />
          </label>
          {backupFileName && !backupError && (
            <span className="inline-flex items-center gap-1.75 font-mono text-[12.5px] text-(--zs-accent) [&_svg]:size-3.25">
              <CheckCircle2 aria-hidden />
              {backupFileName}
            </span>
          )}
          {backupError && (
            <span
              role="alert"
              className="inline-flex items-center gap-1.75 font-mono text-[12.5px] text-destructive [&_svg]:size-3.25"
            >
              <AlertTriangle aria-hidden />
              {backupError}
            </span>
          )}
        </div>
      )}
    </RecoveryCard>
  )
}

function HistoryOption({
  icon: Icon,
  selected,
  disabled = false,
  title,
  desc,
  onSelect,
}: {
  icon: typeof HardDrive
  selected: boolean
  disabled?: boolean
  title: string
  desc: string
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onSelect}
      aria-pressed={selected}
      className={cn(
        'flex items-start gap-3 rounded-[14px] border px-4 py-3 text-left transition-colors [&_svg]:size-4.5',
        selected
          ? 'border-(--zs-accent) bg-[color-mix(in_srgb,var(--zs-accent)_8%,transparent)]'
          : 'border-(--zs-line) hover:border-[color-mix(in_srgb,var(--zs-accent)_45%,var(--zs-line))]',
        disabled && 'cursor-not-allowed opacity-50 hover:border-(--zs-line)',
      )}
    >
      <span
        className={cn('mt-0.5 shrink-0', selected ? 'text-(--zs-accent)' : 'text-muted-foreground')}
      >
        <Icon aria-hidden />
      </span>
      <span className="flex flex-col gap-0.5">
        <span className="text-[14px] font-semibold">{title}</span>
        <span className="text-[12.5px] leading-[1.45] text-muted-foreground">{desc}</span>
      </span>
    </button>
  )
}

/* ---- 4 & 5. minting / sweeping ------------------------------------------- */

export function StatusScreen({
  stage,
  sourceShort,
  destShort,
}: {
  stage: 'minting' | 'sweeping'
  sourceShort: string
  destShort: string
}) {
  return (
    <StatusBlock
      title={stage === 'sweeping' ? 'Moving your funds & history' : 'Creating your new passkey'}
      sub={
        stage === 'sweeping'
          ? 'Moving your funds to your new account, then bringing your chats across.'
          : "Approve the passkey prompt on this device. We'll fund the new account, then submit the move."
      }
      acctLine={stage === 'sweeping' ? `${sourceShort} → ${destShort}` : undefined}
    >
      <FlowDiagram stage={stage} />
    </StatusBlock>
  )
}

/* ---- 6. success ----------------------------------------------------------- */

export function DoneScreen({
  destShort,
  assetsMoved,
  round,
  txShort,
  txUrl,
  solanaMoved,
  onFinish,
}: {
  destShort: string
  /** Null when the old account held nothing on Algorand, so no group was sent. */
  assetsMoved: string | null
  round: string | null
  txShort: string | null
  txUrl: string | null
  /** What moved on Solana, when the old account held anything there. */
  solanaMoved?: string | undefined
  onFinish: () => void
}) {
  return (
    <>
      <div className="flex flex-col gap-3">
        <span className="inline-flex items-center gap-2.25 font-mono text-[12px] tracking-[0.14em] text-(--zs-accent) uppercase">
          <span className="size-2 rounded-full bg-(--zs-accent) shadow-[0_0_9px_1px_var(--zs-accent)]" />
          Move confirmed
        </span>
        <h2 className="font-heading text-[25px] leading-[1.1] font-bold tracking-[-0.02em] @max-[1023px]:text-[24px]">
          Your account moved successfully.
        </h2>
        <p className="text-[14.5px] leading-normal text-muted-foreground">
          Everything now lives on a fresh passkey on this device. The old account is closed.
        </p>
      </div>
      <RecoveryCard>
        <dl className="flex flex-col">
          <LedgerRow label="New account" value={destShort} />
          {assetsMoved !== null ? <LedgerRow label="Assets moved" value={assetsMoved} /> : null}
          {solanaMoved ? <LedgerRow label="Moved on Solana" value={solanaMoved} /> : null}
          {round !== null ? <LedgerRow label="Confirmed round" value={round} /> : null}
          {txUrl !== null && txShort !== null ? (
            <LedgerRow
              label="Transaction"
              value={
                <a
                  href={txUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.75 text-(--zs-accent) hover:underline hover:underline-offset-2 [&_svg]:size-3.25"
                >
                  {txShort}
                  <ExternalLink aria-hidden />
                </a>
              }
            />
          ) : null}
          <LedgerRow
            label="Old account"
            value={
              <span className="inline-flex items-center gap-1.75 whitespace-nowrap text-(--zs-accent) [&_svg]:size-3.25">
                <CheckCircle2 aria-hidden />
                Closed
              </span>
            }
          />
        </dl>
      </RecoveryCard>
      <Notice variant="amber">
        Your account is now anchored to the passkey you just created. Open{' '}
        <strong>Settings → Recovery</strong> to save a fresh 24-word phrase — the one you just
        pasted no longer controls this account.
      </Notice>
      <ActionRow justify="end">
        <Button className={ACTION_BTN} onClick={onFinish}>
          Continue to chat
          <ArrowRight aria-hidden />
        </Button>
      </ActionRow>
    </>
  )
}

function LedgerRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-(--zs-line-2) py-3 text-[13.5px] last:border-0">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      {/* min-w-0 + wrap-break-word lets a long value (e.g. "… ALGO · … USDC")
          wrap at spaces on narrow screens instead of breaking mid-token; icon
          rows carry their own inline-flex wrapper so the dd stays plain text. */}
      <dd className="m-0 min-w-0 text-right font-mono text-[13.5px] wrap-break-word">{value}</dd>
    </div>
  )
}

/* ---- 7. error ------------------------------------------------------------- */

export function ErrorScreen({
  message,
  steer,
  partial,
  onRetry,
}: {
  message: string
  // Set when the default sub's "the new passkey exists and you're signed in,
  // so you can try the move again" would mislead — create() failed outright, or
  // the manager cannot do PRF and will fail identically next time. `terminal`
  // is what stops the primary offering a retry; see mintFailureSteer.
  steer?: PasskeyFailureSteer
  // What already moved, when part of the move went through: the screen then
  // says that instead of "nothing moved".
  partial?: string | undefined
  onRetry: () => void
}) {
  if (partial) {
    return (
      <>
        <Heading title="The move didn't finish" sub={partial} />
        <RecoveryCard>
          <CardLabel>What happened</CardLabel>
          <pre className="m-0 max-h-37.5 overflow-auto rounded-[11px] bg-[color-mix(in_srgb,var(--muted)_50%,transparent)] p-4 font-mono text-[12.5px] leading-normal whitespace-pre-wrap wrap-break-word text-[color-mix(in_srgb,var(--foreground)_85%,transparent)]">
            {message}
          </pre>
        </RecoveryCard>
        <ActionRow justify="end">
          <Button className={ACTION_BTN} onClick={onRetry} data-testid="recover-retry">
            Finish the move
          </Button>
        </ActionRow>
      </>
    )
  }
  return (
    <>
      <Heading
        title={steer?.title ?? "The move didn't go through"}
        sub={
          steer ? (
            <>
              Your funds are safe — nothing moved.{' '}
              {steer.lead ? (
                <span className="font-semibold text-foreground">{steer.lead} </span>
              ) : null}
              <MenuChipText sentence={steer.sentence} />
            </>
          ) : (
            "Your funds are safe — nothing moved. The new passkey exists and you're signed in, so you can try the move again."
          )
        }
      >
        {steer?.action === 'copy-link' ? <CopyPageLinkButton className="mt-1" /> : null}
      </Heading>
      <RecoveryCard>
        <CardLabel>What happened</CardLabel>
        <pre className="m-0 max-h-37.5 overflow-auto rounded-[11px] bg-[color-mix(in_srgb,var(--muted)_50%,transparent)] p-4 font-mono text-[12.5px] leading-normal whitespace-pre-wrap wrap-break-word text-[color-mix(in_srgb,var(--foreground)_85%,transparent)]">
          {message}
        </pre>
      </RecoveryCard>
      <Notice>
        An atomic group either fully confirms or does nothing. Because this one didn&rsquo;t
        confirm, your original account still holds <strong>everything</strong>.
      </Notice>
      <ActionRow justify="end">
        <Button className={ACTION_BTN} onClick={onRetry}>
          {steer?.terminal ? 'Start over' : 'Try the move again'}
        </Button>
      </ActionRow>
    </>
  )
}
