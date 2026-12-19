import { createFileRoute, Link, notFound } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ArrowLeft, Cable, Check, Copy } from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Textarea } from '@/components/ui/textarea'

import { useSession } from '../auth/session-provider'
import { CHAT_VENDOR_IDS, type ChatVendorId } from '../connectors/chat-allowlist'
import {
  connectorToolsStore,
  warmConnectorTools,
  type VendorToolsView,
} from '../connectors/chat-connectors'
import { toolsArrayBytes } from '../connectors/chat-definitions'
import { CONNECTORS_DEK_INFO } from '../connectors/codec-store'
import {
  CONNECTOR_MODEL_DENYLIST,
  getGuardSwitches,
  setGuardSwitch,
  subscribeGuard,
  type GuardSwitches,
} from '../connectors/guardrails'
import { notifyConnectionChanged } from '../connectors/connectors-events'
import { LocalFolderCard } from '../connectors/folder/local-folder-card'
import { withRefreshLock } from '../connectors/token-refresh'
import {
  deleteConnectorConnection,
  loadConnectorConnection,
  saveConnectorConnection,
  type ConnectorConnection,
} from '../connectors/connection-store'
import { connectorRedirectUrl, waitForOAuthCallback } from '../connectors/oauth-callback'
import { firstCorsFailure, type ProbeFetchEntry } from '../connectors/probe-log'
import type {
  ConnectOutcome,
  ProbeEvent,
  ProbeHooks,
  RefreshOutcome,
  SessionOutcome,
} from '../connectors/probe'
import { CONNECTOR_VENDORS, type ConnectorVendor, type ProbeCall } from '../connectors/vendors'
import { connectorsEnabled } from '../lib/build-target'
import { useOperatorCatalog } from '../operators/catalog'
import {
  connectorVerdictForNode,
  teeAttestation,
  teeBindingFor,
  teeVerdictPosture,
  useTeeAttestationVersion,
} from '../operators/tee-attestation'
import { createAgeCodec } from '../persistence/age-codec'
import type { EncryptionCodec } from '../persistence/codec'

// `/dev/connectors` — a bare connection probe for each connector.
//
// For each vendor's hosted MCP server it runs discovery → dynamic client
// registration → PKCE popup → token exchange → initialize / tools/list / one
// read-only tools/call, and records what a BROWSER can and cannot do at each
// step. It touches nothing in the chat pipeline, the tool loop or escrow.
//
// Gated by the `VITE_ZS_CONNECTORS=1` build flag (see `connectorsEnabled`)
// rather than `import.meta.env.DEV`, so it runs on a deployed build, where
// OAuth redirect URIs and the passkey's RP ID are bound. Needs a signed-in session: connections are sealed under a key derived
// from the rootKey.

export const Route = createFileRoute('/dev/connectors')({
  beforeLoad: () => {
    if (!connectorsEnabled()) throw notFound()
  },
  component: ConnectorsRoute,
  head: () => ({ meta: [{ title: 'ZeroSignal — Connectors probe' }] }),
})

// Dynamic, so the MCP SDK and zod land in their own chunk, fetched only when a
// probe action runs. A static import here would pull them into the route's
// chunk at best and the main bundle at worst.
type ProbeModule = typeof import('../connectors/probe')
let probeModule: Promise<ProbeModule> | null = null
function loadProbe(): Promise<ProbeModule> {
  probeModule ??= import('../connectors/probe')
  return probeModule
}

// The literal flag, not connectorsEnabled(): the bundler folds it, so a build
// without connectors drops this page and everything only it imports (the chat
// connector runtime, the probe, the MCP SDK) instead of shipping them behind
// the notFound above.
function ConnectorsRoute() {
  return import.meta.env.VITE_ZS_CONNECTORS === '1' ? <ConnectorsProbePage /> : null
}

