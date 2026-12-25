// The apps the user connected, in Settings → App accounts: one row for each
// spending grant the account owns, with what it can still spend, and what can
// be done to it. The rows are the chain's; the names are this device's.

import { useEffect, useSyncExternalStore, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'

import { Button } from '@/components/ui/button'

import type { Network } from '../../algorand/algod'
import type { SessionClient } from '../../auth/session-client'
import { Fieldset } from '../../chat/settings/setting-row'
import { getRail } from '../../rail/rail'
import { formatUsdExact } from '../amount'
import { SWITCHED_OFF } from '../app-row-copy'
import { ConnectWrongNetworkError } from '../chain'
import { AccountChangedError } from '../fund'
import {
  GRANT_CONTROL_LABEL,
  OPERATORS_LABEL,
  grantRowView,
  grantSwitchOffCopy,
  grantTitle,
  type GrantControl,
  type GrantRowView,
} from '../grant-row-copy'
import { loadGrantRows, type GrantRow } from '../grant-rows'
import {
  getGrantRuns,
  grantProgress,
  grantRunning,
  grantSettledAt,
  holdGrantResults,
  startGrantOff,
  startOperatorsChange,
  startRelease,
  startTopUp,
  subscribeGrantRuns,
  type TopUpFundArgs,
} from '../grant-runs'
import { connectOriginAllowed, connectOriginPolicy } from '../origin-policy'
import { getRevokeState, revokeRunning, subscribeRevoke } from '../revoke-store'
import { ACCOUNT_CHANGED_COPY, TOP_UP_LABEL, WRONG_NETWORK_COPY } from '../top-up-copy'
import { OperatorsDialog } from './operators-dialog'
import { RevokeDialog } from './revoke-dialog'
import { hostOf } from './shell'
import { TopUpDialog } from './top-up-dialog'
import { useRowDialog } from './use-row-dialog'

const NOTE = 'text-[12.5px] leading-[1.55] text-muted-foreground'
const CONTROL = 'h-auto px-2.5 py-0.5 text-[12.5px]'

const isFinal = (err: unknown) =>
  err instanceof AccountChangedError || err instanceof ConnectWrongNetworkError

function readFailure(err: unknown): string {
  if (err instanceof AccountChangedError) return ACCOUNT_CHANGED_COPY
  if (err instanceof ConnectWrongNetworkError) return WRONG_NETWORK_COPY
  return 'Couldn’t read your apps.'
}

const labelOf = (row: Pick<GrantRow, 'grantId' | 'origin'>) =>
  grantTitle(row, hostOf(row.origin ?? ''))

/** A row's grant and the session, as its button was pressed. */
type OpenedRow = TopUpFundArgs & { label: string }

export interface GrantListProps {
  client: SessionClient
  sign: (message: Uint8Array) => Promise<Uint8Array>
  mainAddress: string
  credentialId: string
  network: Network
}

export function GrantList({ client, sign, mainAddress, credentialId, network }: GrantListProps) {
  const queryClient = useQueryClient()
  const runs = useSyncExternalStore(subscribeGrantRuns, getGrantRuns, getGrantRuns)
  const revokes = useSyncExternalStore(subscribeRevoke, getRevokeState, getRevokeState)
  // A run's result shows while this section is up; closing it drops the
  // results, and the next open shows only what the chain says.
  useEffect(() => holdGrantResults(), [])

  const list = useQuery({
    // Offline the read must run and fail, so the section says so, not hang on
    // its loading text.
    networkMode: 'always',
    queryKey: ['connect-grants', credentialId, mainAddress, network],
    // A grant the popup, another tab, made a moment ago must show.
    staleTime: 0,
    // A node on another network and a switched account answer the same way
    // every time; anything else may be a node that blinked.
    retry: (count, err) => !isFinal(err) && count < 2,
    retryDelay: 500,
    queryFn: () => loadGrantRows({ client, mainAddress, credentialId, network }),
  })
  const rows = list.data
  const running = grantRunning(runs, mainAddress) || revokeRunning(revokes, mainAddress)
  // Read again at or past the floor the run raised, so a row shows what the
  // run did and never the state before it.
  const onSettled = () => void queryClient.invalidateQueries({ queryKey: ['connect-grants'] })

  const ids = rows?.map((row) => row.grantId)
  const idOf = (opened: OpenedRow) => opened.grantId
  const switchingOff = useRowDialog<OpenedRow>(network, mainAddress, ids, idOf)
  const toppingUp = useRowDialog<OpenedRow>(network, mainAddress, ids, idOf)
  const picking = useRowDialog<OpenedRow>(network, mainAddress, ids, idOf)
  const opened = (row: GrantRow): OpenedRow => ({
    network,
    mainAddress,
    credentialId,
    client,
    sign,
    grantId: row.grantId,
    origin: row.origin ?? '',
    label: labelOf(row),
  })
  const switchOff = (args: OpenedRow) => startGrantOff({ ...args, name: args.label, onSettled })
  const onControl = (row: GrantRow, control: GrantControl) => {
    // Only a switch-off asks first: it can't be undone. The others move the
    // grant's own money back to where it came from.
    if (control === 'switch-off') switchingOff.setOpened(opened(row))
    else if (control === 'get-rest') switchOff(opened(row))
    else startRelease({ ...opened(row), onSettled })
  }

  const policy = connectOriginPolicy()
  const offRow = switchingOff.index >= 0 ? rows?.[switchingOff.index] : undefined
  const pickRow = picking.index >= 0 ? rows?.[picking.index] : undefined

  let body: ReactNode
  if (rows === undefined) {
    body = list.isError ? null : <p className={NOTE}>Reading your apps…</p>
  } else if (rows.length === 0) {
    body = (
      <p className={NOTE} data-testid="app-accounts-empty">
        No apps are connected. An app asks when you connect it to ZeroSignal.
      </p>
    )
  } else {
    body = (
      <div
        data-testid="app-grants-list"
        className="flex flex-col divide-y divide-border rounded-2xl border border-border"
      >
        {rows.map((row) => (
          <GrantRowItem
            key={row.grantId}
            row={row}
            view={grantRowView(
              row,
              grantProgress(runs, row.grantId),
              row.origin !== null && connectOriginAllowed(row.origin, policy, network),
            )}
            // A row read before its run settled still offers what the grant
            // offered then: nothing is offered until it has been read again.
            stale={list.dataUpdatedAt < grantSettledAt(runs, row.grantId)}
            busy={running || list.isFetching}
            onControl={(control) => onControl(row, control)}
            onTopUp={() => toppingUp.setOpened(opened(row))}
            onOperators={() => picking.setOpened(opened(row))}
          />
        ))}
      </div>
    )
  }

  return (
    <Fieldset title="Apps">
      {body}
      {runs.closed.map((line) => (
        <p key={line} role="status" className={NOTE}>
          {line}
        </p>
      ))}
      {list.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-[12.5px] text-foreground">{readFailure(list.error)}</p>
          {list.error instanceof AccountChangedError ? null : (
            <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
              Try again
            </Button>
          )}
        </div>
      ) : null}
      <RevokeDialog
        open={offRow !== undefined}
        onOpenChange={(open) => {
          if (!open) switchingOff.setOpened(null)
        }}
        copy={offRow ? grantSwitchOffCopy(hostOf(offRow.origin ?? ''), offRow) : null}
        onConfirm={() => {
          // With the args Switch off was pressed with, never this render's
          // network or session.
          if (switchingOff.opened) switchOff(switchingOff.opened)
          switchingOff.setOpened(null)
        }}
      />
      <TopUpDialog
        open={toppingUp.index >= 0}
        onOpenChange={(open) => {
          if (!open) toppingUp.setOpened(null)
        }}
        originLabel={toppingUp.opened?.label ?? ''}
        fund={toppingUp.opened}
        onConfirm={({ fund, addUsdc, ceiling }) => {
          // With what the dialog read and priced: the ceiling holds only for
          // that.
          startTopUp({ ...fund, rail: getRail(fund.credentialId), addUsdc, ceiling, onSettled })
          toppingUp.setOpened(null)
        }}
      />
      <OperatorsDialog
        open={pickRow !== undefined}
        onOpenChange={(open) => {
          if (!open) picking.setOpened(null)
        }}
        originLabel={picking.opened?.label ?? ''}
        approved={pickRow?.operators ?? []}
        onConfirm={(operators) => {
          if (picking.opened) startOperatorsChange({ ...picking.opened, operators, onSettled })
          picking.setOpened(null)
        }}
      />
    </Fieldset>
  )
}

