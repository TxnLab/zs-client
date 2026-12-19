// "Help us debug" inline affordance + bundle dialog. Triggered on the
// silent in-stream error case; shows a
// scoped bundle assembling the user statement, the triggering journal
// event, a 50-event journal slice around the capture time, the
// matching request record (redacted per current toggles), and build
// info.

import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { LifeBuoy, Check, Copy as CopyIcon, Download } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Textarea } from '@/components/ui/textarea'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'

import { journalStore } from './journal'
import type { JournalEvent } from './journal-store'
import { diagnosticsStore } from './store'
import type { DiagnosticRecord } from './report-store'
import { redact, redactJournalEvent, type RedactionToggles } from './redactor'
import { getBuildInfo, type BuildInfo } from './build-info'
import { diagnosticsEnabled } from './enabled'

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

export interface HelpUsDebugBundle {
  userStatement: string
  capturedAt: number
  triggeringEvent: JournalEvent
  recentJournal: JournalEvent[]
  matchingRequest: DiagnosticRecord | null
  buildInfo: BuildInfo
}

// Hook: returns the most recent in-stream-error journal event whose
// `capturedAt` is within the freshness window (5 minutes), or null.
// The chat-view's error footer keys off this — only renders the
// "Help us debug" affordance when a live trigger is present.
const TRIGGER_FRESHNESS_MS = 5 * 60_000

function useJournal(): JournalEvent[] {
  return useSyncExternalStore(journalStore.subscribe, journalStore.snapshot, journalStore.snapshot)
}

export function useInStreamErrorTrigger(): JournalEvent | null {
  const events = useJournal()
  return useMemo(() => {
    const cutoff = Date.now() - TRIGGER_FRESHNESS_MS
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]
      if (
        e.category === 'error-catalog' &&
        e.type === 'error-catalog:in-stream-error' &&
        e.capturedAt >= cutoff
      ) {
        return e
      }
    }
    return null
  }, [events])
}

function findMatchingRequest(trigger: JournalEvent): DiagnosticRecord | null {
  const diagnosticId =
    typeof trigger.payload?.diagnosticId === 'string'
      ? (trigger.payload.diagnosticId as string)
      : null
  const records = diagnosticsStore.snapshot()
  if (diagnosticId) {
    const hit = records.find((r) => r.id === diagnosticId)
    if (hit) return hit
  }
  // Fall back: pick the record closest in time to the trigger.
  let best: DiagnosticRecord | null = null
  let bestDelta = Infinity
  for (const r of records) {
    const d = Math.abs(r.capturedAt - trigger.capturedAt)
    if (d < bestDelta) {
      bestDelta = d
      best = r
    }
  }
  return best
}

function buildBundle(
  trigger: JournalEvent,
  userStatement: string,
  includeContent: boolean,
): HelpUsDebugBundle {
  const all = journalStore.snapshot()
  const slice = all
    .slice()
    .sort(
      (a, b) =>
        Math.abs(a.capturedAt - trigger.capturedAt) - Math.abs(b.capturedAt - trigger.capturedAt),
    )
    .slice(0, 50)
    .sort((a, b) => a.capturedAt - b.capturedAt)
  const matching = findMatchingRequest(trigger)
  const redactedMatching = matching
    ? redact(matching, includeContent ? TOGGLES_ALL_ON : TOGGLES_ALL_OFF)
    : null
  return {
    userStatement,
    capturedAt: Date.now(),
    triggeringEvent: redactJournalEvent(trigger, includeContent),
    recentJournal: slice.map((e) => redactJournalEvent(e, includeContent)),
    matchingRequest: redactedMatching,
    buildInfo: getBuildInfo(),
  }
}