function ConnectorsProbePage() {
  const session = useSession()
  const authenticated = session.ready && session.publicKey !== null
  const [codec, setCodec] = useState<EncryptionCodec | null>(null)
  const [signInError, setSignInError] = useState<string | null>(null)
  const [signingIn, setSigningIn] = useState(false)

  useEffect(() => {
    if (!authenticated || !session.client) {
      setCodec(null)
      return
    }
    let cancelled = false
    void session.client
      .derive(CONNECTORS_DEK_INFO)
      .then((identity) => createAgeCodec(identity))
      .then((built) => {
        if (!cancelled) setCodec(built)
      })
      .catch((err: unknown) => {
        if (!cancelled) setSignInError(`could not derive ${CONNECTORS_DEK_INFO}: ${String(err)}`)
      })
    return () => {
      cancelled = true
    }
  }, [authenticated, session.client])

  // Sign in in place, as /cli does: navigating to /login would lose the page.
  const onSignIn = useCallback(async () => {
    setSigningIn(true)
    setSignInError(null)
    try {
      if (session.hasWarmRecord) await session.warmStart()
      else await session.coldStart()
    } catch (err) {
      setSignInError(String(err))
    } finally {
      setSigningIn(false)
    }
  }, [session])

  return (
    <main className="mx-auto flex max-w-5xl flex-col gap-4 px-4 py-6 md:py-8">
      <header className="flex items-center gap-2">
        <Button asChild variant="ghost" size="sm" className="-ml-2 h-8 px-2">
          <Link to="/chat/new">
            <ArrowLeft />
            <span>Back to chat</span>
          </Link>
        </Button>
        <span className="text-muted-foreground/40">·</span>
        <Cable className="size-5 text-muted-foreground" />
        <h1 className="font-heading text-xl font-semibold">Connectors probe</h1>
      </header>
      <p className="text-sm text-muted-foreground">
        Browser-direct OAuth against each vendor&apos;s hosted MCP server, with the token sealed
        under your passkey. No ZeroSignal server is involved. Read-only calls only. Redirect URI:{' '}
        <code className="text-xs">{connectorRedirectUrl()}</code>
      </p>

      <GuardrailsPanel />

      {!session.ready ? (
        <p className="text-sm text-muted-foreground">Loading session…</p>
      ) : !authenticated || !session.credentialId ? (
        <Card>
          <CardHeader>
            <CardTitle>Sign in first</CardTitle>
            <CardDescription>
              Connections are sealed under a key derived from your passkey, so the probe needs an
              unlocked session.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            <Button onClick={() => void onSignIn()} disabled={signingIn} className="w-fit">
              {session.hasWarmRecord ? 'Unlock with passkey' : 'Sign in with passkey'}
            </Button>
            {signInError && <p className="text-sm text-destructive">{signInError}</p>}
          </CardContent>
        </Card>
      ) : !codec ? (
        <p className="text-sm text-muted-foreground">
          {signInError ?? 'Deriving the connectors key…'}
        </p>
      ) : (
        <>
          {CONNECTOR_VENDORS.map((vendor) => (
            <VendorCard
              key={vendor.id}
              vendor={vendor}
              credentialId={session.credentialId as string}
              codec={codec}
            />
          ))}
          <LocalFolderCard
            chatPanel={(connected) => <ChatToolsPanel vendorId="folder" connected={connected} />}
          />
        </>
      )}
    </main>
  )
}

type LogLine = ProbeEvent & { seq: number }

interface RunState {
  connectSource: 'fresh' | 'storage' | null
  connect: ConnectOutcome | null
  connectError: string | null
  session: SessionOutcome | null
  refresh: RefreshOutcome | null
}

const EMPTY_RUN: RunState = {
  connectSource: null,
  connect: null,
  connectError: null,
  session: null,
  refresh: null,
}

