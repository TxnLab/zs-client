import { createFileRoute, Link, notFound } from '@tanstack/react-router'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { useSelector } from 'react-redux'
import { ArrowLeft, Check, Copy as CopyIcon, Download, Trash2, Wrench } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'

import { diagnosticsStore } from '../diagnostics/store'
import type { DiagnosticRecord } from '../diagnostics/report-store'
import { redact, redactJournalEvent, type RedactionToggles } from '../diagnostics/redactor'
import { conversationSelectors } from '../state/conversation/slice'
import { diagnosticsEnabled } from '../diagnostics/enabled'
import { JournalTab, ErrorsTab } from '../diagnostics/journal-tab'
import { journalStore } from '../diagnostics/journal'
import { getBuildInfo } from '../diagnostics/build-info'

// File-based routes are always registered, so we gate at load-time:
// when the diagnostics surface isn't available in this build
// (production without `VITE_ZS_DIAGNOSTICS=1`, dev without
// `?diagnostics=1`), throw `notFound()` so the router falls through to
// the root's `notFoundComponent`.
export const Route = createFileRoute('/debug')({
  beforeLoad: () => {
    if (!diagnosticsEnabled()) {
      throw notFound()
    }
  },
  component: DiagnosticsPage,
})

// Single user-facing toggle that flips all four redactor sub-categories
// together. The four-way granularity stays in the redactor module
// so finer controls can come back if they're needed; the UI offers the
// simplest shape: "include content or not."
const TOGGLES_ALL_OFF: RedactionToggles = {
  messageContent: false,
  summaryBodies: false,
  toolArgs: false,
  toolResults: false,
}
const TOGGLES_ALL_ON: RedactionToggles = {
  messageContent: true,
  summaryBodies: true,
  toolArgs: true,
  toolResults: true,
}

function DiagnosticsPage() {
  const records = useSyncExternalStore(
    diagnosticsStore.subscribe,
    diagnosticsStore.snapshot,
    diagnosticsStore.snapshot,
  )
  // Newest first.
  const newestFirst = useMemo(
    () => records.slice().sort((a, b) => b.capturedAt - a.capturedAt),
    [records],
  )

  return (
    <main className="mx-auto flex max-w-6xl flex-col gap-4 px-4 py-6 md:py-8">
      <header className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div className="flex items-center gap-2">
          <Button
            asChild
            variant="ghost"
            size="sm"
            data-testid="diagnostics-back"
            className="-ml-2 h-8 px-2"
          >
            <Link to="/chat/new">
              <ArrowLeft />
              <span>Back to chat</span>
            </Link>
          </Button>
          <span className="text-muted-foreground/40">·</span>
          <Wrench className="size-5 text-muted-foreground" />
          <h1 className="font-heading text-xl font-semibold">Help us debug</h1>
        </div>
        <p className="text-xs text-muted-foreground md:max-w-md md:text-right">
          Inspect, redact, and share request + response history from your last chat turns. Nothing
          leaves your browser until you copy or download.
        </p>
      </header>

      <Tabs defaultValue="request-history">
        <TabsList>
          <TabsTrigger value="request-history">Request History</TabsTrigger>
          <TabsTrigger value="journal">Journal</TabsTrigger>
          <TabsTrigger value="errors">Errors</TabsTrigger>
          <TabsTrigger value="about">About</TabsTrigger>
        </TabsList>

        <TabsContent value="request-history">
          <RequestHistoryTab records={newestFirst} />
        </TabsContent>
        <TabsContent value="journal">
          <JournalTab />
        </TabsContent>
        <TabsContent value="errors">
          <ErrorsTab />
        </TabsContent>
        <TabsContent value="about">
          <AboutTab />
        </TabsContent>
      </Tabs>
    </main>
  )
}

function AboutTab() {
  const info = getBuildInfo()
  const rows: Array<[string, string]> = [
    ['Commit', info.commitSha],
    ['Compat fingerprint', info.compatFingerprint],
    [
      'Staleness checks',
      info.stalenessChecksDisabled ? 'DISABLED (baked value missing)' : 'active',
    ],
    ['Deploy env', info.deployEnv],
    ['Mode', info.mode],
    ['Dev build', String(info.dev)],
    ['Prod build', String(info.prod)],
    ['VITE_ZS_DIAGNOSTICS', info.diagnostics],
    ['Viewport', info.viewport],
    ['User agent', info.userAgent],
  ]
  return (
    <Card className="mt-4 p-6">
      <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 text-sm">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="font-mono break-all">{v}</dd>
          </div>
        ))}
      </dl>
    </Card>
  )
}

