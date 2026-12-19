// Settings → Connectors: the connectors this profile has connected, where
// their content goes (the one disclosure, with the attested-nodes switch), and
// the approval preferences once something is connected.
//
// Rows carry no "use in chat" switch: a connected connector is listed in every
// chat's + menu and switched on per chat there, so a row's right side is only
// its status or next action. Loaded lazily behind the literal build flag
// (settings-modal.tsx), so a build without connectors carries none of it.

import { useId, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  ArrowUpRight,
  ChevronDown,
  CirclePause,
  Eye,
  FileText,
  FolderOpen,
  Loader2,
  MoreHorizontal,
  Plug,
  Plus,
  RefreshCw,
  ShieldCheck,
  TriangleAlert,
  X,
  type LucideIcon,
} from 'lucide-react'

import { DocsLink } from '@/components/docs-link'
import { MarketingLink } from '@/components/marketing-link'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Switch } from '@/components/ui/switch'
import { useIsMobile } from '@/hooks/use-mobile'
import { cn } from '@/lib/utils'

import { Fieldset, SettingRow } from '../../chat/settings/setting-row'
import { useOperatorCatalog } from '../../operators/catalog'
import { useTeeAttestationVersion } from '../../operators/tee-attestation'
import { useIsBrave, useIsBraveDesktop } from '../../sync/brave-flag'
import { CONNECTOR_LABELS, type ChatVendorId } from '../chat-allowlist.ts'
import { deleteConnectorConnection } from '../connection-store.ts'
import { notifyConnectionChanged } from '../connectors-events.ts'
import { driveSession } from '../drive/session.ts'
import { privateNodeAvailable } from '../guardrails.ts'
import { folderController } from '../folder/folder.ts'
import type { FolderStats } from '../folder/store.ts'
import { folderSummary } from '../folder/summary.ts'
import { setConnectorSetting, setTrustedEverywhere, useConnectorSettings } from '../settings.ts'
import { withRefreshLock } from '../token-refresh.ts'
import { vendorById } from '../vendors.ts'
import { ConnectorMark, type MarkedConnector } from './connector-mark'
import {
  DRIVE_BRAVE_LINE,
  DriveBraveSteps,
  FOLDER_BRAVE_LINE,
  FolderBraveSteps,
  useBraveHint,
} from './brave-hint'
import { useConnectorConnect } from './use-connector-connect'
import { useConnectorConnections, type ConnectorEntry } from './use-connections'
import { ATTESTED_MODE_COPY, FOLDER_READ_ONLY_COPY, FOLDER_RECONNECT_STEER_COPY } from './copy'

// The posture's claim wording, verbatim and in one place.
// Never
// "anonymous"; the strict mode is named in the product's TEE terms.
export const CONNECTORS_CLAIM =
  'Your connectors run from your browser. ZeroSignal never sees your tokens or your data. ' +
  'The vendor sees the API access it would see anyway. Connector content is visible to the ' +
  "operator you route to. On attested nodes the operator can't read it: it stays on the " +
  'node, or goes to one named provider whose enclave the node checked or that confirms zero ' +
  'data retention.'

// The panel lays the claim out as sentences 1–3 over two columns (4 and 5).
// Cut from the constant rather than retyped, so the words and their order
// can't drift from the posture's. Split on a plain string: a lookbehind regex
// is a parse error on Safari before 16.4 and would take the whole chunk down.
const CLAIM_SENTENCES = CONNECTORS_CLAIM.split('. ').map((s, i, all) =>
  i < all.length - 1 ? `${s}.` : s,
)
export const CLAIM_PARTS = {
  shared: CLAIM_SENTENCES.slice(0, 3).join(' '),
  operator: CLAIM_SENTENCES[3],
  attested: CLAIM_SENTENCES[4],
} as const
// Emphasis only; each must appear inside its sentence.
export const CLAIM_EMPHASIS = {
  operator: 'visible to the operator',
  attested: "the operator can't read it",
} as const

const QUIET_LINK =
  'text-muted-foreground underline underline-offset-2 transition-colors hover:text-foreground'

