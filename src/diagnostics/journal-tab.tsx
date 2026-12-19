// Journal + Errors tab content for `/debug`. Reads the
// shared journal store via `useSyncExternalStore`; filters and search
// live in local component state.

import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { Check, Copy as CopyIcon, Download } from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'

import { journalStore } from './journal'
import type { JournalCategory, JournalEvent } from './journal-store'
import { getBuildInfo } from './build-info'

const ALL_CATEGORIES: JournalCategory[] = [
  'route',
  'dev-controls',
  'request',
  'router',
  'selection',
  'autoswap',
  'watchdog',
  'error-catalog',
  'compaction',
  'settlement',
  'document',
  'js-error',
]

const CATEGORY_LABEL: Record<JournalCategory, string> = {
  route: 'Route',
  'dev-controls': 'Dev controls',
  request: 'Request',
  router: 'Auto-mode router',
  selection: 'Model selection',
  autoswap: 'Auto-swap',
  watchdog: 'Watchdog',
  'error-catalog': 'Error catalog',
  compaction: 'Compaction',
  settlement: 'Settlement',
  document: 'Document',
  'js-error': 'JS error',
}

function useJournal(): JournalEvent[] {
  return useSyncExternalStore(journalStore.subscribe, journalStore.snapshot, journalStore.snapshot)
}

// 24h, fixed width: "HH:mm:ss". Avoids the AM/PM suffix that pushes
// the column past its width on the hour-2-digit boundary.
function formatTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function summarisePayload(event: JournalEvent): string {
  const p = event.payload
  if (!p) return ''
  const parts: string[] = []
  for (const [k, v] of Object.entries(p)) {
    if (v === null || v === undefined) continue
    const s =
      typeof v === 'string'
        ? v
        : typeof v === 'number' || typeof v === 'boolean'
          ? String(v)
          : JSON.stringify(v)
    const truncated = s.length > 60 ? s.slice(0, 60) + '…' : s
    parts.push(`${k}=${truncated}`)
    if (parts.join(' · ').length > 120) break
  }
  return parts.join(' · ')
}

