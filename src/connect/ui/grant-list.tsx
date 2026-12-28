// Settings → App accounts' spending grants: one row for each the account owns,
// with what it can still spend and what can be done to it. The apps the user
// connected come first, then the grants they made for agents of their own. The
// rows are the chain's; the names are this device's.

import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'

import { Button } from '@/components/ui/button'

import type { Network } from '../../algorand/algod'
import type { SessionClient } from '../../auth/session-client'
import { Fieldset } from '../../chat/settings/setting-row'
import { getRail } from '../../rail/rail'
import { onGrantNamesMerged } from '../agent-names'
import { renameGrant } from '../agent-rename'
import {
  AGENT_ACTION_LABEL,
  type AgentAction,
  type AgentRowView,
  agentRowView,
} from '../agent-row-copy'
import { formatUsdExact } from '../amount'
import { SWITCHED_OFF } from '../app-row-copy'
import { ConnectWrongNetworkError } from '../chain'
import { AccountChangedError } from '../fund'
import {
  GRANT_CONTROL_LABEL,
  OPERATORS_LABEL,
  grantNumber,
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
  NEW_GRANT,
  startGrantOff,
  startLimitsChange,
  startOperatorsChange,
  startRelease,
  startTopUp,
  subscribeGrantRuns,
  type TopUpFundArgs,
} from '../grant-runs'
import { connectOriginAllowed, connectOriginPolicy } from '../origin-policy'
import { getRevokeState, revokeRunning, subscribeRevoke } from '../revoke-store'
import {
  ACCOUNT_CHANGED_COPY,
  TOP_UP_LABEL,
  WRONG_NETWORK_COPY,
  type Subject,
} from '../top-up-copy'
import { LimitsDialog } from './limits-dialog'
import { NewGrantDialog, type NewGrantSession } from './new-grant-dialog'
import { OperatorsDialog } from './operators-dialog'
import { RenameDialog } from './rename-dialog'
import { RevokeDialog } from './revoke-dialog'
import { SecretsDialog } from './secrets-dialog'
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
  return 'Couldn’t read your apps and grants.'
}

const labelOf = (row: Pick<GrantRow, 'grantId' | 'origin' | 'agent'>) =>
  grantTitle(row, hostOf(row.origin ?? ''))