function VendorCard({
  vendor,
  credentialId,
  codec,
}: {
  vendor: ConnectorVendor
  credentialId: string
  codec: EncryptionCodec
}) {
  const [connection, setConnection] = useState<ConnectorConnection | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [log, setLog] = useState<LogLine[]>([])
  const [run, setRun] = useState<RunState>(EMPTY_RUN)
  const [pickTool, setPickTool] = useState('')
  const [pickArgs, setPickArgs] = useState('{}')
  const [probe, setProbe] = useState<ProbeModule | null>(null)
  const [copied, setCopied] = useState(false)
  const seq = useRef(0)
  const abort = useRef<AbortController | null>(null)

  useEffect(() => {
    let cancelled = false
    void loadConnectorConnection(credentialId, vendor.id, codec)
      .then((c) => {
        if (cancelled) return
        setConnection(c)
        if (c) setRun((r) => ({ ...r, connectSource: 'storage' }))
      })
      .finally(() => {
        if (!cancelled) setLoaded(true)
      })
    return () => {
      cancelled = true
    }
  }, [credentialId, vendor.id, codec])

  const hooks = useMemo<ProbeHooks>(
    () => ({
      vendor,
      redirectUrl: connectorRedirectUrl(),
      emit: (event) => setLog((l) => [...l, { ...event, seq: seq.current++ }]),
      persist: async (c) => {
        await saveConnectorConnection(credentialId, c, codec)
        setConnection(c)
      },
    }),
    [vendor, credentialId, codec],
  )

  const runSession = useCallback(
    async (mod: ProbeModule, c: ConnectorConnection) => {
      let pick: ProbeCall | null = null
      if (pickTool) {
        try {
          pick = { tool: pickTool, args: JSON.parse(pickArgs) as Record<string, unknown> }
        } catch {
          hooks.emit({
            kind: 'note',
            at: Date.now(),
            level: 'error',
            text: 'tool arguments are not valid JSON',
          })
          return
        }
      }
      const outcome = await mod.runSession(hooks, c, pick)
      setRun((r) => ({ ...r, session: outcome }))
    },
    [hooks, pickTool, pickArgs],
  )

  const onConnect = useCallback(async () => {
    // Opened synchronously inside the click, blank: discovery and registration
    // run first, and a window.open after those awaits is a popup the browser
    // blocks. The provider navigates this window once it has the URL.
    const popup = window.open(
      'about:blank',
      `zs-connect-${vendor.id}`,
      'popup,width=520,height=720',
    )
    if (!popup) {
      hooks.emit({
        kind: 'note',
        at: Date.now(),
        level: 'error',
        text: 'popup blocked — allow popups for this origin',
      })
      return
    }
    const controller = new AbortController()
    abort.current = controller
    setBusy('connect')
    setLog([])
    setRun({ ...EMPTY_RUN, connectSource: 'fresh' })
    try {
      const mod = await loadProbe()
      setProbe(mod)
      const outcome = await mod.connectVendor(hooks, {
        popup,
        awaitCallback: (state) => waitForOAuthCallback({ popup, state, signal: controller.signal }),
      })
      setRun((r) => ({ ...r, connect: outcome }))
      notifyConnectionChanged(vendor.id)
      await runSession(mod, outcome.connection)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setRun((r) => ({ ...r, connectError: message }))
      hooks.emit({ kind: 'note', at: Date.now(), level: 'error', text: message })
    } finally {
      if (!popup.closed) popup.close()
      abort.current = null
      setBusy(null)
    }
  }, [vendor.id, hooks, runSession])

  const onRun = useCallback(async () => {
    if (!connection) return
    setBusy('run')
    try {
      const mod = await loadProbe()
      setProbe(mod)
      // The probe's SDK client refreshes by itself on a 401. Holding the
      // vendor's refresh lock for the whole run, with the record re-read
      // inside it, keeps that refresh from racing chat's or spending a token
      // chat already rotated.
      await withRefreshLock(credentialId, vendor.id, async () => {
        const current =
          (await loadConnectorConnection(credentialId, vendor.id, codec)) ?? connection
        await runSession(mod, current)
      })
    } finally {
      setBusy(null)
    }
  }, [connection, runSession, credentialId, vendor.id, codec])

  const onRefresh = useCallback(async () => {
    if (!connection) return
    setBusy('refresh')
    try {
      const mod = await loadProbe()
      setProbe(mod)
      // Under the same lock as chat's refreshes, re-reading the sealed record
      // first: refresh tokens rotate, so refreshing a copy another tab already
      // spent would strand both (connectors/token-refresh.ts).
      const outcome = await withRefreshLock(credentialId, vendor.id, async () => {
        const current =
          (await loadConnectorConnection(credentialId, vendor.id, codec)) ?? connection
        return mod.refreshConnection(hooks, current)
      })
      setRun((r) => ({ ...r, refresh: outcome }))
    } finally {
      setBusy(null)
    }
  }, [connection, hooks, credentialId, vendor.id, codec])

  const onDisconnect = useCallback(async () => {
    // Under the refresh lock: a refresh already inside it would otherwise
    // re-seal the record after this delete, reviving the connection.
    await withRefreshLock(credentialId, vendor.id, () =>
      deleteConnectorConnection(credentialId, vendor.id),
    )
    notifyConnectionChanged(vendor.id)
    setConnection(null)
    setRun(EMPTY_RUN)
    hooks.emit({ kind: 'note', at: Date.now(), level: 'info', text: 'sealed connection deleted' })
  }, [credentialId, vendor.id, hooks])

  const fetchEntries = useMemo(
    () => log.flatMap((l) => (l.kind === 'fetch' ? [l.entry] : [])),
    [log],
  )
  const results = useMemo(
    () => deriveResults(run, connection, fetchEntries),
    [run, connection, fetchEntries],
  )

  const onCopy = useCallback(() => {
    // Everything here is already token-free: results are derived facts, and
    // the log holds names and statuses. Safe to paste into a bug report.
    const report = {
      vendor: vendor.id,
      serverUrl: vendor.serverUrl,
      origin: window.location.origin,
      at: new Date().toISOString(),
      results,
      tools: run.session?.tools ?? null,
      log: log.map(({ seq: _seq, ...rest }) => rest),
    }
    void navigator.clipboard.writeText(JSON.stringify(report, null, 2)).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }, [vendor, results, run.session, log])

  const callable = useMemo(
    () =>
      probe && run.session?.tools
        ? run.session.tools.filter((t) => probe.isCallAllowed(t, probe.probeCallNames(vendor)))
        : [],
    [probe, run.session, vendor],
  )

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          {vendor.label}
          {vendor.stretch && <Badge variant="outline">stretch</Badge>}
          {connection && <Badge variant="secondary">sealed connection</Badge>}
        </CardTitle>
        <CardDescription>
          <code className="text-xs">{vendor.serverUrl}</code>
          {vendor.scope && (
            <>
              {' '}
              · scope <code className="text-xs">{vendor.scope}</code>
            </>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => void onConnect()} disabled={busy !== null}>
            Connect
          </Button>
          {busy === 'connect' && (
            <Button size="sm" variant="outline" onClick={() => abort.current?.abort()}>
              Cancel
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() => void onRun()}
            disabled={!connection || busy !== null}
          >
            Run tools (sealed connection)
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void onRefresh()}
            disabled={!connection?.tokens.refresh_token || busy !== null}
          >
            Refresh
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void onDisconnect()}
            disabled={!connection || busy !== null}
          >
            Disconnect
          </Button>
          <Button size="sm" variant="ghost" onClick={onCopy} disabled={log.length === 0}>
            {copied ? <Check /> : <Copy />} Copy results
          </Button>
        </div>

        {loaded && connection && <SealedSummary connection={connection} />}

        {isChatVendor(vendor.id) && (
          <ChatToolsPanel vendorId={vendor.id} connected={connection !== null} />
        )}

        <ResultsTable results={results} />

        {run.session?.tools && <ToolsTable tools={run.session.tools} />}

        {callable.length > 0 && (
          <div className="flex flex-col gap-2 rounded-md border p-3">
            <div className="text-xs font-medium">Read-only call for the next run</div>
            <select
              className="h-8 w-fit rounded-md border bg-transparent px-2 text-sm"
              value={pickTool}
              onChange={(e) => setPickTool(e.target.value)}
            >
              <option value="">(vendor default)</option>
              {callable.map((t) => (
                <option key={t.name} value={t.name}>
                  {t.name}
                </option>
              ))}
            </select>
            {pickTool && (
              <Textarea
                className="font-mono text-xs"
                rows={3}
                value={pickArgs}
                onChange={(e) => setPickArgs(e.target.value)}
              />
            )}
          </div>
        )}

        {run.session?.call && (
          <div className="flex flex-col gap-1">
            <div className="text-xs font-medium">
              tools/call {run.session.call.tool} {run.session.call.isError ? '(tool error)' : ''}
            </div>
            <pre className="max-h-64 overflow-auto rounded-md bg-muted p-2 text-xs whitespace-pre-wrap">
              {run.session.call.preview}
            </pre>
          </div>
        )}

        {log.length > 0 && <StepLog log={log} />}
      </CardContent>
    </Card>
  )
}