export function HelpUsDebugButton({ trigger }: { trigger: JournalEvent }) {
  const [open, setOpen] = useState(false)
  const [statement, setStatement] = useState('')
  const [includeContent, setIncludeContent] = useState(false)
  const [copied, setCopied] = useState(false)
  const [downloaded, setDownloaded] = useState(false)

  const bundle = useMemo(
    () => (open ? buildBundle(trigger, statement, includeContent) : null),
    [open, trigger, statement, includeContent],
  )
  const bundleJson = useMemo(() => (bundle ? JSON.stringify(bundle, null, 2) : ''), [bundle])

  const ready = statement.trim().length > 0 && bundle !== null

  const onCopy = useCallback(async () => {
    if (!ready) return
    try {
      await navigator.clipboard.writeText(bundleJson)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard may be unavailable in insecure contexts; the
      // Download path is always available as a fallback.
    }
  }, [ready, bundleJson])

  const onDownload = useCallback(() => {
    if (!ready || !bundle) return
    const blob = new Blob([bundleJson], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    const conv = bundle.matchingRequest?.conversationId ?? 'global'
    a.href = url
    a.download = `zs-help-us-debug-${conv}-${bundle.capturedAt}.json`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
    setDownloaded(true)
    setTimeout(() => setDownloaded(false), 1500)
  }, [ready, bundle, bundleJson])

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) {
          setStatement('')
          setCopied(false)
          setDownloaded(false)
        }
      }}
    >
      <AlertDialogTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="help-us-debug-trigger"
          className="h-7 gap-1.5 px-2 text-xs"
        >
          <LifeBuoy className="size-3.5" />
          Help us debug
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent className="max-w-2xl min-w-0">
        <AlertDialogHeader>
          <AlertDialogTitle>Help us debug</AlertDialogTitle>
          <AlertDialogDescription>
            We caught a problem in the stream. Tell us what you were trying to do. The bundle below
            carries only the shape of what happened, not your messages, unless you turn on "Include
            content". Copy or download it, then share it with us on Discord.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="flex min-w-0 flex-col gap-3">
          <label htmlFor="help-us-debug-statement" className="text-xs font-medium">
            What were you trying to do? (one sentence)
          </label>
          <Textarea
            id="help-us-debug-statement"
            data-testid="help-us-debug-statement"
            value={statement}
            onChange={(e) => setStatement(e.target.value)}
            placeholder="e.g. Asked a follow-up question about TanStack Query"
            className="min-h-16 text-sm"
          />
          <label className="flex cursor-pointer items-start gap-2 text-xs">
            <Checkbox
              checked={includeContent}
              onCheckedChange={(v) => setIncludeContent(v === true)}
              data-testid="help-us-debug-include-content"
              className="mt-0.5"
            />
            <span>
              Include content in bundle. Off (default) redacts message text, tool args, tool results
              and error messages. On, anyone who can see where you post the bundle can read this
              conversation.
            </span>
          </label>
          <pre
            data-testid="help-us-debug-preview"
            className="max-h-72 min-w-0 max-w-[calc(100vw-4rem)] overflow-auto rounded-md bg-muted/40 p-3 font-mono text-[11px] whitespace-pre-wrap wrap-anywhere"
          >
            {bundleJson || '(preview)'}
          </pre>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>Done</AlertDialogCancel>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void onCopy()}
            disabled={!ready}
            data-testid="help-us-debug-copy"
          >
            {copied ? (
              <>
                <Check className="size-3.5" />
                Copied
              </>
            ) : (
              <>
                <CopyIcon className="size-3.5" />
                Copy to clipboard
              </>
            )}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onDownload}
            disabled={!ready}
            data-testid="help-us-debug-download"
          >
            {downloaded ? (
              <>
                <Check className="size-3.5" />
                Downloaded
              </>
            ) : (
              <>
                <Download className="size-3.5" />
                Download .json
              </>
            )}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

// Convenience wrapper: returns the button when the diagnostics surface
// is enabled AND a live in-stream-error trigger is present in the
// journal; otherwise null. Call sites attach this beside the existing
// error copy.
export function InlineHelpUsDebug(): React.ReactNode {
  const trigger = useInStreamErrorTrigger()
  if (!diagnosticsEnabled()) return null
  if (!trigger) return null
  return <HelpUsDebugButton trigger={trigger} />
}