/** A row's grant and the session, as its button was pressed. */
type OpenedRow = Omit<TopUpFundArgs, 'credentialId' | 'client'> & {
  credentialId: string
  client: SessionClient
  label: string
  subject: Subject
}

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
  // A name that sync brought in shows without the list being opened again.
  useEffect(
    () =>
      onGrantNamesMerged(
        () => void queryClient.invalidateQueries({ queryKey: ['connect-grants'] }),
      ),
    [queryClient],
  )

  const ids = rows?.map((row) => row.grantId)
  const idOf = (opened: OpenedRow) => opened.grantId
  const switchingOff = useRowDialog<OpenedRow>(network, mainAddress, ids, idOf)
  const toppingUp = useRowDialog<OpenedRow>(network, mainAddress, ids, idOf)
  const picking = useRowDialog<OpenedRow>(network, mainAddress, ids, idOf)
  const inSecrets = useRowDialog<OpenedRow>(network, mainAddress, ids, idOf)
  const limiting = useRowDialog<OpenedRow>(network, mainAddress, ids, idOf)
  const renaming = useRowDialog<OpenedRow>(network, mainAddress, ids, idOf)
  // The session New grant was pressed with. Another tab can switch it, which
  // closes the dialog rather than make the grant from another account.
  const [making, setMaking] = useState<NewGrantSession | null>(null)
  const makingHere = making !== null && making.mainAddress === mainAddress
  useEffect(() => {
    if (making !== null && !makingHere) setMaking(null)
  }, [making, makingHere])
  const opened = (row: GrantRow): OpenedRow => ({
    network,
    mainAddress,
    credentialId,
    client,
    sign,
    grantId: row.grantId,
    origin: row.origin,
    label: labelOf(row),
    subject: row.agent ? 'grant' : 'app',
  })
  const agentAt = (dialog: { index: number }) =>
    (dialog.index >= 0 ? rows?.[dialog.index]?.agent : undefined) ?? null
  const onAction = (row: GrantRow, action: AgentAction) => {
    const dialog = {
      secrets: inSecrets,
      'top-up': toppingUp,
      limits: limiting,
      operators: picking,
      rename: renaming,
    }[action]
    dialog.setOpened(opened(row))
  }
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

  const busy = running || list.isFetching
  // A row read before its run settled still offers what the grant offered then:
  // nothing is offered until it has been read again.
  const isStale = (row: GrantRow) => list.dataUpdatedAt < grantSettledAt(runs, row.grantId)
  const apps = rows?.filter((row) => !row.agent)
  const own = rows?.filter((row) => row.agent)
  // Said here only while its dialog isn't there to.
  const newGrant = makingHere ? null : grantProgress(runs, NEW_GRANT)

  const reading = (what: string) =>
    list.isError ? null : <p className={NOTE}>Reading your {what}…</p>
  const listOf = (testId: string, items: ReactNode[]) => (
    <div
      data-testid={testId}
      className="flex flex-col divide-y divide-border rounded-2xl border border-border"
    >
      {items}
    </div>
  )

  let appsBody: ReactNode
  if (apps === undefined) appsBody = reading('apps')
  else if (apps.length === 0) {
    appsBody = (
      <p className={NOTE} data-testid="app-accounts-empty">
        No apps are connected. An app asks when you connect it to ZeroSignal.
      </p>
    )
  } else {
    appsBody = listOf(
      'app-grants-list',
      apps.map((row) => {
        const view = grantRowView(
          row,
          grantProgress(runs, row.grantId),
          row.origin !== null && connectOriginAllowed(row.origin, policy, network),
        )
        return (
          <GrantRowItem
            key={row.grantId}
            row={row}
            view={view}
            stale={isStale(row)}
            busy={busy}
            buttons={[
              ...(view.topUp
                ? [{ text: TOP_UP_LABEL, onClick: () => toppingUp.setOpened(opened(row)) }]
                : []),
              ...(view.operators
                ? [{ text: OPERATORS_LABEL, onClick: () => picking.setOpened(opened(row)) }]
                : []),
              ...view.controls.map((c) => ({
                text: GRANT_CONTROL_LABEL[c],
                onClick: () => onControl(row, c),
              })),
            ]}
          />
        )
      }),
    )
  }

  let ownBody: ReactNode
  if (own === undefined) ownBody = reading('grants')
  else if (own.length === 0) {
    ownBody = (
      <p className={NOTE} data-testid="own-grants-empty">
        None yet. Make one to give a CI job, a server or another agent money of its own to spend.
      </p>
    )
  } else {
    ownBody = listOf(
      'own-grants-list',
      own.map((row) => {
        const view = agentRowView(row, row.agent!, grantProgress(runs, row.grantId))
        return (
          <GrantRowItem
            key={row.grantId}
            row={row}
            view={view}
            stale={isStale(row)}
            busy={busy}
            buttons={[
              ...view.actions.map((a) => ({
                text: AGENT_ACTION_LABEL[a],
                onClick: () => onAction(row, a),
              })),
              ...view.controls.map((c) => ({
                text: GRANT_CONTROL_LABEL[c],
                onClick: () => onControl(row, c),
              })),
            ]}
          />
        )
      }),
    )
  }

  return (
    <>
      <Fieldset title="Apps">{appsBody}</Fieldset>
      <Fieldset title="Your own grants">
        {ownBody}
        {newGrant?.kind === 'working' || newGrant?.kind === 'finished' ? (
          <p role="status" className={NOTE}>
            {newGrant.kind === 'working' ? `New grant: ${newGrant.label}` : newGrant.message}
          </p>
        ) : null}
        {newGrant?.kind === 'failed' ? (
          <p role="alert" className="text-[12.5px] leading-[1.55] text-foreground">
            {newGrant.message}
          </p>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          disabled={rows === undefined || running}
          onClick={() => setMaking({ mainAddress, credentialId, client, sign })}
        >
          New grant
        </Button>
      </Fieldset>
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
      <NewGrantDialog
        open={makingHere}
        onOpenChange={(open) => {
          if (!open) setMaking(null)
        }}
        session={making}
        progress={grantProgress(runs, NEW_GRANT)}
        busy={running}
        onSettled={onSettled}
      />
      <SecretsDialog
        open={inSecrets.index >= 0}
        onOpenChange={(open) => {
          if (!open) inSecrets.setOpened(null)
        }}
        title={inSecrets.opened?.label ?? ''}
        session={inSecrets.opened && { ...inSecrets.opened, onSettled }}
        agent={agentAt(inSecrets)}
        progress={grantProgress(runs, inSecrets.opened?.grantId ?? '')}
        busy={busy}
      />
      <LimitsDialog
        open={limiting.index >= 0}
        onOpenChange={(open) => {
          if (!open) limiting.setOpened(null)
        }}
        title={limiting.opened?.label ?? ''}
        agent={agentAt(limiting)}
        onConfirm={(limits) => {
          if (limiting.opened) startLimitsChange({ ...limiting.opened, ...limits, onSettled })
          limiting.setOpened(null)
        }}
      />
      <RenameDialog
        open={renaming.index >= 0}
        onOpenChange={(open) => {
          if (!open) renaming.setOpened(null)
        }}
        title={renaming.opened?.label ?? ''}
        name={agentAt(renaming)?.name ?? ''}
        onSave={async (name) => {
          if (renaming.opened) await renameGrant(renaming.opened, name)
          onSettled()
        }}
      />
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
    </>
  )
}

function GrantRowItem({
  row,
  view,
  stale,
  busy,
  buttons,
}: {
  row: GrantRow
  view: Pick<GrantRowView | AgentRowView, 'side' | 'details' | 'failure' | 'working'>
  /** The row was read before this grant's last run settled. */
  stale: boolean
  /** A run for this account is under way, or the rows are being read again. */
  busy: boolean
  buttons: { text: string; onClick: () => void }[]
}) {
  const label = labelOf(row)
  const number = grantNumber(row)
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
      {number !== label ? <p className={NOTE}>{number}</p> : null}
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
        <div className="mt-1 flex flex-wrap items-center gap-2">
          {buttons.map(({ text, onClick }) => (
            <Button
              key={text}
              variant="outline"
              size="sm"
              className={CONTROL}
              disabled={busy}
              // Every row's button says the same; its accessible name says whose it is.
              aria-label={`${text} ${label}`}
              onClick={onClick}
            >
              {text}
            </Button>
          ))}
        </div>
      ) : null}
      {view.failure ? (
        <p role="alert" className="text-[12.5px] leading-[1.55] text-foreground">
          {view.failure}
        </p>
      ) : null}
    </div>
  )
}