export function ConnectorsSection() {
  const mobile = useIsMobile()
  const settings = useConnectorSettings()
  const connections = useConnectorConnections()
  const { rows } = useOperatorCatalog()
  // A verdict landing changes which nodes qualify.
  useTeeAttestationVersion()
  const hasPrivateNode = privateNodeAvailable(rows)
  const paused = settings.privateConnectors && !hasPrivateNode
  // Approval preferences mean nothing until there is something to look up.
  const anyConnected = Object.values(connections.entries).some((e) => e.connected)
  const action = useActionClass()

  return (
    <section data-testid="settings-connectors-section" className="flex flex-col gap-6">
      <div
        className="flex flex-wrap items-center gap-x-2 gap-y-1.5"
        data-testid="connectors-header"
      >
        <Badge variant="outline">Beta</Badge>
        <span className="text-[12.5px] text-muted-foreground">
          Read-only. Stored only on this device.
        </span>
        <DocsLink
          topic="connectors"
          data-testid="connectors-docs-link"
          className={cn(QUIET_LINK, 'text-[12.5px]', mobile ? 'basis-full' : 'ml-auto')}
        >
          Connectors guide
        </DocsLink>
      </div>

      <Fieldset
        title="Your connectors"
        data-testid="connectors-list"
        aside={
          paused ? (
            // A state, not a note: it has to read from the top of the pane,
            // away from the switch that caused it.
            <span
              className="inline-flex items-center gap-1 text-amber-500"
              data-testid="connectors-paused"
            >
              <CirclePause className="size-3.5" aria-hidden="true" />
              Paused
            </span>
          ) : mobile ? undefined : (
            "Connected apps appear in every chat's + menu"
          )
        }
      >
        <div
          className="flex flex-col divide-y divide-border rounded-2xl border border-border"
          data-testid="connector-rows"
        >
          <HostedRow vendorId="linear" entry={connections.entries.linear} key_={connections.key} />
          <HostedRow vendorId="notion" entry={connections.entries.notion} key_={connections.key} />
          <DriveRow entry={connections.entries.drive} key_={connections.key} />
          <LocalFolderRow entry={connections.entries.folder} />
        </div>
      </Fieldset>

      <Fieldset
        title="Where connector content goes"
        data-testid="connectors-content"
        aside={
          // Google expects the in-app disclosure to link the Privacy Policy,
          // so it sits on the claim's own heading.
          <MarketingLink
            to="/privacy-policy"
            target="_blank"
            rel="noopener noreferrer"
            data-testid="connectors-privacy-policy-link"
            className={cn(QUIET_LINK, 'text-[12.5px]')}
          >
            Privacy Policy
          </MarketingLink>
        }
      >
        <div
          className="overflow-hidden rounded-2xl border border-border text-[12.5px] leading-[1.6] text-muted-foreground"
          data-testid="connectors-claim"
        >
          <p className="px-4 py-3.5">{CLAIM_PARTS.shared}</p>
          <div
            className={cn(
              'grid border-t border-border',
              mobile ? 'grid-cols-1 divide-y' : 'grid-cols-2 divide-x',
              'divide-border',
            )}
          >
            <ClaimColumn icon={Eye} text={CLAIM_PARTS.operator} phrase={CLAIM_EMPHASIS.operator} />
            <ClaimColumn
              icon={ShieldCheck}
              text={CLAIM_PARTS.attested}
              phrase={CLAIM_EMPHASIS.attested}
            />
          </div>
          {/* The switch spans both columns: it chooses between them, and the
              right column already says what it buys. */}
          <div className="flex flex-col gap-3 border-t border-border bg-foreground/3 px-4 py-3.5">
            <SettingRow
              inline
              label={ATTESTED_MODE_COPY.switchLabel}
              labelFor="connectors-private-switch"
              description={
                !hasPrivateNode && !paused ? (
                  <span data-testid="connectors-no-private-node">
                    {ATTESTED_MODE_COPY.noNodeOff}
                  </span>
                ) : undefined
              }
            >
              <TouchTarget mobile={mobile}>
                <Switch
                  id="connectors-private-switch"
                  data-testid="connectors-private-switch"
                  checked={settings.privateConnectors}
                  onCheckedChange={(on) => setConnectorSetting('privateConnectors', on)}
                />
              </TouchTarget>
            </SettingRow>
            {paused ? (
              // Amber like the "Paused" aside it explains.
              <div
                className="flex gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/8 p-3"
                data-testid="connectors-no-private-node"
              >
                <CirclePause className="mt-0.5 size-4 shrink-0 text-amber-500" aria-hidden="true" />
                <div className="flex flex-col gap-0.5">
                  <span className="text-sm text-foreground">
                    {ATTESTED_MODE_COPY.noNodeOnTitle}
                  </span>
                  <span className="text-[12.5px] leading-[1.55] text-muted-foreground">
                    {ATTESTED_MODE_COPY.noNodeOnDetail}
                  </span>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </Fieldset>

      {anyConnected ? (
        <Fieldset title="Approvals" data-testid="connectors-approvals">
          <SettingRow
            inline
            label="Ask before each lookup"
            labelFor="connectors-approval-ask"
            description={mobile ? undefined : 'See what the model wants to read before it runs.'}
          >
            <TouchTarget mobile={mobile}>
              <Switch
                id="connectors-approval-ask"
                data-testid="connectors-approval-ask"
                checked={settings.askBeforeLookup}
                onCheckedChange={(on) => setConnectorSetting('askBeforeLookup', on)}
              />
            </TouchTarget>
          </SettingRow>
          <SettingRow
            inline
            label="Review results before sending"
            labelFor="connectors-approval-review"
            description={
              mobile
                ? undefined
                : // Once attested nodes serve the chat, the operator can no
                  // longer read it (1i).
                  settings.privateConnectors && hasPrivateNode
                  ? "Check what's sent before the model reads it."
                  : 'Check what the operator will see.'
            }
          >
            <TouchTarget mobile={mobile}>
              <Switch
                id="connectors-approval-review"
                data-testid="connectors-approval-review"
                checked={settings.reviewResults}
                onCheckedChange={(on) => setConnectorSetting('reviewResults', on)}
              />
            </TouchTarget>
          </SettingRow>
          {/* "Always allow … in every chat" from a request card, undone here. */}
          {settings.trustedEverywhere.length > 0 ? (
            <SettingRow label="Always allowed in every chat">
              <ul
                className="flex flex-col divide-y divide-border rounded-2xl border border-border"
                data-testid="connectors-trusted-everywhere"
              >
                {settings.trustedEverywhere.map((vendorId) => (
                  <li
                    key={vendorId}
                    className="flex items-center gap-2.5 py-1.5 pr-2 pl-4 text-sm"
                    data-testid={`connectors-trusted-${vendorId}`}
                  >
                    <ConnectorMark vendorId={vendorId} size="sm" />
                    <span className="flex-1">{CONNECTOR_LABELS[vendorId]}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      className={cn('text-muted-foreground', action)}
                      onClick={() => setTrustedEverywhere(vendorId, false)}
                      aria-label={`Ask before ${CONNECTOR_LABELS[vendorId]} lookups again`}
                      data-testid={`connectors-trusted-remove-${vendorId}`}
                    >
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            </SettingRow>
          ) : null}
        </Fieldset>
      ) : null}
    </section>
  )
}

function ClaimColumn({
  icon: Icon,
  text,
  phrase,
}: {
  icon: LucideIcon
  text: string
  phrase: string
}) {
  return (
    <p className="flex gap-2.5 px-4 py-3.5">
      <Icon className="mt-[3px] size-3.5 shrink-0" aria-hidden="true" />
      <span>
        <Emphasize text={text} phrase={phrase} />
      </span>
    </p>
  )
}

function Emphasize({ text, phrase }: { text: string; phrase: string }) {
  const at = text.indexOf(phrase)
  if (at < 0) return <>{text}</>
  return (
    <>
      {text.slice(0, at)}
      <strong className="font-semibold text-foreground">{phrase}</strong>
      {text.slice(at + phrase.length)}
    </>
  )
}

// A 44px hit area around a small control on a phone, without changing
// the control's look.
function TouchTarget({ mobile, children }: { mobile: boolean; children: ReactNode }) {
  return mobile ? (
    <span className="-my-3 flex min-h-11 min-w-11 items-center justify-end">{children}</span>
  ) : (
    <>{children}</>
  )
}

// ─── Rows ─────────────────────────────────────────────────────────────

function Row({
  vendorId,
  title,
  subtitle,
  note,
  action,
  children,
  muted = false,
  testId,
}: {
  vendorId: MarkedConnector
  title: string
  subtitle?: ReactNode
  /** A second muted line under the subtitle, in the same column. */
  note?: ReactNode
  action?: ReactNode
  children?: ReactNode
  muted?: boolean
  testId: string
}) {
  const mobile = useIsMobile()
  return (
    <div className="flex flex-col gap-3 px-4 py-3.5" data-testid={testId}>
      <div className={cn('flex items-center gap-3', mobile && 'min-h-11')}>
        <ConnectorMark vendorId={vendorId} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span
            className={cn(
              'text-sm font-medium',
              muted ? 'text-muted-foreground' : 'text-foreground',
            )}
          >
            {title}
          </span>
          {subtitle ? (
            <span className="flex min-w-0 items-center gap-1.5 text-[12.5px] leading-[1.45] text-muted-foreground">
              {subtitle}
            </span>
          ) : null}
          {note ? (
            <span className="text-[12.5px] leading-[1.45] text-muted-foreground">{note}</span>
          ) : null}
        </div>
        {action ? <div className="flex shrink-0 items-center gap-1">{action}</div> : null}
      </div>
      {children}
    </div>
  )
}

// Row actions are small on a desktop and a 44px target on a phone.
function useActionClass(): string | undefined {
  return useIsMobile() ? 'h-11 px-4' : undefined
}

function Mono({ children }: { children: ReactNode }) {
  return <span className="truncate font-mono text-foreground">{children}</span>
}

// Disconnecting Linear or Notion deletes only the sealed record on this
// device; the grant stays at the vendor until the user removes it there.
// Linear's workspace-less path redirects into the user's workspace. Notion's
// settings are a modal with no address, so it gets Notion's own help.
export const VENDOR_APP_SETTINGS = {
  linear: 'https://linear.app/settings/account/security',
  notion:
    'https://www.notion.com/help/add-and-manage-connections-with-the-api#manage-connections-in-your-workspace',
} as const

// Google Drive's Disconnect revokes the grant only while the token is fresh;
// past that, this is where the user removes it.
export const GOOGLE_ACCOUNT_CONNECTIONS = 'https://myaccount.google.com/connections'

export const FOLDER_DISCONNECT_COPY =
  "Deletes the folder's index on this device. Your files stay as they are."

// The inline confirm every connector's Disconnect goes through. On a
// phone the two actions sit under the text as a full-width pair.
function ConfirmDisconnectRow({
  vendorId,
  label,
  detail,
  vendorLink,
  onConfirm,
  onCancel,
  testId,
}: {
  vendorId: MarkedConnector
  label: string
  detail: string
  /** Where the user withdraws the grant at the vendor, when disconnecting doesn't. */
  vendorLink?: { href: string; text: string }
  onConfirm: () => Promise<void>
  onCancel: () => void
  testId: string
}) {
  const mobile = useIsMobile()
  const action = useActionClass()
  // A Drive revoke or a queued folder delete can take a moment; a Cancel in
  // that window would show the row as kept just before it goes.
  const [pending, setPending] = useState(false)
  const buttons = (
    <>
      <Button
        size="sm"
        className={action}
        variant={mobile ? 'outline' : 'ghost'}
        disabled={pending}
        onClick={onCancel}
      >
        Cancel
      </Button>
      <Button
        size="sm"
        className={action}
        variant="destructive"
        disabled={pending}
        onClick={() => {
          setPending(true)
          void onConfirm()
            // A failed delete leaves the connection as it was; the row goes
            // back to showing it rather than hanging on confirm.
            .catch(() => {})
            .finally(onCancel)
        }}
      >
        Disconnect
      </Button>
    </>
  )
  return (
    <Row
      vendorId={vendorId}
      title={`Disconnect ${label}?`}
      testId={testId}
      subtitle={detail}
      note={
        vendorLink ? (
          <>
            Also remove ZeroSignal in{' '}
            <a
              href={vendorLink.href}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-0.5 text-foreground underline underline-offset-2"
              data-testid={`connector-vendor-settings-${vendorId}`}
            >
              {vendorLink.text}
              <ArrowUpRight className="size-3" aria-hidden="true" />
            </a>
          </>
        ) : undefined
      }
      action={mobile ? undefined : buttons}
    >
      {mobile ? <div className="grid grid-cols-2 gap-2">{buttons}</div> : null}
    </Row>
  )
}

function HostedRow({
  vendorId,
  entry,
  key_,
}: {
  vendorId: Extract<ChatVendorId, 'linear' | 'notion'>
  entry: ConnectorEntry
  key_: ReturnType<typeof useConnectorConnections>['key']
}) {
  const vendor = vendorById(vendorId)!
  const flow = useConnectorConnect(vendor, key_)
  const [confirming, setConfirming] = useState(false)
  // Disconnected elsewhere (another tab): the confirm must not come back with
  // the next connection.
  if (confirming && !entry.connected) setConfirming(false)
  const action = useActionClass()
  const mobile = useIsMobile()
  const label = vendor.label
  const testId = `connector-row-${vendorId}`

  if (flow.phase === 'waiting') {
    return (
      <Row
        vendorId={vendorId}
        title={label}
        testId={testId}
        subtitle={
          <>
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            Finish signing in with {label} in the popup.
          </>
        }
        action={
          <Button size="sm" className={action} variant="ghost" onClick={flow.cancel}>
            Cancel
          </Button>
        }
      />
    )
  }
  if (flow.phase === 'failed' || flow.phase === 'blocked') {
    return (
      <Row
        vendorId={vendorId}
        title={label}
        testId={testId}
        subtitle={
          flow.phase === 'blocked'
            ? 'Allow popups for this site, then try again.'
            : `${label} didn't finish connecting.`
        }
        action={
          <Button size="sm" className={action} variant="outline" onClick={flow.connect}>
            Try again
          </Button>
        }
      />
    )
  }
  if (!entry.connected) {
    return (
      <Row
        vendorId={vendorId}
        title={label}
        testId={testId}
        subtitle="Not connected"
        action={
          <Button
            size="sm"
            className={action}
            variant="outline"
            disabled={!key_}
            onClick={flow.connect}
          >
            Connect
          </Button>
        }
      />
    )
  }
  if (confirming) {
    return (
      <ConfirmDisconnectRow
        vendorId={vendorId}
        label={label}
        detail="Chats keep what they already read."
        vendorLink={{ href: VENDOR_APP_SETTINGS[vendorId], text: `${label}'s settings` }}
        testId={testId}
        onCancel={() => setConfirming(false)}
        onConfirm={async () => {
          const credentialId = key_?.credentialId
          if (!credentialId) return
          // Under the refresh lock: a refresh already inside it would
          // otherwise re-seal the record after this delete.
          await withRefreshLock(credentialId, vendorId, () =>
            deleteConnectorConnection(credentialId, vendorId),
          )
          notifyConnectionChanged(vendorId)
        }}
      />
    )
  }
  if (entry.needsReconnect) {
    return (
      <Row
        vendorId={vendorId}
        title={label}
        testId={testId}
        subtitle={
          <>
            <TriangleAlert className="size-3.5 shrink-0 text-amber-500" aria-hidden="true" />
            <span>Sign-in expired. Chats can&apos;t use {label} until you reconnect.</span>
          </>
        }
        action={
          <Button size="sm" className={action} variant="outline" onClick={flow.connect}>
            Reconnect
          </Button>
        }
      />
    )
  }
  return (
    <Row
      vendorId={vendorId}
      title={label}
      testId={testId}
      subtitle="Connected"
      action={
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon-sm"
              className={mobile ? 'size-11' : undefined}
              variant="ghost"
              aria-label={`${label} options`}
              data-testid={`connector-menu-${vendorId}`}
            >
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-auto">
            <DropdownMenuItem onSelect={flow.connect}>
              <RefreshCw />
              Reconnect
            </DropdownMenuItem>
            <DropdownMenuItem variant="destructive" onSelect={() => setConfirming(true)}>
              <Plug />
              Disconnect
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      }
    />
  )
}

// ─── Google Drive ────────────────────────────────────────────────
// The picked files are the whole of what the model can read, so the row is
// their list: a count that opens into the files, each removable, and Pick
// files to add more. Every button that may need a Google sign-in calls the
// session inside its click, where the popup is allowed to open.

export const DRIVE_PICK_NOTE = 'The model can read only the files you pick.'
export const DRIVE_OTHER_ACCOUNT_COPY =
  "This is a different Google account. Files picked with the other account can't be read."

function DriveRow({
  entry,
  key_,
}: {
  entry: ConnectorEntry
  key_: ReturnType<typeof useConnectorConnections>['key']
}) {
  const session = driveSession()
  const subscribe = useMemo(() => session.subscribe.bind(session), [session])
  const view = useSyncExternalStore(subscribe, () => session.view())
  const [confirming, setConfirming] = useState(false)
  if (confirming && !entry.connected) setConfirming(false)
  const [open, setOpen] = useState(false)
  const action = useActionClass()
  const mobile = useIsMobile()
  const label = CONNECTOR_LABELS.drive
  const testId = 'connector-row-drive'
  const listId = useId()
  // Under the status wherever the Picker is the next click (Connect, or Pick
  // files with nothing picked yet).
  const braveHint = useBraveHint({
    show: useIsBrave(),
    line: DRIVE_BRAVE_LINE,
    trigger: 'How to allow it',
    testId: 'drive-brave',
    steps: <DriveBraveSteps />,
  })

  if (!view.configured) {
    return <Row vendorId="drive" title={label} subtitle="Not configured" muted testId={testId} />
  }
  if (view.phase === 'waiting') {
    return (
      <Row
        vendorId="drive"
        title={label}
        testId={testId}
        subtitle={
          <>
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            Finish signing in with Google in the popup.
          </>
        }
        action={
          <Button size="sm" className={action} variant="ghost" onClick={() => session.cancel()}>
            Cancel
          </Button>
        }
      />
    )
  }
  if (view.phase === 'failed' || view.phase === 'blocked') {
    return (
      <Row
        vendorId="drive"
        title={label}
        testId={testId}
        subtitle={
          view.phase === 'blocked'
            ? 'Allow popups for this site, then try again.'
            : `${label} didn't finish connecting.`
        }
        action={
          <Button size="sm" className={action} variant="outline" onClick={() => session.retry()}>
            Try again
          </Button>
        }
      />
    )
  }
  if (!entry.connected) {
    return (
      <Row
        vendorId="drive"
        title={label}
        testId={testId}
        subtitle="Not connected"
        note={braveHint.line}
        action={
          <Button
            size="sm"
            className={action}
            variant="outline"
            disabled={!key_}
            onClick={() => session.connect()}
          >
            Connect
          </Button>
        }
      >
        {braveHint.steps}
      </Row>
    )
  }
  if (confirming) {
    return (
      // A fresh token is revoked with Google on Disconnect, so the vendor
      // line appears only once it can't be.
      <ConfirmDisconnectRow
        vendorId="drive"
        label={label}
        detail="Chats keep what they already read."
        vendorLink={
          session.revokesOnDisconnect()
            ? undefined
            : { href: GOOGLE_ACCOUNT_CONNECTIONS, text: 'your Google Account' }
        }
        testId={testId}
        onCancel={() => setConfirming(false)}
        onConfirm={() => session.disconnect()}
      />
    )
  }

  const menu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          size="icon-sm"
          className={mobile ? 'size-11' : undefined}
          variant="ghost"
          aria-label={`${label} options`}
          data-testid="connector-menu-drive"
        >
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto">
        <DropdownMenuItem onSelect={() => session.reconnect()}>
          <RefreshCw />
          Reconnect
        </DropdownMenuItem>
        <DropdownMenuItem variant="destructive" onSelect={() => setConfirming(true)}>
          <Plug />
          Disconnect
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )

  if (entry.needsReconnect) {
    return (
      <Row
        vendorId="drive"
        title={label}
        testId={testId}
        subtitle={
          <>
            <TriangleAlert className="size-3.5 shrink-0 text-amber-500" aria-hidden="true" />
            <span>Signed out of Google. Your picked files are kept.</span>
          </>
        }
        action={
          <Button
            size="sm"
            className={action}
            variant="outline"
            onClick={() => session.reconnect()}
          >
            Reconnect
          </Button>
        }
      />
    )
  }

  const otherAccount =
    view.otherAccount.length > 0 ? (
      <div
        className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[12.5px] leading-[1.55] text-muted-foreground"
        data-testid="drive-other-account"
      >
        <span className="flex items-start gap-1.5">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-amber-500" aria-hidden="true" />
          {DRIVE_OTHER_ACCOUNT_COPY}
        </span>
        <Button
          size="sm"
          className={action}
          variant="outline"
          onClick={() => void session.clearOtherAccount()}
        >
          Clear picked files
        </Button>
      </div>
    ) : null

  const n = view.picked.length
  if (n === 0) {
    return (
      <Row
        vendorId="drive"
        title={label}
        testId={testId}
        subtitle={`No files picked. ${DRIVE_PICK_NOTE}`}
        note={braveHint.line}
        action={
          <>
            <Button
              size="sm"
              className={action}
              variant="outline"
              onClick={() => session.pickFiles()}
            >
              Pick files
            </Button>
            {/* Not in the design, but an empty Drive must still be
                disconnectable. */}
            {menu}
          </>
        }
      >
        {braveHint.steps}
      </Row>
    )
  }

  return (
    <Row
      vendorId="drive"
      title={label}
      testId={testId}
      subtitle={
        <button
          type="button"
          className="-mx-1 flex items-center gap-1 rounded px-1 hover:text-foreground"
          aria-expanded={open}
          aria-controls={listId}
          data-testid="drive-files-toggle"
          onClick={() => setOpen((o) => !o)}
        >
          {n} {n === 1 ? 'file' : 'files'} picked
          <ChevronDown
            className={cn('size-3.5 transition-transform', open && 'rotate-180 text-foreground')}
            aria-hidden="true"
          />
        </button>
      }
      action={menu}
    >
      {otherAccount}
      {open ? (
        <div id={listId} className="flex flex-col gap-2 sm:pl-11" data-testid="drive-files">
          <ul className="flex flex-col">
            {view.picked.map((file) => {
              const other = view.otherAccount.includes(file.id)
              return (
                <li
                  key={file.id}
                  className={cn(
                    'flex min-h-8 items-center gap-2 text-[13.5px]',
                    other ? 'text-muted-foreground' : 'text-foreground',
                  )}
                  data-testid="drive-file"
                >
                  <FileText
                    className="size-[15px] shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 truncate">{file.name}</span>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    className={cn('rounded-full', mobile ? 'size-11' : 'size-6')}
                    aria-label={`Remove ${file.name}`}
                    onClick={() => void session.removeFile(file.id)}
                  >
                    <X className="size-[13px]" />
                  </Button>
                </li>
              )
            })}
          </ul>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              size="sm"
              variant="outline"
              className={cn('rounded-full', action)}
              onClick={() => session.pickFiles()}
            >
              <Plus />
              Pick files
            </Button>
            <span className="text-[12.5px] text-muted-foreground">{DRIVE_PICK_NOTE}</span>
          </div>
        </div>
      ) : null}
    </Row>
  )
}

// ─── Local folder ────────────────────────────────────────────────

function ago(ms: number, now = Date.now()): string {
  const min = Math.round((now - ms) / 60_000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  const h = Math.round(min / 60)
  if (h < 24) return `${h} h ago`
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function megabytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${Math.round(bytes / (1024 * 1024))} MB`
}

/**
 * The stats line under the folder's name: where the walk stopped early, what
 * it left out and why, secrets redacted, and the index's size. The file count
 * and the folder's profile are in the subtitle (folderSummary).
 */
export function FolderStatsLine({ stats }: { stats: FolderStats }) {
  const s = stats.skipped
  const parts: ReactNode[] = []
  const n = (value: number) => <span className="text-foreground">{value.toLocaleString()}</span>
  if (stats.stopped === 'scan') {
    parts.push(
      <span key="scan" className="text-foreground">
        Stopped after scanning {stats.visited.toLocaleString()} items. Choose a smaller folder.
      </span>,
    )
  } else if (stats.stopped === 'notes') {
    parts.push(
      <span key="cap">
        Indexed the first {n(stats.notes)} {stats.notes === 1 ? 'file' : 'files'}
      </span>,
    )
  }
  // Stats saved before documents were indexed have none of their reasons.
  const skips: Array<[string, number | undefined, string]> = [
    [
      'notext',
      s.notext,
      s.notext === 1 ? 'scanned document (no text)' : 'scanned documents (no text)',
    ],
    ['failed', s.failed, "couldn't be read"],
    ['timeout', s.timeout, 'took too long to read'],
    ['budget', s.budget, 'over the index limit'],
    ['type', s.type, 'unsupported type'],
    ['code', s.code, s.code === 1 ? 'code file' : 'code files'],
    ['ignored', s.ignored, 'ignored (.gitignore)'],
    ['dependency', s.dependency, s.dependency === 1 ? 'dependency folder' : 'dependency folders'],
    ['secret', s.secret, s.secret === 1 ? 'key file skipped' : 'key files skipped'],
  ]
  for (const [key, value, label] of skips) {
    if (value !== undefined && value > 0) {
      parts.push(
        <span key={key}>
          {n(value)} {label}
        </span>,
      )
    }
  }
  if (stats.redacted > 0) {
    parts.push(
      <span key="redacted" data-testid="folder-redacted">
        {n(stats.redacted)} {stats.redacted === 1 ? 'secret' : 'secrets'} redacted
      </span>,
    )
  }
  parts.push(
    <span key="index">
      <span className="text-foreground">{megabytes(stats.indexBytes)}</span> index, encrypted
    </span>,
    <span key="when">indexed {ago(stats.lastIndexedAt)}</span>,
  )
  return (
    <div
      className="flex flex-wrap gap-x-5 gap-y-1 text-[12.5px] text-muted-foreground"
      data-testid="folder-stats"
    >
      {parts}
    </div>
  )
}

function LocalFolderRow({ entry }: { entry: ConnectorEntry }) {
  const controller = folderController()
  const subscribe = useMemo(() => controller.subscribe.bind(controller), [controller])
  const view = useSyncExternalStore(subscribe, () => controller.view())
  const brave = useIsBraveDesktop()
  const action = useActionClass()
  const mobile = useIsMobile()
  const [confirming, setConfirming] = useState(false)
  const [open, setOpen] = useState(false)
  const statsId = useId()
  const testId = 'connector-row-folder'
  const { capability, phase, name, stats, error, progress } = view
  // Brave can pick a folder once a flag is on, so it gets the way there, not
  // the muted "unsupported" row.
  const braveHint = useBraveHint({
    show: brave && !capability.supported && capability.reason === 'no-picker',
    line: FOLDER_BRAVE_LINE,
    trigger: 'How to turn it on',
    testId: 'folder-brave',
    steps: <FolderBraveSteps />,
  })
  if (confirming && (!entry.connected || name === null)) setConfirming(false)

  if (!capability.supported) {
    return braveHint.line ? (
      <Row vendorId="folder" title="Local folder" testId={testId} subtitle={braveHint.line}>
        {braveHint.steps}
      </Row>
    ) : (
      <Row
        vendorId="folder"
        title="Local folder"
        muted
        testId={testId}
        subtitle="Needs desktop Chrome or Edge."
      />
    )
  }

  if (!entry.connected || name === null) {
    return (
      <Row
        vendorId="folder"
        title="Local folder"
        testId={testId}
        subtitle="Notes or docs, indexed on this device."
        action={
          <Button
            size="sm"
            className={action}
            variant="outline"
            disabled={phase === 'indexing'}
            onClick={() => void controller.connect()}
          >
            Choose folder
          </Button>
        }
      >
        <ReadOnlyNote />
      </Row>
    )
  }

  if (phase === 'indexing') {
    return (
      <Row
        vendorId="folder"
        title="Local folder"
        testId={testId}
        subtitle={
          <>
            <span className="shrink-0">Indexing</span> <Mono>{name}</Mono>
            {progress && progress.total > 0 ? (
              <span className="shrink-0" data-testid="folder-progress">
                {' '}
                · {progress.done.toLocaleString()} of {progress.total.toLocaleString()}{' '}
                {progress.total === 1 ? 'file' : 'files'}
              </span>
            ) : null}
          </>
        }
      >
        <div className="h-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
          {progress && progress.total > 0 ? (
            // Determinate once the walk knows how many files there are.
            <div
              className="h-full rounded-full bg-primary/60 transition-[width] duration-300"
              style={{ width: `${Math.min(100, (progress.done / progress.total) * 100)}%` }}
            />
          ) : (
            <div className="h-full w-1/3 animate-pulse rounded-full bg-primary/60" />
          )}
        </div>
      </Row>
    )
  }

  if (confirming) {
    return (
      <ConfirmDisconnectRow
        vendorId="folder"
        label="Local folder"
        detail={FOLDER_DISCONNECT_COPY}
        testId={testId}
        onCancel={() => setConfirming(false)}
        onConfirm={() => controller.disconnect()}
      />
    )
  }

  // Lapsed access keeps everything the row showed: the folder and its stats
  // stay, with the way back in front of them (not greyed out).
  if (entry.needsReconnect) {
    return (
      <Row
        vendorId="folder"
        title="Local folder"
        testId={testId}
        subtitle={
          <>
            <span className="shrink-0">Allow access to</span> <Mono>{name}</Mono>{' '}
            <span className="shrink-0">again.</span>
          </>
        }
        action={
          // The click is the user gesture Chrome's permission prompt needs.
          <Button
            size="sm"
            className={action}
            variant="outline"
            onClick={() => void controller.reconnect()}
          >
            Allow
          </Button>
        }
      >
        {stats ? <FolderStatsLine stats={stats} /> : null}
        <ReadOnlyNote />
        <p
          className="text-[12.5px] leading-[1.55] text-muted-foreground"
          data-testid="folder-steer"
        >
          {FOLDER_RECONNECT_STEER_COPY}
        </p>
      </Row>
    )
  }

  // The stats fold behind the subtitle's chevron: the count is the
  // usual question, the skip reasons the occasional one.
  return (
    <Row
      vendorId="folder"
      title="Local folder"
      testId={testId}
      subtitle={
        stats ? (
          <button
            type="button"
            className="-mx-1 flex min-w-0 items-center gap-1.5 rounded px-1 hover:text-foreground"
            aria-expanded={open}
            aria-controls={statsId}
            data-testid="folder-stats-toggle"
            onClick={() => setOpen((o) => !o)}
          >
            <Mono>{name}</Mono>
            <span className="shrink-0" data-testid="folder-summary">
              · {folderSummary(stats)}
            </span>
            <ChevronDown
              className={cn(
                'size-3.5 shrink-0 transition-transform',
                open && 'rotate-180 text-foreground',
              )}
              aria-hidden="true"
            />
          </button>
        ) : (
          <Mono>{name}</Mono>
        )
      }
      action={
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon-sm"
              className={mobile ? 'size-11' : undefined}
              variant="ghost"
              aria-label="Local folder options"
              data-testid="connector-menu-folder"
            >
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-auto">
            <DropdownMenuItem onSelect={() => void controller.reindex('incremental')}>
              <RefreshCw />
              Re-index
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void controller.connect()}>
              <FolderOpen />
              Change folder
            </DropdownMenuItem>
            <DropdownMenuItem variant="destructive" onSelect={() => setConfirming(true)}>
              <Plug />
              Disconnect
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      }
    >
      {stats && open ? (
        <div id={statsId}>
          <FolderStatsLine stats={stats} />
        </div>
      ) : null}
      {error ? <p className="text-[12.5px] text-destructive">{error}</p> : null}
    </Row>
  )
}

function ReadOnlyNote() {
  return (
    <p
      className="text-[12.5px] leading-[1.55] text-muted-foreground"
      data-testid="folder-read-only"
    >
      {FOLDER_READ_ONLY_COPY}
    </p>
  )
}
