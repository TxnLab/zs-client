// The chat-side connector surfaces:
// the composer's + menu with its per-chat switches, the chips above the
// textarea, and the two withheld states that live in the thread — the
// web-search line under the first turn that used a connector and the
// tainted refusal. Each withheld state appears once, where it applies; the
// + menu says the rest.
//
// Loaded lazily behind the literal build flag (chat-view.tsx), so a build
// without connectors carries none of it.

import { useId, type ReactElement, type ReactNode } from 'react'
import { Globe, Paperclip, Plug, Plus, RefreshCw, ShieldCheck, X } from 'lucide-react'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useIsMobile } from '@/hooks/use-mobile'
import { cn } from '@/lib/utils'

import { requestSettingsOpen } from '../../chat/settings-open-signal'
import { ThreadEventRow } from '../../chat/thread-event-row'
import { CHAT_VENDOR_IDS, type ChatVendorId } from '../chat-allowlist.ts'
import { connectorToolsStore } from '../chat-connectors.ts'
import { driveSession } from '../drive/session.ts'
import type { ConnectorsUnavailable } from '../guardrails.ts'
import { folderController } from '../folder/folder.ts'
import { ConnectorMark } from './connector-mark'
import { ATTESTED_MODE_COPY } from './copy'
import { useConnectorConnections, type ConnectorEntry } from './use-connections'

/** The composer shows the model's own name, not the operator's org prefix. */
function shortModel(modelId: string | null): string {
  if (!modelId) return 'this model'
  return modelId.slice(modelId.lastIndexOf('/') + 1)
}

/** The same set in the fixed vendor order, so equal choices store equal lists. */
function canonical(vendors: Iterable<ChatVendorId>): ChatVendorId[] {
  const on = new Set(vendors)
  return CHAT_VENDOR_IDS.filter((v) => on.has(v))
}

// A connector's name in the chat: the folder's own name for the local folder,
// which is how the user knows it.
function chatName(entry: ConnectorEntry): string {
  return entry.vendorId === 'folder' && entry.name ? entry.name : entry.label
}

function reconnect(entry: ConnectorEntry): void {
  // Inside the click: the folder's permission prompt needs the user gesture.
  if (entry.vendorId === 'folder') void folderController().reconnect()
  else requestSettingsOpen('connectors')
}

// A + menu row's name: the folder's own name in mono, with its summary
// ("project · 212 files (code not searched yet)") under it once indexed.
function ConnectorName({ entry }: { entry: ConnectorEntry }) {
  const mono = entry.vendorId === 'folder'
  if (!entry.detail) {
    return <span className={cn('truncate', mono && 'font-mono')}>{chatName(entry)}</span>
  }
  return (
    <span className="flex min-w-0 flex-col">
      <span className={cn('truncate', mono && 'font-mono')}>{chatName(entry)}</span>
      {/* Wraps rather than truncating: "(code not searched yet)" is the point. */}
      <span
        className="text-xs leading-snug break-words whitespace-normal text-muted-foreground"
        data-testid={`plus-menu-detail-${entry.vendorId}`}
      >
        {entry.detail}
      </span>
    </span>
  )
}

// A menu item drawn as the design's outline pill. A Button merged in with
// asChild loses its padding and radius to the item's own classes.
const PILL_ITEM =
  'w-fit rounded-full border border-border bg-input/30 px-3 py-1.5 font-medium focus:bg-input/50'

// The switch's look without a second interactive element inside the menu item,
// which carries the checked state itself.
function SwitchLook({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden="true"
      data-state={on ? 'checked' : 'unchecked'}
      className={cn(
        'ml-auto inline-flex h-[1.15rem] w-8 shrink-0 items-center rounded-full px-px transition-colors',
        on ? 'bg-primary' : 'bg-input dark:bg-input/80',
      )}
    >
      <span
        className={cn(
          'block size-4 rounded-full transition-transform',
          on
            ? 'translate-x-[calc(100%-2px)] bg-background dark:bg-primary-foreground'
            : 'bg-background dark:bg-foreground',
        )}
      />
    </span>
  )
}

