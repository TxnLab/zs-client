// The accounts an earlier version gave apps, in Settings → App accounts, with
// the one thing left to do with them: switch one off, which brings back what
// is in it. No new ones are made, so the block is there only while this device
// lists one that still holds something or could not be read.

import { useEffect, useSyncExternalStore, type ReactNode } from 'react'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'

import { Button } from '@/components/ui/button'

import { Fieldset } from '../../chat/settings/setting-row'
import { formatUsdExact } from '../amount'
import {
  CONTROL_LABEL,
  SWITCHED_OFF,
  rowView,
  switchOffCopy,
  unreadOffEmptyLine,
  type RowControl,
  type RowView,
} from '../app-row-copy'
import { loadAppEntries, readAppRow, type AppEntry, type AppRow } from '../app-rows'
import { ConnectWrongNetworkError } from '../chain'
import { AccountChangedError } from '../fund'
import { getGrantRuns, grantRunning, subscribeGrantRuns } from '../grant-runs'
import { noteCardRead, readOffEmptyCards } from '../off-empty-cards'
import {
  getRevokeState,
  holdRevokeResults,
  revokeProgress,
  revokeRunning,
  revokeSettledAt,
  startRevoke,
  subscribeRevoke,
  type StartRevokeArgs,
} from '../revoke-store'
import { WRONG_NETWORK_COPY } from '../top-up-copy'
import type { GrantListProps } from './grant-list'
import { RevokeDialog } from './revoke-dialog'
import { Origin, hostOf, shortAddress } from './shell'
import { useRowDialog } from './use-row-dialog'

const NOTE = 'text-[12.5px] leading-[1.55] text-muted-foreground'
const TRY_AGAIN = 'h-auto px-1.5 py-0.5 text-[12.5px]'
const CONTROL = 'h-auto px-2.5 py-0.5 text-[12.5px]'

const isWrongNetwork = (err: unknown) => err instanceof ConnectWrongNetworkError

// A node on another network and a switched account answer the same way every
// time; anything else may be a node that blinked.
function retryRead(count: number, err: unknown): boolean {
  if (err instanceof AccountChangedError || isWrongNetwork(err)) return false
  return count < 2
}

/** A row's card and session as Switch off was pressed: what its run runs with. */
type RevokeArgs = Omit<StartRevokeArgs, 'onSettled'>

const cardOf = (args: RevokeArgs) => args.cardAddress