function SealedSummary({ connection }: { connection: ConnectorConnection }) {
  const expires = connection.expiresAt
  return (
    <div className="rounded-md border p-3 text-xs text-muted-foreground">
      Sealed at {new Date(connection.savedAt).toLocaleString()} · access token{' '}
      {expires === null
        ? 'has no stated expiry'
        : expires > Date.now()
          ? `expires ${new Date(expires).toLocaleString()}`
          : `expired ${new Date(expires).toLocaleString()}`}{' '}
      · refresh token {connection.tokens.refresh_token ? 'present' : 'absent'} · issuer{' '}
      {connection.discovery.authorizationServerMetadata?.issuer ??
        connection.discovery.authorizationServerUrl}
    </div>
  )
}

interface ResultRow {
  label: string
  value: string
  tone: 'ok' | 'warn' | 'bad' | 'none'
}

function stepStatus(entries: readonly ProbeFetchEntry[], step: string): ResultRow['tone'] | null {
  const hits = entries.filter((e) => e.step === step)
  if (hits.length === 0) return null
  const last = hits[hits.length - 1]
  if (last.error) return 'bad'
  return last.status !== null && last.status < 300 ? 'ok' : 'bad'
}

function describe(
  tone: ResultRow['tone'] | null,
  ok = 'ok',
  bad = 'failed',
): Pick<ResultRow, 'value' | 'tone'> {
  if (tone === null) return { value: '—', tone: 'none' }
  return tone === 'ok' ? { value: ok, tone } : { value: bad, tone }
}