export function ConnectorPlusMenu({
  trigger,
  active,
  onActiveChange,
  onAttachFile,
  unavailable,
  modelId,
  onSwitchModel,
}: {
  /** The composer's + button. */
  trigger: ReactElement
  active: readonly ChatVendorId[]
  onActiveChange: (next: ChatVendorId[]) => void
  onAttachFile: () => void
  unavailable: ConnectorsUnavailable | null
  modelId: string | null
  onSwitchModel: () => void
}) {
  const mobile = useIsMobile()
  const { entries } = useConnectorConnections()
  const connected = CHAT_VENDOR_IDS.map((v) => entries[v]).filter((e) => e.connected)
  // Nothing connected: just Attach file and Manage connectors. The section,
  // its reasons and the web-search footer only mean something once there is a
  // connector to switch on, and Manage connectors is where a missing one is.
  const none = connected.length === 0
  const row = mobile ? 'min-h-11' : undefined
  // Text in a menu isn't reached by arrowing through its items, so the reason
  // and the footer are tied to what is: the button beside them, and the menu.
  const reasonId = useId()
  const footerId = useId()

  let body: ReactNode = null
  if (none) {
    body = null
  } else if (unavailable === 'model' || unavailable === 'private-other-node') {
    body = (
      <div
        className="flex flex-col items-start gap-2 px-3 pb-2"
        data-testid="plus-menu-unavailable"
      >
        <p id={reasonId} className="text-sm text-foreground">
          {unavailable === 'model' ? (
            <>
              Not available with <span className="font-mono">{shortModel(modelId)}</span>.
            </>
          ) : (
            ATTESTED_MODE_COPY.menuOtherNode
          )}
        </p>
        <DropdownMenuItem
          aria-describedby={reasonId}
          className={cn(PILL_ITEM, row)}
          onSelect={onSwitchModel}
        >
          Switch model
        </DropdownMenuItem>
      </div>
    )
  } else if (unavailable === 'private-no-node') {
    body = (
      <div
        className="flex flex-col items-start gap-2 px-3 pb-2"
        data-testid="plus-menu-unavailable"
      >
        <p id={reasonId} className="text-sm text-foreground">
          {ATTESTED_MODE_COPY.menuNoNode}
        </p>
        <DropdownMenuItem
          aria-describedby={reasonId}
          className={cn(PILL_ITEM, row)}
          onSelect={() => requestSettingsOpen('connectors')}
        >
          Connector settings
        </DropdownMenuItem>
      </div>
    )
  } else {
    const drive = entries.drive
    const rows = connected.map((entry) => {
      const on = active.includes(entry.vendorId)
      if (entry.needsReconnect) {
        return (
          <DropdownMenuItem
            key={entry.vendorId}
            className={row}
            data-testid={`plus-menu-row-${entry.vendorId}`}
            onSelect={() => reconnect(entry)}
          >
            <ConnectorMark vendorId={entry.vendorId} size="sm" />
            <ConnectorName entry={entry} />
            <span className="ml-auto flex items-center gap-1 text-[12.5px] text-muted-foreground">
              <RefreshCw className="size-3.5" />
              Reconnect
            </span>
          </DropdownMenuItem>
        )
      }
      return (
        <DropdownMenuCheckboxItem
          key={entry.vendorId}
          checked={on}
          // The switch look stands in for the check mark.
          className={cn('pr-3 [&>[data-slot=dropdown-menu-checkbox-item-indicator]]:hidden', row)}
          data-testid={`plus-menu-row-${entry.vendorId}`}
          // Stays open: switching several on is one visit.
          onSelect={(e) => e.preventDefault()}
          onCheckedChange={(next) => {
            // Google's sign-in script now, so Send can renew the token
            // inside its own click (a user action either way).
            if (next && entry.vendorId === 'drive') driveSession().preload()
            onActiveChange(
              canonical(
                next ? [...active, entry.vendorId] : active.filter((v) => v !== entry.vendorId),
              ),
            )
          }}
        >
          <ConnectorMark vendorId={entry.vendorId} size="sm" />
          <ConnectorName entry={entry} />
          <SwitchLook on={on} />
        </DropdownMenuCheckboxItem>
      )
    })
    body = (
      <>
        {rows}
        {drive.connected && !drive.needsReconnect ? (
          <DropdownMenuItem
            className={cn('text-muted-foreground', row)}
            data-testid="plus-menu-drive-pick"
            // Inside the select: a stale token's sign-in popup needs this click.
            onSelect={() => driveSession().pickFiles()}
          >
            <Plus />
            Pick files from Google Drive…
          </DropdownMenuItem>
        ) : null}
      </>
    )
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align="start"
        sideOffset={8}
        className="w-72"
        data-testid="plus-menu"
        aria-describedby={none ? undefined : footerId}
      >
        <DropdownMenuItem className={row} onSelect={onAttachFile} data-testid="plus-menu-attach">
          <Paperclip />
          Attach file
        </DropdownMenuItem>
        {none ? null : (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
              Use in this chat
            </DropdownMenuLabel>
            {body}
          </>
        )}
        <DropdownMenuItem
          className={cn(!none && 'text-muted-foreground', row)}
          onSelect={() => requestSettingsOpen('connectors')}
          data-testid="plus-menu-manage"
        >
          <Plug />
          Manage connectors
        </DropdownMenuItem>
        {none ? null : (
          <>
            <DropdownMenuSeparator />
            <p id={footerId} className="px-3 py-1.5 text-xs text-muted-foreground">
              Web search is off in chats that use connectors.
            </p>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Send with Google Drive on in the chat: renews a Google token that is near
 * expiry while the click still counts as a user gesture. Synchronous, and it
 * never holds the turn (drive/session.ts).
 */
export function driveSendGesture(): void {
  driveSession().sendGesture({
    resetTools: connectorToolsStore.getView().drive.status === 'needs-reconnect',
  })
}

/**
 * The connectors on in this chat, as removable chips above the textarea, in
 * the staged-attachment chip style. A chip the chat can't use right now keeps
 * its place, dashed, with the reason: the choice is still the user's.
 */
export function ConnectorChips({
  active,
  onRemove,
  paused,
}: {
  active: readonly ChatVendorId[]
  onRemove: (vendorId: ChatVendorId) => void
  /** The model or the attested-nodes mode keeps every connector off this turn. */
  paused: boolean
}) {
  const { entries } = useConnectorConnections()
  const shown = active.map((v) => entries[v]).filter((e) => e.connected)
  if (shown.length === 0) return null
  return (
    <div className="flex flex-wrap gap-1.5" data-testid="connector-chips">
      {shown.map((entry) => {
        const reason = entry.needsReconnect ? 'needs reconnecting' : paused ? 'paused' : null
        return (
          <div
            key={entry.vendorId}
            data-testid={`connector-chip-${entry.vendorId}`}
            data-paused={reason !== null}
            className={cn(
              'flex items-center gap-1.5 rounded-md border py-1 pr-1.5 pl-1 text-xs',
              reason
                ? 'border-dashed border-muted-foreground/50 text-muted-foreground'
                : 'border-border bg-muted/40 text-foreground',
            )}
          >
            <ConnectorMark vendorId={entry.vendorId} size="sm" />
            <span className={cn('max-w-40 truncate', entry.vendorId === 'folder' && 'font-mono')}>
              {chatName(entry)}
            </span>
            {reason ? <span className="text-muted-foreground">· {reason}</span> : null}
            <button
              type="button"
              aria-label={`Stop using ${chatName(entry)} in this chat`}
              onClick={() => onRemove(entry.vendorId)}
              className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-foreground/5 hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          </div>
        )
      })}
    </div>
  )
}

/**
 * Once, between the first turn that ran a connector and the next message,
 * and kept in history. A thread event: it says what happened to
 * the conversation, in every mode, since Auto has no settings popover to say it.
 */
export function ConnectorsThreadLine({ onNewChat }: { onNewChat: () => void }) {
  return (
    <ThreadEventRow data-testid="connectors-web-off-line">
      {/* One line from sm up; on a phone it flows as wrapping text, the icon
          riding the first line and the link kept whole. */}
      <span className="sm:inline-flex sm:items-center sm:gap-1.5">
        <Globe
          className="mr-1.5 inline size-3.5 shrink-0 align-[-2px] sm:mr-0"
          aria-hidden="true"
        />
        <span>Web search is off from here on: this chat used connectors</span>
        <span aria-hidden="true" className="mx-1.5 sm:mx-0">
          ·
        </span>
        <button
          type="button"
          className="whitespace-nowrap text-foreground underline underline-offset-2"
          onClick={onNewChat}
        >
          New chat
        </button>
      </span>
    </ThreadEventRow>
  )
}

/**
 * The tainted refusal, as the turn's own card. No Retry when the node was
 * judged not attested: the same node refuses again. When its key simply hadn't
 * been checked yet (`pending`), the same node passes once the check lands, so
 * Try again leads. "Continue in a new chat" carries the unsent message over,
 * without the connector history.
 */
export function ConnectorRefusalCard({
  privateNodeAvailable,
  pending = false,
  midTurn = false,
  onRetry = null,
  onContinue,
}: {
  /** An attested node could run connectors, so it is this node that doesn't qualify. */
  privateNodeAvailable: boolean
  /** Refused because the node's key hadn't been checked yet, not judged. */
  pending?: boolean
  /** Refused after an earlier round of the same turn was sent and paid. */
  midTurn?: boolean
  onRetry?: (() => void) | null
  onContinue: () => void
}) {
  // It stands in the refused turn's place (chat-view hides that turn), so the
  // shield takes the avatar slot a model's mark would.
  return (
    <div
      className="flex w-full justify-start gap-3"
      data-testid="connector-refusal-card"
      role="status"
    >
      <span
        aria-hidden="true"
        className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground/10 text-foreground"
      >
        <ShieldCheck className="size-4" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-3 rounded-2xl border border-border bg-card px-4 py-3">
        <div className="flex flex-col gap-0.5">
          <span className="text-sm font-medium text-foreground">
            {ATTESTED_MODE_COPY.refusalTitle}
          </span>
          <span className="text-[13px] leading-[1.5] text-muted-foreground">
            {pending
              ? ATTESTED_MODE_COPY.refusalPending
              : privateNodeAvailable
                ? ATTESTED_MODE_COPY.refusalOtherNode
                : ATTESTED_MODE_COPY.refusalNoNode}{' '}
            {midTurn
              ? ATTESTED_MODE_COPY.refusalNoMoreCharged
              : ATTESTED_MODE_COPY.refusalUncharged}
            {pending ? ` ${ATTESTED_MODE_COPY.refusalTryAgain}` : null}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {pending && onRetry ? (
            <Button size="sm" onClick={onRetry} data-testid="connector-refusal-retry">
              Try again
            </Button>
          ) : null}
          <Button
            size="sm"
            variant={pending && onRetry ? 'outline' : 'default'}
            onClick={onContinue}
            data-testid="connector-refusal-continue"
          >
            Continue in a new chat
          </Button>
          <Button size="sm" variant="ghost" onClick={() => requestSettingsOpen('connectors')}>
            Connector settings
          </Button>
        </div>
      </div>
    </div>
  )
}
