// Settings → App accounts: the apps this device has a record of connecting,
// each with the account it was given, the Top up that adds to that account,
// and the switch that turns an app off and brings what is in its account
// back. Loaded lazily behind the literal VITE_ZS_CONNECT flag
// (settings-modal), so a build without it carries none of this.

import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'

import { Button } from '@/components/ui/button'

import { resolveAlgodConfig, type Network } from '../../algorand/algod'
import type { SessionClient } from '../../auth/session-client'
import { useSession } from '../../auth/session-provider'
import { Fieldset } from '../../chat/settings/setting-row'
import { getRail } from '../../rail/rail'
import { formatUsdExact } from '../amount'
import {
  CONTROL_LABEL,
  SWITCHED_OFF,
  rowView,
  unreadOffEmptyLine,
  type RowControl,
  type RowView,
  type TopUpContext,
} from '../app-row-copy'
import { loadAppEntries, readAppRow, type AppEntry, type AppRow } from '../app-rows'
import { ConnectWrongNetworkError } from '../chain'
import { AccountChangedError } from '../fund'
import { noteCardRead, readOffEmptyCards } from '../off-empty-cards'
import { connectOriginAllowed, connectOriginPolicy } from '../origin-policy'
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
import { TOP_UP_LABEL } from '../top-up-copy'
import {
  getTopUpState,
  holdTopUpResults,
  startTopUp,
  subscribeTopUp,
  topUpProgress,
  topUpRunning,
  topUpSettledAt,
  type TopUpFundArgs,
} from '../top-up-store'
import { RevokeDialog } from './revoke-dialog'
import { TopUpDialog } from './top-up-dialog'
import { Origin, shortAddress } from './shell'

const NOTE = 'text-[12.5px] leading-[1.55] text-muted-foreground'
const TRY_AGAIN = 'h-auto px-1.5 py-0.5 text-[12.5px]'
const CONTROL = 'h-auto px-2.5 py-0.5 text-[12.5px]'

// The sentence the approval popup uses for the same condition.
const WRONG_NETWORK =
  'Your Algorand node setting points at another network. Change it in Settings, then try again.'

const isWrongNetwork = (err: unknown) => err instanceof ConnectWrongNetworkError

// A node on another network and a switched account answer the same way every
// time; anything else may be a node that blinked.
function retryRead(count: number, err: unknown): boolean {
  if (err instanceof AccountChangedError || isWrongNetwork(err)) return false
  return count < 2
}