function deriveResults(
  run: RunState,
  connection: ConnectorConnection | null,
  entries: readonly ProbeFetchEntry[],
): ResultRow[] {
  const rows: ResultRow[] = []
  const unauth = run.connect?.unauthenticated
  rows.push({
    label: 'Unauthenticated 401',
    value: unauth
      ? `${unauth.status ?? 'blocked'} · WWW-Authenticate ${unauth.wwwAuthenticateReadable ? 'readable' : 'NOT readable'}`
      : '—',
    tone: !unauth ? 'none' : unauth.wwwAuthenticateReadable ? 'ok' : 'warn',
  })
  rows.push({
    label: 'Discovery (PRM → AS metadata)',
    ...describe(stepStatus(entries, 'discovery: authorization server')),
  })
  rows.push({ label: 'DCR (public client)', ...describe(stepStatus(entries, 'dcr (register)')) })
  // Only a failure once registration succeeded is the popup's: anything
  // earlier never opened the authorize page.
  const popupFailed =
    !run.connect && run.connectError !== null && stepStatus(entries, 'dcr (register)') === 'ok'
  rows.push({
    label: 'PKCE popup callback',
    value: run.connect ? `ok via ${run.connect.callbackChannel}` : popupFailed ? 'failed' : '—',
    tone: run.connect ? 'ok' : popupFailed ? 'bad' : 'none',
  })
  rows.push({
    label: 'Token exchange',
    ...describe(stepStatus(entries, 'token (authorization_code)')),
  })
  const tokens = connection?.tokens
  rows.push({
    label: 'Token lifetime',
    value: tokens
      ? tokens.expires_in !== undefined
        ? `${tokens.expires_in}s`
        : 'no expires_in'
      : '—',
    tone: tokens ? 'ok' : 'none',
  })
  rows.push({
    label: 'Refresh token',
    value: tokens ? (tokens.refresh_token ? 'issued' : 'not issued') : '—',
    tone: tokens ? (tokens.refresh_token ? 'ok' : 'warn') : 'none',
  })
  rows.push({
    label: 'Refresh works',
    value: run.refresh
      ? run.refresh.ok
        ? `yes (${run.refresh.rotated ? 'rotated' : 'not rotated'})`
        : `no: ${run.refresh.error}`
      : '—',
    tone: run.refresh ? (run.refresh.ok ? 'ok' : 'bad') : 'none',
  })
  const s = run.session
  rows.push({
    label: 'initialize / tools/list / tools/call',
    value: s
      ? [
          s.initialized ? 'ok' : 'failed',
          s.tools ? `${s.tools.length} tools` : '—',
          s.call ? (s.call.isError ? 'tool error' : 'ok') : '—',
        ].join(' / ')
      : '—',
    tone: !s ? 'none' : s.initialized && s.tools && !s.error ? 'ok' : 'bad',
  })
  const verdict = s?.verdict
  rows.push({
    label: 'Mcp-Session-Id',
    value: !verdict
      ? '—'
      : verdict.kind === 'exposed'
        ? 'exposed (readable)'
        : verdict.kind === 'stateless'
          ? 'stateless (none readable, not required)'
          : verdict.kind === 'blocked'
            ? `BLOCKED — stateful, header not readable (${verdict.step} → ${verdict.status ?? 'no response'})`
            : `unknown: ${verdict.reason}`,
    tone: !verdict
      ? 'none'
      : verdict.kind === 'blocked'
        ? 'bad'
        : verdict.kind === 'unknown'
          ? 'warn'
          : 'ok',
  })
  rows.push({
    label: 'Readable MCP response headers',
    value: s ? s.readableHeaders.join(', ') || '(none)' : '—',
    tone: 'none',
  })
  const cors = firstCorsFailure(entries)
  rows.push({
    label: 'CORS failure',
    value: cors ? `${cors.step} (${cors.url})` : entries.length ? 'none' : '—',
    tone: cors ? 'bad' : entries.length ? 'ok' : 'none',
  })
  rows.push({
    label: 'Reused sealed connection',
    value: run.connectSource === 'storage' && s ? (s.initialized ? 'yes — no re-auth' : 'no') : '—',
    tone: run.connectSource === 'storage' && s ? (s.initialized ? 'ok' : 'bad') : 'none',
  })
  const origin = typeof window === 'undefined' ? '' : window.location.origin
  const localhost = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
  const exchanged = stepStatus(entries, 'token (authorization_code)') === 'ok'
  rows.push({
    label: 'Localhost redirect accepted',
    value: !localhost
      ? `n/a (${origin})`
      : exchanged
        ? 'yes'
        : run.connectError
          ? 'unconfirmed'
          : '—',
    tone: localhost && exchanged ? 'ok' : 'none',
  })
  return rows
}