function RequestHistoryTab({ records }: { records: DiagnosticRecord[] }) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [conversationFilter, setConversationFilter] = useState<string>('all')
  const [includeContent, setIncludeContent] = useState<boolean>(false)
  const [includeJournalSlice, setIncludeJournalSlice] = useState<boolean>(false)
  const toggles: RedactionToggles = includeContent ? TOGGLES_ALL_ON : TOGGLES_ALL_OFF
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [pendingAction, setPendingAction] = useState<'copy' | 'download'>('copy')

  // Lookup-table for conversation titles. We select the stable entities
  // dictionary directly so the result is referentially stable across
  // renders (returning a closure from the selector would re-fire
  // useSyncExternalStore on every dispatch). The adapter's
  // `getSelectors` exposes the same `.entities` slice the sidebar reads.
  const conversationEntities = useSelector(
    (state: Parameters<typeof conversationSelectors.selectEntities>[0]) =>
      conversationSelectors.selectEntities(state),
  )
  const titleFor = useCallback(
    (id: string) => conversationEntities[id]?.title ?? null,
    [conversationEntities],
  )

  const filtered = useMemo(() => {
    if (conversationFilter === 'all') return records
    if (conversationFilter === 'none') {
      return records.filter((r) => r.conversationId === null)
    }
    return records.filter((r) => r.conversationId === conversationFilter)
  }, [records, conversationFilter])

  // Unique conversation ids in the current buffer for the filter
  // dropdown.
  const conversationIds = useMemo(() => {
    const seen = new Set<string>()
    for (const r of records) {
      if (r.conversationId) seen.add(r.conversationId)
    }
    return Array.from(seen)
  }, [records])

  const selected = useMemo(
    () => filtered.find((r) => r.id === selectedId) ?? filtered[0] ?? null,
    [filtered, selectedId],
  )

  const redactedBundle = useMemo(
    () => (selected ? redact(selected, toggles) : null),
    [selected, toggles],
  )
  const journalSlice = useMemo(() => {
    if (!selected || !includeJournalSlice) return null
    const t = selected.capturedAt
    const all = journalStore.snapshot()
    // 50 events centred on the record's `capturedAt`.
    const sorted = all
      .slice()
      .sort((a, b) => Math.abs(a.capturedAt - t) - Math.abs(b.capturedAt - t))
    return sorted
      .slice(0, 50)
      .sort((a, b) => a.capturedAt - b.capturedAt)
      .map((e) => redactJournalEvent(e, toggles.messageContent))
  }, [selected, includeJournalSlice, toggles.messageContent])
  const exportedBundle = useMemo(() => {
    if (!redactedBundle) return null
    return journalSlice ? { ...redactedBundle, journalSlice } : redactedBundle
  }, [redactedBundle, journalSlice])
  const redactedJson = useMemo(
    () => (exportedBundle ? JSON.stringify(exportedBundle, null, 2) : ''),
    [exportedBundle],
  )

  if (records.length === 0) {
    return (
      <Card className="mt-4 flex flex-col items-center justify-center gap-3 p-12 text-center">
        <p className="text-sm text-muted-foreground">
          No request history yet. Send a chat message to start capturing.
        </p>
        <Button asChild size="sm">
          <Link to="/chat/new">Start a new chat</Link>
        </Button>
      </Card>
    )
  }

  const onConfirm = async () => {
    if (!exportedBundle || !redactedBundle) return
    setConfirmOpen(false)
    if (pendingAction === 'copy') {
      try {
        await navigator.clipboard.writeText(redactedJson)
      } catch {
        // Clipboard may be unavailable in insecure contexts.
      }
      return
    }
    // download
    const blob = new Blob([redactedJson], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    const conv = redactedBundle.conversationId ?? 'global'
    a.href = url
    a.download = `zs-diagnostics-${conv}-${redactedBundle.capturedAt}.json`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
  }

  return (
    <div className="mt-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground">Conversation</span>
          <Select value={conversationFilter} onValueChange={setConversationFilter}>
            <SelectTrigger size="sm" className="w-64">
              <SelectValue placeholder="All" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All conversations</SelectItem>
              <SelectItem value="none">No conversation tag</SelectItem>
              {conversationIds.map((id) => {
                const t = titleFor(id)
                return (
                  <SelectItem key={id} value={id}>
                    {t ? t : id.slice(0, 8)}
                  </SelectItem>
                )
              })}
            </SelectContent>
          </Select>
        </div>
        <div className="ml-auto flex gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setPendingAction('copy')
              setConfirmOpen(true)
            }}
            disabled={!selected}
            data-testid="diagnostics-copy"
          >
            <CopyIcon />
            <span>Copy</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setPendingAction('download')
              setConfirmOpen(true)
            }}
            disabled={!selected}
            data-testid="diagnostics-download"
          >
            <Download />
            <span>Download .json</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => diagnosticsStore.clear()}
            data-testid="diagnostics-clear"
          >
            <Trash2 />
            <span>Clear</span>
          </Button>
        </div>
      </div>

      <RedactionPanel
        includeContent={includeContent}
        onChange={setIncludeContent}
        includeJournalSlice={includeJournalSlice}
        onChangeJournalSlice={setIncludeJournalSlice}
      />

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-[280px_1fr]">
        <Card className="max-h-[60vh] overflow-y-auto p-2">
          <ul className="flex flex-col gap-1">
            {filtered.map((r) => {
              const isSelected = selected?.id === r.id
              const title = r.conversationId
                ? (titleFor(r.conversationId) ?? r.conversationId.slice(0, 8))
                : '(no conversation)'
              return (
                <li key={r.id}>
                  <button
                    type="button"
                    onClick={() => setSelectedId(r.id)}
                    className={
                      'flex w-full flex-col gap-0.5 rounded-md border border-transparent px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted/60 ' +
                      (isSelected ? 'border-border bg-muted/80' : '')
                    }
                    data-testid="diagnostics-record-row"
                  >
                    <span className="truncate text-sm font-medium">{title}</span>
                    <span className="text-muted-foreground">
                      {new Date(r.capturedAt).toLocaleTimeString()} ·{' '}
                      {r.terminalState?.reason ?? 'in-progress'}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        </Card>

        <Card className="p-3">
          {redactedJson ? (
            <pre
              className="max-h-[60vh] overflow-auto rounded-md bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap wrap-break-word"
              data-testid="diagnostics-preview"
            >
              {redactedJson}
            </pre>
          ) : (
            <div className="p-6 text-center text-sm text-muted-foreground">
              Select a record on the left to inspect.
            </div>
          )}
        </Card>
      </div>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingAction === 'copy' ? 'Ready to copy?' : 'Ready to download?'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              Review the first ~500 characters of the bundle before sharing. Redaction toggles
              apply.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <pre className="max-h-48 overflow-auto rounded-md bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap wrap-break-word">
            {redactedJson.slice(0, 500)}
            {redactedJson.length > 500 ? '\n…' : ''}
          </pre>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault()
                void onConfirm()
              }}
            >
              {pendingAction === 'copy' ? (
                <>
                  <Check />
                  <span>Copy</span>
                </>
              ) : (
                <>
                  <Download />
                  <span>Download</span>
                </>
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function RedactionPanel({
  includeContent,
  onChange,
  includeJournalSlice,
  onChangeJournalSlice,
}: {
  includeContent: boolean
  onChange: (next: boolean) => void
  includeJournalSlice: boolean
  onChangeJournalSlice: (next: boolean) => void
}) {
  return (
    <Card className="flex flex-col gap-3 p-3">
      <label className="flex cursor-pointer items-start gap-3">
        <Checkbox
          checked={includeContent}
          onCheckedChange={(value) => onChange(value === true)}
          data-testid="toggle-include-content"
          className="mt-0.5"
        />
        <span className="flex flex-col gap-0.5">
          <span className="text-sm font-medium">Include content in bundle</span>
          <span className="text-xs text-muted-foreground">
            Off (default) replaces message text, summary bodies, tool args, and tool results with{' '}
            <code className="rounded bg-muted px-1">{'<redacted: N chars>'}</code>. Structural
            fields — roles, model id, operator id, timing, terminal reason, the{' '}
            <code>&lt;current_date&gt;</code> tag — are always visible. Turn on only after you've
            reviewed what's captured and decided you're OK sharing it.
          </span>
        </span>
      </label>
      <label className="flex cursor-pointer items-start gap-3">
        <Checkbox
          checked={includeJournalSlice}
          onCheckedChange={(value) => onChangeJournalSlice(value === true)}
          data-testid="toggle-include-journal-slice"
          className="mt-0.5"
        />
        <span className="flex flex-col gap-0.5">
          <span className="text-sm font-medium">
            Include journal slice (last 50 events around this record)
          </span>
          <span className="text-xs text-muted-foreground">
            Bundles the breadcrumb journal events captured near this turn's{' '}
            <code className="rounded bg-muted px-1">capturedAt</code>. Events are shape-only (route
            changes, watchdog transitions, settlement steps, JS errors); the bundle never carries
            user content from this surface.
          </span>
        </span>
      </label>
    </Card>
  )
}