export function OldAccountList({
  client,
  sign,
  mainAddress,
  credentialId,
  network,
}: GrantListProps) {
  const queryClient = useQueryClient()
  const revokes = useSyncExternalStore(subscribeRevoke, getRevokeState, getRevokeState)
  const runs = useSyncExternalStore(subscribeGrantRuns, getGrantRuns, getGrantRuns)
  // A run's result shows while this section is up; closing it drops the
  // results, and the next open shows only what the chain says.
  useEffect(() => holdRevokeResults(), [])

  const list = useQuery({
    // Reads IndexedDB and the worker only; paused offline it would hang on its loading text.
    networkMode: 'always',
    queryKey: ['connect-apps', credentialId, mainAddress, network],
    staleTime: 0,
    retry: false,
    queryFn: () => loadAppEntries({ client, mainAddress, credentialId, network }),
  })
  const entries = list.data
  // One query per row, so a failed read blanks only its own row. They are run
  // here rather than inside each row so the block can tell when none is left
  // without the rows reporting up through effects.
  const rows = useQueries({
    queries: (entries ?? []).map((entry) => ({
      queryKey: [
        'connect-app-row',
        network,
        entry.app.cardAddress,
        entry.tombstoneAddress,
        mainAddress,
      ],
      // Offline the read must run and fail, so the row shows its error, not a paused spinner.
      networkMode: 'always' as const,
      staleTime: 0,
      retry: retryRead,
      retryDelay: 500,
      // Keys that do not match, or could not be derived, are decided before
      // any read, and never read for.
      enabled: !entry.mismatch && !entry.unread,
      queryFn: async () => {
        const row = await readAppRow({
          cardAddress: entry.app.cardAddress,
          tombstoneAddress: entry.tombstoneAddress,
          mainAddress,
          network,
        })
        // Here, once per read that succeeded, and never from a render.
        noteCardRead(network, mainAddress, entry.app.cardAddress, row.state)
        return row
      },
    })),
  })

  // Either kind of run holds every row's controls: one Connect run at a time
  // per account, and startRevoke knows nothing of the grants' runs.
  const running = revokeRunning(revokes, mainAddress) || grantRunning(runs, mainAddress)
  // Read again at or past the floor the run raised, so the row shows what the
  // run did and never the state before it.
  const reread = (onNetwork: typeof network, cardAddress: string) => {
    void queryClient.invalidateQueries({
      queryKey: ['connect-app-row', onNetwork, cardAddress],
    })
    void queryClient.invalidateQueries({ queryKey: ['connect-apps', credentialId] })
  }
  const revokeArgs = (entry: AppEntry): RevokeArgs => ({
    origin: entry.app.origin,
    generation: entry.app.generation,
    cardAddress: entry.app.cardAddress,
    mainAddress,
    network,
    client,
    sign,
  })
  const start = (args: RevokeArgs) =>
    startRevoke({ ...args, onSettled: () => reread(args.network, args.cardAddress) })
  const confirming = useRowDialog<RevokeArgs>(
    network,
    mainAddress,
    entries?.map((e) => e.app.cardAddress),
    cardOf,
  )
  const onControl = (entry: AppEntry, control: RowControl) => {
    // Switch off asks first: its run writes the record, which costs ALGO that
    // never comes back, and it is offered exactly while the record is not yet
    // written (a held card's included). Get the rest back runs at once: the
    // record is written, and it moves only the user's own money to the user;
    // starting in the click's own handler, it acts on the row and network the
    // user pressed it on.
    if (control === 'switch-off') confirming.setOpened(revokeArgs(entry))
    else start(revokeArgs(entry))
  }

  // The cards this device last read as switched off and empty
  // (../off-empty-cards), looked up only once a read has failed: nothing else
  // asks. Read in the render, so it holds what this tab's own reads just wrote.
  const offEmptyBefore = rows.some((query) => query.error)
    ? readOffEmptyCards(network, mainAddress)
    : null
  // A failed read cannot say the card is empty, so it is never left out. But
  // most records on a device that has used Connect for a while are apps
  // switched off and emptied, and offline each drew its own error row. One
  // that was switched off and empty at this device's last read is counted in
  // a line under the list instead. Not one whose earlier read in this session
  // shows a row: a run's result stays where the user saw it.
  const folded = (entries ?? []).flatMap((entry, i) => {
    const query = rows[i]
    const error = query?.error ?? null
    if (error === null || entry.mismatch || entry.unread) return []
    if (!offEmptyBefore?.has(entry.app.cardAddress)) return []
    const data = query.data
    const drawn =
      data !== undefined && !rowView(data, revokeProgress(revokes, entry.app.cardAddress)).hidden
    return drawn ? [] : [{ card: entry.app.cardAddress, query, error }]
  })
  const foldedCards = new Set(folded.map((f) => f.card))

  // An entry whose first read has not landed shows nothing: most records on a
  // device that has used Connect for a while are apps switched off and
  // emptied, and a row for each, there until its read hides it, would flash
  // the whole history past before the real list. Whatever is known shows at
  // once: a failed read or a mismatch, and a row with data, read again or not.
  const shown = (entries ?? []).flatMap((entry, i) => {
    if (foldedCards.has(entry.app.cardAddress)) return []
    const query = rows[i]
    const error = query?.error ?? null
    const data = query?.data
    const view =
      data && !entry.mismatch && !entry.unread && !error
        ? rowView(data, revokeProgress(revokes, entry.app.cardAddress))
        : null
    const known = entry.mismatch || entry.unread || error !== null
    if (view ? view.hidden : !known) return []
    return [{ entry, query, error, view }]
  })
  // Said even with no row to show: a read can take tens of seconds on a slow
  // node, and an account holding money must not be missing from a section that
  // looks complete.
  const waiting = (entries ?? []).some(
    (entry, i) =>
      !entry.mismatch && !entry.unread && rows[i]?.data === undefined && !rows[i]?.error,
  )

  if (list.isError) {
    // The list of apps above says the same of a switched account.
    if (list.error instanceof AccountChangedError) return null
    return (
      <div className="flex flex-col items-start gap-2">
        <p className="text-[12.5px] text-foreground">
          Could not read the apps saved on this device.
        </p>
        <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
          Try again
        </Button>
      </div>
    )
  }
  if (shown.length === 0 && folded.length === 0 && !waiting) return null

  const confirmRow = confirming.index >= 0 ? rows[confirming.index]?.data : undefined
  return (
    <Fieldset title="Accounts from an earlier version">
      <p className={NOTE}>
        ZeroSignal used to give each app an account of its own, which the app controls. An app that
        still uses one keeps working. Switch it off to get back what is in it.
      </p>
      {/* No rows when every account that could not be read is in the line below. */}
      {shown.length > 0 ? (
        <div
          data-testid="app-accounts-list"
          className="flex flex-col divide-y divide-border rounded-2xl border border-border"
        >
          {shown.map(({ entry, query, error, view }) => (
            <AppRowView
              key={entry.app.cardAddress}
              entry={entry}
              row={query?.data}
              view={view}
              fetching={query?.isFetching ?? false}
              stale={(query?.dataUpdatedAt ?? 0) < revokeSettledAt(revokes, entry.app.cardAddress)}
              error={error}
              running={running}
              onRetry={() => void query?.refetch()}
              // Keys that could not be derived are derived again with the list.
              onRetryKeys={() => void list.refetch()}
              retryingKeys={list.isFetching}
              onControl={(control) => onControl(entry, control)}
            />
          ))}
        </div>
      ) : null}
      {waiting ? <p className={NOTE}>Reading these accounts…</p> : null}
      {folded.length > 0 ? (
        <div
          data-testid="app-accounts-unread-off-empty"
          className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 ${NOTE}`}
        >
          <span>
            {/* With no row above to say why, the line has to. */}
            {shown.length === 0 && folded.some((f) => isWrongNetwork(f.error))
              ? WRONG_NETWORK_COPY
              : unreadOffEmptyLine(folded.length)}
          </span>
          <Button
            variant="ghost"
            size="sm"
            className={TRY_AGAIN}
            onClick={() => folded.forEach((f) => void f.query.refetch())}
          >
            Try again
          </Button>
        </div>
      ) : null}
      <RevokeDialog
        open={confirming.index >= 0}
        onOpenChange={(open) => {
          if (!open) confirming.setOpened(null)
        }}
        copy={
          confirming.opened && confirmRow
            ? switchOffCopy(hostOf(confirming.opened.origin), confirmRow)
            : null
        }
        onConfirm={() => {
          // With the args Switch off was pressed with, never this render's
          // network or session.
          if (confirming.opened) start(confirming.opened)
          confirming.setOpened(null)
        }}
      />
    </Fieldset>
  )
}

function AppRowView({
  entry,
  row,
  view,
  fetching,
  stale,
  error,
  running,
  onRetry,
  onRetryKeys,
  retryingKeys,
  onControl,
}: {
  entry: AppEntry
  row: AppRow | undefined
  /** What the row's read says to show; null for a mismatch, unread keys or a failed read. */
  view: RowView | null
  fetching: boolean
  /** The row was read before this card's last run settled. */
  stale: boolean
  error: Error | null
  /** A run of either kind for this account is under way, on this row or another. */
  running: boolean
  onRetry: () => void
  onRetryKeys: () => void
  retryingKeys: boolean
  onControl: (control: RowControl) => void
}) {
  const label = hostOf(entry.app.origin)
  // Only short status shares the origin's line. A sentence beside it never
  // wraps in a shrink-0 column, so the origin takes all the shrinking instead;
  // the controls sit on the line below for the same reason.
  let side: ReactNode = null
  if (view?.side === 'balance' && row) {
    side = <span>${formatUsdExact(row.usdc)}</span>
  } else if (view?.side === 'switched-off') {
    side = <span>{SWITCHED_OFF}</span>
  }
  let detail: ReactNode = null
  if (entry.mismatch) {
    detail = <span>Couldn’t check this app’s account.</span>
  } else if (entry.unread) {
    detail = (
      <>
        <span>Couldn’t read this account.</span>
        <Button
          variant="ghost"
          size="sm"
          className={TRY_AGAIN}
          disabled={retryingKeys}
          onClick={onRetryKeys}
        >
          Try again
        </Button>
      </>
    )
  } else if (error) {
    detail = (
      <>
        <span>{isWrongNetwork(error) ? WRONG_NETWORK_COPY : 'Couldn’t read this account.'}</span>
        <Button variant="ghost" size="sm" className={TRY_AGAIN} onClick={onRetry}>
          Try again
        </Button>
      </>
    )
  } else if (view) {
    // A row read before the run settled still offers what the card offered
    // then: "Switch off" beside "came back to your balance". Nothing is
    // offered until the row has been read again.
    const control = stale ? null : view.control
    detail =
      view.detail || control || view.working ? (
        <>
          {view.detail ? <span>{view.detail}</span> : null}
          {view.working ? (
            <span role="status" className="text-foreground">
              {view.working}
            </span>
          ) : control ? (
            <Button
              variant="outline"
              size="sm"
              className={CONTROL}
              // While the row is being read again, what it offers may be a
              // moment old.
              disabled={running || fetching}
              // Every row's button says the same; the name says whose it is.
              aria-label={`${CONTROL_LABEL[control]} ${label}`}
              onClick={() => onControl(control)}
            >
              {CONTROL_LABEL[control]}
            </Button>
          ) : null}
        </>
      ) : null
  }
  return (
    <div
      data-testid={`app-account-row-${entry.app.cardAddress}`}
      className="flex flex-col gap-1 px-3.5 py-3 text-sm"
    >
      <div
        data-testid={`app-account-row-head-${entry.app.cardAddress}`}
        className="flex items-center justify-between gap-3"
      >
        <div className="flex min-w-0 flex-col gap-0.5">
          <Origin origin={entry.app.origin} />
          <span className="text-[12.5px] text-muted-foreground">
            {shortAddress(entry.app.cardAddress)}
          </span>
        </div>
        {side ? <div className="shrink-0 text-right">{side}</div> : null}
      </div>
      {detail ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px] leading-[1.55] text-muted-foreground">
          {detail}
        </div>
      ) : null}
      {view?.failure ? (
        <p role="alert" className="text-[12.5px] leading-[1.55] text-foreground">
          {view.failure}
        </p>
      ) : null}
    </div>
  )
}