function GrantRowItem({
  row,
  view,
  stale,
  busy,
  onControl,
  onTopUp,
  onOperators,
}: {
  row: GrantRow
  view: GrantRowView
  /** The row was read before this grant's last run settled. */
  stale: boolean
  /** A run for this account is under way, or the rows are being read again. */
  busy: boolean
  onControl: (control: GrantControl) => void
  onTopUp: () => void
  onOperators: () => void
}) {
  const label = labelOf(row)
  // Every row's button says the same; its accessible name says whose it is.
  const button = (text: string, onClick: () => void) => (
    <Button
      key={text}
      variant="outline"
      size="sm"
      className={CONTROL}
      disabled={busy}
      aria-label={`${text} ${label}`}
      onClick={onClick}
    >
      {text}
    </Button>
  )
  const buttons = [
    ...(view.topUp ? [button(TOP_UP_LABEL, onTopUp)] : []),
    ...(view.operators ? [button(OPERATORS_LABEL, onOperators)] : []),
    ...view.controls.map((c) => button(GRANT_CONTROL_LABEL[c], () => onControl(c))),
  ]
  return (
    <div
      data-testid={`app-grant-row-${row.grantId}`}
      className="flex flex-col gap-1 px-3.5 py-3 text-sm"
    >
      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0 font-medium break-all">{label}</span>
        <span className="shrink-0 text-right">
          {view.side === 'balance' ? `$${formatUsdExact(row.usdc)}` : SWITCHED_OFF}
        </span>
      </div>
      {view.details.map((line) => (
        <p key={line} className={NOTE}>
          {line}
        </p>
      ))}
      {view.working ? (
        <p role="status" className="text-[12.5px] leading-[1.55] text-foreground">
          {view.working}
        </p>
      ) : !stale && buttons.length > 0 ? (
        <div className="mt-1 flex flex-wrap items-center gap-2">{buttons}</div>
      ) : null}
      {view.failure ? (
        <p role="alert" className="text-[12.5px] leading-[1.55] text-foreground">
          {view.failure}
        </p>
      ) : null}
    </div>
  )
}