const originLabel = (origin: string) => origin.replace(/^https:\/\//, '')

export function AppAccountsSection() {
  const session = useSession()
  const { client, address, credentialId, sign } = session
  if (!client || !address || !credentialId) return null
  if (getRail(credentialId) !== 'algorand') {
    return (
      <section data-testid="settings-app-accounts-section" className="flex flex-col gap-6">
        <p className={NOTE}>
          This passkey pays on Solana. Apps can only connect to an account that pays on Algorand.
        </p>
      </section>
    )
  }
  return (
    <AppList
      client={client}
      sign={sign}
      mainAddress={address}
      credentialId={credentialId}
      network={resolveAlgodConfig().network}
    />
  )
}

/** A row's card and session as Switch off was pressed: what its run runs with. */
type RevokeArgs = Omit<StartRevokeArgs, 'onSettled'>

/**
 * A dialog a row opened, held by the args it was opened with, and the index of
 * that row in the current list (-1 while it is not there).
 *
 * Matched by account as well as card: the session can change in another tab,
 * and a row read for another account carries that account's figures, not the
 * ones the run was captured for. By network too, though the network is the
 * build's and no setting moves it today: a card's address is the same on
 * every network, so were it ever a setting, the twin row in the other
 * network's list would not be the card the dialog was opened for. By card,
 * not by object: the list is read again on focus, and a new array under an
 * open dialog must not close it.
 *
 * It closes for good when the section's account or network moves, or when a
 * list read drops its entry: kept, it would open again by itself when the
 * session moved back or a later read brought the entry back.
 *
 * Network and account are checked twice on purpose. In `gone` they close the
 * dialog for good the moment either moves, before the new list has loaded;
 * without that, moving back before that list loads would open the dialog
 * again. In `index` they keep the dialog from being rendered open over the
 * other row for the one commit before that effect runs. Only the first is a
 * rule a test can see; the second costs nothing.
 */
function useRowDialog<T extends { network: Network; cardAddress: string; mainAddress: string }>(
  network: Network,
  mainAddress: string,
  entries: AppEntry[] | undefined,
) {
  const [opened, setOpened] = useState<T | null>(null)
  const moved =
    opened !== null && (opened.network !== network || opened.mainAddress !== mainAddress)
  const index =
    opened && !moved
      ? (entries ?? []).findIndex((e) => e.app.cardAddress === opened.cardAddress)
      : -1
  const gone = opened !== null && (moved || (entries !== undefined && index < 0))
  useEffect(() => {
    if (gone) setOpened(null)
  }, [gone])
  return { opened, setOpened, index }
}

function AppList({
  client,
  sign,
  mainAddress,
  credentialId,
  network,
}: {
  client: SessionClient
  sign: (message: Uint8Array) => Promise<Uint8Array>
  mainAddress: string
  credentialId: string
  network: Network
}) {
  const queryClient = useQueryClient()
  const revokes = useSyncExternalStore(subscribeRevoke, getRevokeState, getRevokeState)
  const topUps = useSyncExternalStore(subscribeTopUp, getTopUpState, getTopUpState)
  // A run's result shows while this section is up; closing it drops the
  // results, and the next open shows only what the chain says.
  useEffect(() => holdRevokeResults(), [])
  useEffect(() => holdTopUpResults(), [])

  const list = useQuery({
    // Reads IndexedDB and the worker only; paused offline it would hang on its loading text.
    networkMode: 'always',
    queryKey: ['connect-apps', credentialId, mainAddress, network],
    // A record the popup, another tab, wrote a moment ago must show.
    staleTime: 0,
    retry: false,
    queryFn: () => loadAppEntries({ client, mainAddress, credentialId, network }),
  })
  const entries = list.data
  // One query per row, so a failed read blanks only its own row. They are run
  // here rather than inside each row so the empty state can see them all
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
  // per account, and startRevoke knows nothing of top-ups.
  const running = revokeRunning(revokes, mainAddress) || topUpRunning(topUps, mainAddress)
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
  // The row's card and session as each dialog opened on them: what the
  // top-up reads with, and what either run runs with.
  const confirming = useRowDialog<RevokeArgs>(network, mainAddress, entries)
  const toppingUp = useRowDialog<TopUpFundArgs>(network, mainAddress, entries)
  const fundArgs = (entry: AppEntry): TopUpFundArgs => ({
    origin: entry.app.origin,
    generation: entry.app.generation,
    cardAddress: entry.app.cardAddress,
    mainAddress,
    credentialId,
    network,
    client,
    sign,
  })
  const policy = connectOriginPolicy()
  const topUpContext = (entry: AppEntry): TopUpContext => {
    const card = entry.app.cardAddress
    return {
      originAllowed: connectOriginAllowed(entry.app.origin, policy, network),
      progress: topUpProgress(topUps, card),
      newer: topUpSettledAt(topUps, card) > revokeSettledAt(revokes, card) ? 'top-up' : 'revoke',
    }
  }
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

  // Only when every entry is known to be nothing: a row still loading, failed
  // or mismatched is unknown, and unknown never reads as "no apps". A row
  // switched off in this session stays until Settings closes.
  const allHidden =
    entries !== undefined &&
    entries.every((entry, i) => {
      const data = rows[i]?.data
      if (entry.mismatch || entry.unread || data === undefined) return false
      return rowView(data, revokeProgress(revokes, entry.app.cardAddress), topUpContext(entry))
        .hidden
    })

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
      data !== undefined &&
      !rowView(data, revokeProgress(revokes, entry.app.cardAddress), topUpContext(entry)).hidden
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
        ? rowView(data, revokeProgress(revokes, entry.app.cardAddress), topUpContext(entry))
        : null
    const known = entry.mismatch || entry.unread || error !== null
    if (view ? view.hidden : !known) return []
    return [{ entry, query, error, view }]
  })
  // A list with rows still says when more are to come: a read can take tens
  // of seconds on a slow node, and an app holding money must not be missing
  // from a list that looks complete.
  const waiting = (entries ?? []).some(
    (entry, i) =>
      !entry.mismatch && !entry.unread && rows[i]?.data === undefined && !rows[i]?.error,
  )

  return (
    <section data-testid="settings-app-accounts-section" className="flex flex-col gap-6">
      <p className={NOTE}>
        Apps you gave an account of their own to pay for ZeroSignal chats. An app can spend what is
        in its account and nothing else.
      </p>
      <Fieldset title="Apps">
        {list.isError ? (
          <div className="flex flex-col items-start gap-2">
            <p className="text-[12.5px] text-foreground">
              {list.error instanceof AccountChangedError
                ? 'Your ZeroSignal account changed in another tab. Close Settings and open it again.'
                : 'Could not read the apps saved on this device.'}
            </p>
            {list.error instanceof AccountChangedError ? null : (
              <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
                Try again
              </Button>
            )}
          </div>
        ) : allHidden ? (
          <p className={NOTE} data-testid="app-accounts-empty">
            No apps have an account. An app asks for one when you connect it to ZeroSignal.
          </p>
        ) : entries === undefined || (shown.length === 0 && folded.length === 0) ? (
          <p className={NOTE}>Reading your apps…</p>
        ) : (
          <>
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
                    stale={
                      (query?.dataUpdatedAt ?? 0) <
                      Math.max(
                        revokeSettledAt(revokes, entry.app.cardAddress),
                        topUpSettledAt(topUps, entry.app.cardAddress),
                      )
                    }
                    error={error}
                    running={running}
                    onRetry={() => void query?.refetch()}
                    // Keys that could not be derived are derived again with the list.
                    onRetryKeys={() => void list.refetch()}
                    retryingKeys={list.isFetching}
                    onControl={(control) => onControl(entry, control)}
                    onTopUp={() => toppingUp.setOpened(fundArgs(entry))}
                  />
                ))}
              </div>
            ) : null}
            {waiting ? <p className={NOTE}>Reading your apps…</p> : null}
            {folded.length > 0 ? (
              <div
                data-testid="app-accounts-unread-off-empty"
                className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 ${NOTE}`}
              >
                <span>
                  {/* With no row above to say why, the line has to. */}
                  {shown.length === 0 && folded.some((f) => isWrongNetwork(f.error))
                    ? WRONG_NETWORK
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
          </>
        )}
      </Fieldset>
      {/* In the empty state too: a second device starts with no list. */}
      {entries !== undefined ? (
        <p className={NOTE}>
          This list is kept on this device. An app you connected on another device shows up here
          after you connect it again on this one.
        </p>
      ) : null}
      <RevokeDialog
        open={confirming.index >= 0}
        onOpenChange={(open) => {
          if (!open) confirming.setOpened(null)
        }}
        originLabel={confirming.opened ? originLabel(confirming.opened.origin) : ''}
        row={confirming.index >= 0 ? (rows[confirming.index]?.data ?? null) : null}
        onConfirm={() => {
          // With the args Switch off was pressed with, never this render's
          // network or session.
          if (confirming.opened) start(confirming.opened)
          confirming.setOpened(null)
        }}
      />
      <TopUpDialog
        open={toppingUp.index >= 0}
        onOpenChange={(open) => {
          if (!open) toppingUp.setOpened(null)
        }}
        originLabel={toppingUp.opened ? originLabel(toppingUp.opened.origin) : ''}
        fund={toppingUp.opened}
        onConfirm={({ fund, addUsdc, ceiling }) => {
          // With what the dialog read and priced, never with this render's
          // network or session: the ceiling holds only for those.
          startTopUp({
            ...fund,
            rail: getRail(fund.credentialId),
            addUsdc,
            ceiling,
            onSettled: () => reread(fund.network, fund.cardAddress),
          })
          toppingUp.setOpened(null)
        }}
      />
    </section>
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
  onTopUp,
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
  onTopUp: () => void
}) {
  const label = originLabel(entry.app.origin)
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
        <span>{isWrongNetwork(error) ? WRONG_NETWORK : 'Couldn’t read this account.'}</span>
        <Button variant="ghost" size="sm" className={TRY_AGAIN} onClick={onRetry}>
          Try again
        </Button>
      </>
    )
  } else if (view) {
    // A row read before the run settled still offers what the card offered
    // then: "Switch off" beside "came back to your balance", or a second Top
    // up beside "Added" with the balance from before it. Nothing is offered
    // until the row has been read again.
    const control = stale ? null : view.control
    const topUp = !stale && view.topUp
    // Disabled while any run for this account is under way, and while the
    // row is being read again, when what it offers may be a moment old.
    const busy = running || fetching
    detail =
      view.detail || control || topUp || view.working ? (
        <>
          {view.detail ? <span>{view.detail}</span> : null}
          {view.working ? (
            <span role="status" className="text-foreground">
              {view.working}
            </span>
          ) : (
            <>
              {topUp ? (
                <Button
                  variant="outline"
                  size="sm"
                  className={CONTROL}
                  disabled={busy}
                  aria-label={`${TOP_UP_LABEL} ${label}`}
                  onClick={onTopUp}
                >
                  {TOP_UP_LABEL}
                </Button>
              ) : null}
              {control ? (
                <Button
                  variant="outline"
                  size="sm"
                  className={CONTROL}
                  disabled={busy}
                  // Every row's button says the same; the name says whose it is.
                  aria-label={`${CONTROL_LABEL[control]} ${label}`}
                  onClick={() => onControl(control)}
                >
                  {CONTROL_LABEL[control]}
                </Button>
              ) : null}
            </>
          )}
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