const TONE_CLASS: Record<ResultRow['tone'], string> = {
  ok: 'text-emerald-500',
  warn: 'text-amber-500',
  bad: 'text-destructive',
  none: 'text-muted-foreground',
}

function ResultsTable({ results }: { results: ResultRow[] }) {
  return (
    <table className="w-full text-sm">
      <tbody>
        {results.map((r) => (
          <tr key={r.label} className="border-b last:border-0">
            <td className="py-1 pr-4 align-top text-muted-foreground">{r.label}</td>
            <td className={`py-1 align-top font-mono text-xs ${TONE_CLASS[r.tone]}`}>{r.value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function isChatVendor(id: string): id is ChatVendorId {
  return (CHAT_VENDOR_IDS as readonly string[]).includes(id)
}

const STATUS_LABEL: Record<VendorToolsView['status'], string> = {
  idle: 'not loaded',
  warming: 'loading tools…',
  ready: 'ready',
  'needs-reconnect': 'needs reconnecting',
  error: 'could not load tools',
}

const GUARD_SWITCH_LABELS: Record<keyof GuardSwitches, string> = {
  suppressWeb: 'Suppress web tools on connector turns',
  attestedOnly: 'Connectors only on attested nodes',
}

// Interim privacy guardrails (connectors/guardrails.ts). Dev switches until the
// production Settings surface exists; the node table is this tab's own view of
// every node advertising a TEE, which is what the attested gate reads. It mounts
// the catalog itself (which also drives TEE verification): the chat's dispatch
// snapshot is cleared when chat unmounts, so it is always empty here.
function GuardrailsPanel() {
  const switches = useSyncExternalStore(subscribeGuard, getGuardSwitchesStable)
  useTeeAttestationVersion()
  const { rows } = useOperatorCatalog()
  const teeRows = rows.filter((r) => r.tee)
  return (
    <Card>
      <CardHeader>
        <CardTitle>Guardrails</CardTitle>
        <CardDescription>
          Interim rules for the privacy-posture evidence. Each turn journals its decision as{' '}
          <code>request:connector-guardrails</code> (metadata only).
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        {(Object.keys(GUARD_SWITCH_LABELS) as Array<keyof GuardSwitches>).map((name) => (
          <label key={name} className="flex items-center gap-2">
            {/* Native, like "Use in chat" below: the app's Switch would split
                chunks shared with the app. */}
            <input
              type="checkbox"
              checked={switches[name]}
              onChange={(e) => setGuardSwitch(name, e.target.checked)}
              data-testid={`guard-switch-${name}`}
            />
            {GUARD_SWITCH_LABELS[name]}
          </label>
        ))}
        <div className="text-xs text-muted-foreground">
          Connector model denylist (by family): <code>{CONNECTOR_MODEL_DENYLIST.join(', ')}</code>
        </div>
        <div className="text-xs">
          <div className="font-medium">Nodes advertising a TEE (this tab)</div>
          {teeRows.length === 0 ? (
            <div className="text-muted-foreground">
              None yet — the catalog is still loading, or no node advertises a TEE.
            </div>
          ) : (
            <table className="w-full font-mono">
              <thead className="text-muted-foreground">
                <tr>
                  <th className="text-left">node</th>
                  <th className="text-left">mode</th>
                  <th className="text-left">verdict</th>
                  <th className="text-left">plaintext</th>
                  <th className="text-left">zdr</th>
                  <th className="text-left">gate</th>
                </tr>
              </thead>
              <tbody>
                {teeRows.map((r) => {
                  const state = teeAttestation(teeBindingFor(r))
                  return (
                    <tr key={`${r.operator.id}:${r.operator.nodeId}`}>
                      <td>
                        {String(r.operator.id)}/{String(r.operator.nodeId)}
                      </td>
                      <td>{r.tee?.mode}</td>
                      <td>{state?.status ?? 'no ephemeral'}</td>
                      <td>{teeVerdictPosture(state?.verdict)?.plaintext_terminates ?? '—'}</td>
                      <td>{String(teeVerdictPosture(state?.verdict)?.zero_retention ?? '—')}</td>
                      <td>
                        {connectorVerdictForNode([r], {
                          operatorId: r.operator.id,
                          nodeId: r.operator.nodeId,
                          recipient: r.ephemeralRecipient ?? '',
                        })}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>
      </CardContent>
    </Card>
  )
}

// useSyncExternalStore needs a stable snapshot: the same object comes back
// until a switch actually changes.
let guardSnapshot: GuardSwitches | null = null
function getGuardSwitchesStable(): GuardSwitches {
  const next = getGuardSwitches()
  if (
    !guardSnapshot ||
    guardSnapshot.suppressWeb !== next.suppressWeb ||
    guardSnapshot.attestedOnly !== next.attestedOnly
  ) {
    guardSnapshot = next
  }
  return guardSnapshot
}

// The curated read-only tools chat offers for this vendor. Whether a
// chat offers them is that chat's choice (the composer's + menu); this only
// loads the definitions so their sizes can be read. The sizes are what each
// paid round re-bills; `vendor` is the untrimmed definition with the vendor's
// own description, `curated` is what the model actually gets.
function ChatToolsPanel({ vendorId, connected }: { vendorId: ChatVendorId; connected: boolean }) {
  const view = useSyncExternalStore(connectorToolsStore.subscribe, connectorToolsStore.getView)[
    vendorId
  ]
  const bytes = toolsArrayBytes(view.tools)
  return (
    <div className="flex flex-col gap-2 rounded-md border p-3 text-xs">
      <div className="flex items-center gap-2 font-medium">
        Chat tools
        <Button
          size="xs"
          variant="outline"
          disabled={!connected}
          onClick={() => void warmConnectorTools([vendorId])}
        >
          Load definitions
        </Button>
        {connected && (
          <Badge variant={view.status === 'needs-reconnect' ? 'destructive' : 'outline'}>
            {STATUS_LABEL[view.status]}
          </Badge>
        )}
      </div>
      {view.tools.length > 0 && (
        <>
          <div className="text-muted-foreground">
            {view.tools.length} curated tools · {bytes} bytes in tools[] (~
            {Math.ceil(bytes / 2)} reserve tokens per round)
          </div>
          <table className="w-full font-mono">
            <thead className="text-muted-foreground">
              <tr>
                <th className="text-left">offered as</th>
                <th className="text-right">vendor bytes</th>
                <th className="text-right">curated bytes</th>
                <th className="text-left pl-3">dropped properties</th>
              </tr>
            </thead>
            <tbody>
              {view.tools.map((t) => (
                <tr key={t.definition.name}>
                  <td>{t.definition.name}</td>
                  <td className="text-right">{t.vendorBytes}</td>
                  <td className="text-right">{t.curatedBytes}</td>
                  <td className="pl-3">{t.dropped.join(', ') || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <details>
            <summary className="cursor-pointer">Curated definitions (what the model sees)</summary>
            <pre className="mt-1 max-h-64 overflow-auto rounded-md bg-muted p-2 whitespace-pre-wrap">
              {JSON.stringify(
                view.tools.map((t) => t.definition),
                null,
                2,
              )}
            </pre>
          </details>
        </>
      )}
      {view.missing.length > 0 && (
        <div className="text-amber-500">
          Not offered (not listed, or not read-only): {view.missing.join(', ')}
        </div>
      )}
    </div>
  )
}

function ToolsTable({ tools }: { tools: NonNullable<SessionOutcome['tools']> }) {
  return (
    <details className="text-xs">
      <summary className="cursor-pointer font-medium">
        {tools.length} tools · descriptions {tools.reduce((n, t) => n + t.descriptionLength, 0)}{' '}
        chars · definitions {tools.reduce((n, t) => n + t.definitionBytes, 0)} bytes
      </summary>
      <table className="mt-2 w-full font-mono">
        <thead className="text-muted-foreground">
          <tr>
            <th className="text-left">name</th>
            <th className="text-right">desc chars</th>
            <th className="text-right">def bytes</th>
            <th className="text-right">readOnly</th>
          </tr>
        </thead>
        <tbody>
          {tools.map((t) => (
            <tr key={t.name}>
              <td>{t.name}</td>
              <td className="text-right">{t.descriptionLength}</td>
              <td className="text-right">{t.definitionBytes}</td>
              <td className="text-right">
                {t.readOnlyHint === null ? '—' : String(t.readOnlyHint)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  )
}

const LEVEL_CLASS = {
  info: 'text-muted-foreground',
  ok: 'text-emerald-500',
  warn: 'text-amber-500',
  error: 'text-destructive',
  stop: 'font-semibold text-destructive',
} as const

function StepLog({ log }: { log: LogLine[] }) {
  return (
    <div className="max-h-96 overflow-auto rounded-md bg-muted p-2 font-mono text-xs">
      {log.map((line) =>
        line.kind === 'note' ? (
          <div key={line.seq} className={LEVEL_CLASS[line.level]}>
            {line.level === 'stop' ? '■ ' : '• '}
            {line.text}
          </div>
        ) : (
          <div key={line.seq} className={line.entry.error ? 'text-destructive' : ''}>
            {'  → '}
            {line.entry.method} {line.entry.url} [{line.entry.step}]{' '}
            {line.entry.error ?? line.entry.status}
            {line.entry.step.startsWith('mcp ') &&
              !line.entry.error &&
              ` · session-id ${line.entry.sessionIdReadable ? 'readable' : '—'}`}
            {!line.entry.error && line.entry.readableHeaders.length > 0 && (
              <span className="text-muted-foreground">
                {' '}
                · headers: {line.entry.readableHeaders.join(', ')}
              </span>
            )}
          </div>
        ),
      )}
    </div>
  )
}