export function JournalTab() {
  const events = useJournal()
  const [enabled, setEnabled] = useState<Set<JournalCategory>>(() => new Set(ALL_CATEGORIES))
  const [search, setSearch] = useState('')
  const [conversationFilter, setConversationFilter] = useState<string>('all')
  const [newestFirst, setNewestFirst] = useState(true)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [downloaded, setDownloaded] = useState(false)

  const toggleCategory = useCallback((c: JournalCategory) => {
    setEnabled((prev) => {
      const next = new Set(prev)
      if (next.has(c)) next.delete(c)
      else next.add(c)
      return next
    })
  }, [])

  const conversationIds = useMemo(() => {
    const seen = new Set<string>()
    for (const e of events) if (e.conversationId) seen.add(e.conversationId)
    return Array.from(seen)
  }, [events])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    const matches = events.filter((e) => {
      if (!enabled.has(e.category)) return false
      if (conversationFilter === 'none' && e.conversationId !== null) return false
      if (
        conversationFilter !== 'all' &&
        conversationFilter !== 'none' &&
        e.conversationId !== conversationFilter
      ) {
        return false
      }
      if (q.length === 0) return true
      if (e.type.toLowerCase().includes(q)) return true
      if (e.payload && JSON.stringify(e.payload).toLowerCase().includes(q)) {
        return true
      }
      return false
    })
    return newestFirst
      ? matches.slice().sort((a, b) => b.capturedAt - a.capturedAt)
      : matches.slice().sort((a, b) => a.capturedAt - b.capturedAt)
  }, [events, enabled, conversationFilter, search, newestFirst])

  // Export shape: scope-aware. The exported event set respects the
  // current chip / search / conversation filters so testers can copy a
  // narrowed slice (e.g. just `js-error` + `error-catalog`) without
  // editing JSON afterwards. Build info travels with every export so
  // the recipient has client context. No request bodies — the journal
  // is shape-only by construction.
  const buildExport = useCallback(() => {
    return {
      exportedAt: Date.now(),
      buildInfo: getBuildInfo(),
      filters: {
        categories: Array.from(enabled).sort(),
        conversation: conversationFilter,
        search: search.trim() || null,
        totalAvailable: events.length,
        totalExported: filtered.length,
      },
      events: filtered.slice().sort((a, b) => a.capturedAt - b.capturedAt),
    }
  }, [enabled, conversationFilter, search, events.length, filtered])

  const onCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(buildExport(), null, 2))
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard may be unavailable in insecure contexts.
    }
  }, [buildExport])

  const onDownload = useCallback(() => {
    const payload = buildExport()
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json',
    })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `zs-journal-${payload.exportedAt}.json`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
    setDownloaded(true)
    setTimeout(() => setDownloaded(false), 1500)
  }, [buildExport])

  return (
    <div className="mt-4 flex flex-col gap-3">
      <Card className="flex flex-col gap-3 p-3">
        <div className="flex flex-row flex-wrap items-center gap-2">
          <Input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search type or payload"
            className="h-8 flex-1 min-w-48 text-xs"
            data-testid="journal-search"
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setNewestFirst((v) => !v)}
            data-testid="journal-sort-toggle"
          >
            {newestFirst ? 'Newest first' : 'Oldest first'}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void onCopy()}
            disabled={filtered.length === 0}
            data-testid="journal-copy"
          >
            {copied ? (
              <>
                <Check />
                <span>Copied</span>
              </>
            ) : (
              <>
                <CopyIcon />
                <span>Copy</span>
              </>
            )}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onDownload}
            disabled={filtered.length === 0}
            data-testid="journal-download"
          >
            {downloaded ? (
              <>
                <Check />
                <span>Downloaded</span>
              </>
            ) : (
              <>
                <Download />
                <span>Download</span>
              </>
            )}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => journalStore.clear()}
            data-testid="journal-clear"
          >
            Clear
          </Button>
        </div>
        <div className="flex flex-row flex-wrap items-center gap-2">
          {ALL_CATEGORIES.map((c) => {
            const on = enabled.has(c)
            return (
              <button
                key={c}
                type="button"
                onClick={() => toggleCategory(c)}
                data-testid={`journal-filter-${c}`}
                data-on={on ? 'true' : 'false'}
                className={
                  'rounded-full border px-2.5 py-1 text-xs transition-colors ' +
                  (on
                    ? 'border-foreground/40 bg-foreground/10 text-foreground'
                    : 'border-border bg-transparent text-muted-foreground hover:bg-muted/50')
                }
              >
                {CATEGORY_LABEL[c]}
              </button>
            )
          })}
        </div>
      </Card>

      {conversationIds.length > 0 ? (
        <Card className="flex flex-row flex-wrap items-center gap-2 p-3 text-xs">
          <span className="text-muted-foreground">Conversation</span>
          <button
            type="button"
            onClick={() => setConversationFilter('all')}
            data-on={conversationFilter === 'all' ? 'true' : 'false'}
            className={
              'rounded-full border px-2 py-0.5 transition-colors ' +
              (conversationFilter === 'all'
                ? 'border-foreground/40 bg-foreground/10'
                : 'border-border hover:bg-muted/50')
            }
          >
            All
          </button>
          <button
            type="button"
            onClick={() => setConversationFilter('none')}
            data-on={conversationFilter === 'none' ? 'true' : 'false'}
            className={
              'rounded-full border px-2 py-0.5 transition-colors ' +
              (conversationFilter === 'none'
                ? 'border-foreground/40 bg-foreground/10'
                : 'border-border hover:bg-muted/50')
            }
          >
            None
          </button>
          {conversationIds.map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => setConversationFilter(id)}
              data-on={conversationFilter === id ? 'true' : 'false'}
              className={
                'rounded-full border px-2 py-0.5 font-mono transition-colors ' +
                (conversationFilter === id
                  ? 'border-foreground/40 bg-foreground/10'
                  : 'border-border hover:bg-muted/50')
              }
            >
              {id.slice(0, 8)}
            </button>
          ))}
        </Card>
      ) : null}

      {filtered.length === 0 ? (
        <Card className="flex flex-col items-center justify-center gap-2 p-12 text-center">
          <p className="text-sm text-muted-foreground">No events match the current filters.</p>
        </Card>
      ) : (
        <Card className="max-h-[60vh] overflow-y-auto p-2" data-testid="journal-list">
          <ul className="flex flex-col gap-1">
            {filtered.map((e) => (
              <li key={e.id}>
                <Collapsible
                  open={expandedId === e.id}
                  onOpenChange={(open) => setExpandedId(open ? e.id : null)}
                >
                  <CollapsibleTrigger asChild>
                    <button
                      type="button"
                      className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted/60"
                      data-testid="journal-row"
                      data-type={e.type}
                    >
                      <span className="w-16 shrink-0 font-mono text-muted-foreground whitespace-nowrap">
                        {formatTime(e.capturedAt)}
                      </span>
                      <Badge variant="outline" className="shrink-0">
                        {CATEGORY_LABEL[e.category]}
                      </Badge>
                      <span className="font-mono">{e.type}</span>
                      <span className="ml-2 min-w-0 flex-1 truncate text-muted-foreground">
                        {summarisePayload(e)}
                      </span>
                    </button>
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <pre className="ml-18 mt-1 mb-2 max-h-64 overflow-auto rounded-md bg-muted/40 p-2 font-mono text-[11px] whitespace-pre-wrap wrap-break-word">
                      {JSON.stringify(
                        {
                          id: e.id,
                          capturedAt: e.capturedAt,
                          category: e.category,
                          type: e.type,
                          conversationId: e.conversationId,
                          payload: e.payload,
                          stack: e.stack,
                        },
                        null,
                        2,
                      )}
                    </pre>
                  </CollapsibleContent>
                </Collapsible>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  )
}

export function ErrorsTab() {
  const events = useJournal()
  const errors = useMemo(
    () =>
      events
        .filter((e) => e.category === 'js-error')
        .slice()
        .sort((a, b) => b.capturedAt - a.capturedAt),
    [events],
  )
  const [expandedId, setExpandedId] = useState<string | null>(null)

  if (errors.length === 0) {
    return (
      <Card className="mt-4 flex flex-col items-center justify-center gap-2 p-12 text-center">
        <p className="text-sm text-muted-foreground">
          No errors captured. The app is being well-behaved.
        </p>
      </Card>
    )
  }

  return (
    <Card className="mt-4 max-h-[70vh] overflow-y-auto p-2" data-testid="errors-list">
      <ul className="flex flex-col gap-1">
        {errors.map((e) => {
          const p = (e.payload ?? {}) as Record<string, unknown>
          const message = typeof p.message === 'string' ? p.message : '(no message)'
          const source = typeof p.source === 'string' ? p.source : null
          const lineno = typeof p.lineno === 'number' ? p.lineno : null
          const colno = typeof p.colno === 'number' ? p.colno : null
          const where =
            source !== null
              ? `${source}${lineno !== null ? `:${lineno}` : ''}${colno !== null ? `:${colno}` : ''}`
              : null
          return (
            <li key={e.id}>
              <Collapsible
                open={expandedId === e.id}
                onOpenChange={(open) => setExpandedId(open ? e.id : null)}
              >
                <CollapsibleTrigger asChild>
                  <button
                    type="button"
                    className="flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-2 text-left text-xs hover:bg-muted/60"
                    data-testid="error-row"
                    data-type={e.type}
                  >
                    <span className="flex w-full items-center gap-2">
                      <Badge variant="destructive" className="shrink-0">
                        {e.type === 'js-error:unhandled-rejection' ? 'Rejection' : 'Exception'}
                      </Badge>
                      <span className="font-mono text-muted-foreground whitespace-nowrap">
                        {formatTime(e.capturedAt)}
                      </span>
                      {e.conversationId ? (
                        <span className="font-mono text-muted-foreground">
                          conv: {e.conversationId.slice(0, 8)}
                        </span>
                      ) : null}
                    </span>
                    <span className="font-medium">{message}</span>
                    {where ? (
                      <span className="font-mono text-muted-foreground">{where}</span>
                    ) : null}
                  </button>
                </CollapsibleTrigger>
                <CollapsibleContent>
                  {e.stack ? (
                    <pre className="mt-1 mb-2 max-h-72 overflow-auto rounded-md bg-muted/40 p-2 font-mono text-[11px] whitespace-pre-wrap wrap-break-word">
                      {e.stack}
                    </pre>
                  ) : (
                    <p className="mt-1 mb-2 text-xs text-muted-foreground">No stack captured.</p>
                  )}
                </CollapsibleContent>
              </Collapsible>
            </li>
          )
        })}
      </ul>
    </Card>
  )
}
