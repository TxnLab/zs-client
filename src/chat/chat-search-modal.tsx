import { useEffect, useMemo, useRef, useState } from 'react'
import { useSelector } from 'react-redux'
import { useRouter } from '@tanstack/react-router'
import { Archive, Loader2, Plus, Search as SearchIcon } from 'lucide-react'

import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { useSidebar } from '@/components/ui/sidebar'
import { cn } from '@/lib/utils'
import {
  selectConversationsByUpdatedAtDesc,
  selectCurrentConversationId,
  type Conversation,
} from '../state/conversation/slice'
import { useCodec } from '../state/provider'
import { useConcealTitles } from '../lib/conceal-titles'
import { ensureBuilt, isBuilt, search, type BodySearchHit } from './conversation-body-index'
import { requestScrollToMessage } from './pending-scroll-signal'
import { highlightRanges, type Segment } from './conversation-snippet'

type Bucket = 'today' | 'yesterday' | 'previous7' | 'older'

const BUCKET_LABELS: Record<Bucket, string> = {
  today: 'Today',
  yesterday: 'Yesterday',
  previous7: 'Previous 7 days',
  older: 'Older',
}

const BUCKET_ORDER: readonly Bucket[] = ['today', 'yesterday', 'previous7', 'older']

// Modal widths (px): browse matches the current dialog; the searching/indexing
// states widen to give snippets room (README §Width).
const WIDTH_BROWSE = 448
const WIDTH_SEARCH = 560

// Inactive (unselected) row title colour — softened foreground, matching the
// mock's `color-mix(in srgb, var(--foreground) 88%, transparent)`.
const INACTIVE_TEXT = 'text-[color-mix(in_srgb,var(--foreground)_88%,transparent)]'

// Privacy-blur treatment for a concealed row: blurred + unselectable, revealing
// on hover with the brand ease. Static under reduced-motion.
const BLUR_CLASS =
  'blur-sm select-none transition-[filter] duration-150 ease-(--zs-ease) group-hover:blur-none motion-reduce:transition-none'

function startOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate())
}

function bucketFor(updatedAt: string, now: Date): Bucket {
  const updatedDay = startOfLocalDay(new Date(updatedAt)).getTime()
  const todayDay = startOfLocalDay(now).getTime()
  const days = Math.round((todayDay - updatedDay) / 86_400_000)
  if (days <= 0) return 'today'
  if (days === 1) return 'yesterday'
  if (days <= 7) return 'previous7'
  return 'older'
}

function formatRowDate(updatedAt: string, now: Date = new Date()): string {
  const d = new Date(updatedAt)
  const sameYear = d.getFullYear() === now.getFullYear()
  return d.toLocaleDateString(
    undefined,
    sameYear
      ? { month: 'short', day: 'numeric' }
      : { month: 'short', day: 'numeric', year: 'numeric' },
  )
}

// One rendered conversation/snippet result. Title-only rows (shown instantly
// while the message index builds) carry an empty `segments` and a null
// `messageId` — activating them jumps to the top of the conversation.
interface DisplayHit {
  conversationId: string
  title: string | null
  createdAt: string
  compactedOut: boolean
  segments: Segment[]
  messageId: string | null
}

// The flattened interactive-row model that keyboard selection walks over. The
// New chat row is always present; its position depends on state (top when
// browsing, bottom escape-hatch when searching).
type InteractiveRow =
  | { kind: 'new' }
  | { kind: 'conv'; conv: Conversation }
  | { kind: 'hit'; hit: DisplayHit }

// Highlight the matched query terms within a title (accent-soft, semibold).
function TitleText({ title, query }: { title: string; query: string }) {
  const segments =
    query.trim().length > 0 ? highlightRanges(title, query) : [{ text: title, isMatch: false }]
  return (
    <>
      {segments.map((seg, i) =>
        seg.isMatch ? (
          <span key={i} className="font-semibold text-(--zs-accent-soft)">
            {seg.text}
          </span>
        ) : (
          <span key={i}>{seg.text}</span>
        ),
      )}
    </>
  )
}

// Render a matched-span snippet. Matched terms are tinted accent-soft (colour
// only, no highlight box) per the redesign.
function SnippetText({ segments }: { segments: Segment[] }) {
  return (
    <>
      {segments.map((seg, i) =>
        seg.isMatch ? (
          <span key={i} className="text-(--zs-accent-soft)">
            {seg.text}
          </span>
        ) : (
          <span key={i}>{seg.text}</span>
        ),
      )}
    </>
  )
}

// A footer keyboard hint: a bordered key badge followed by its label.
function Hint({ keyLabel, label }: { keyLabel: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="rounded-[4px] border border-(--zs-line) px-[5px] py-px text-[10px]">
        {keyLabel}
      </span>
      {label}
    </span>
  )
}

export function ChatSearchModal({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const router = useRouter()
  const { setOpenMobile, isMobile } = useSidebar()
  const conversations = useSelector(selectConversationsByUpdatedAtDesc)
  const currentConversationId = useSelector(selectCurrentConversationId)
  const codec = useCodec()
  const concealActive = useConcealTitles()
  const [query, setQuery] = useState('')
  // Body-search results for the current query. Empty when the query is empty
  // (the recency-bucketed list shows instead) or before the debounce resolves.
  const [hits, setHits] = useState<BodySearchHit[]>([])
  // True only while the first-ever body search of the session decrypts + indexes
  // the archive. Drives the indexing state (instant title rows + skeleton).
  const [building, setBuilding] = useState(false)
  // Keyboard cursor over the flattened interactive-row list.
  const [selectedIndex, setSelectedIndex] = useState(0)

  // Re-opening the modal should start with a clean query, but clearing on
  // `open=false` flashes the list back to full size during the close animation.
  // Clear on the open transition instead.
  useEffect(() => {
    if (open) {
      setQuery('')
      setHits([])
      setBuilding(false)
    }
  }, [open])

  const trimmed = query.trim()
  const searching = trimmed.length > 0

  // Debounced body search. Empty query → recency list. Non-empty → lazily build
  // the in-memory index on first search (surfacing the indexing state only while
  // it's actually building), then rank. `cancelled` drops stale keystrokes.
  useEffect(() => {
    if (!open) return
    if (trimmed.length === 0) {
      setHits([])
      setBuilding(false)
      return
    }
    let cancelled = false
    const handle = setTimeout(() => {
      void (async () => {
        // Only show the indexing state on the genuine first build — subsequent
        // searches hit a warm in-memory index and shouldn't flash a skeleton.
        if (!isBuilt() && !cancelled) setBuilding(true)
        await ensureBuilt(codec)
        if (cancelled) return
        const titleMap = new Map(conversations.map((c) => [c.id, c.title]))
        const results = search(trimmed, titleMap)
        if (cancelled) return
        // Set results before clearing `building` so the hydrated rows are in
        // place the moment the skeleton is torn down (no stale intermediate).
        setHits(results)
        setBuilding(false)
      })()
    }, 150)
    return () => {
      cancelled = true
      clearTimeout(handle)
    }
  }, [open, trimmed, codec, conversations])

  // Results in pure BM25 relevance order. Empty while the index is building — the
  // indexing state shows a loading skeleton rather than partial results, so the
  // list never re-sorts under the reader's eyes when body results arrive.
  const displayHits = useMemo<DisplayHit[]>(() => {
    if (!searching || building) return []
    return hits.map((h) => ({
      conversationId: h.conversationId,
      title: h.title,
      createdAt: h.createdAt,
      compactedOut: h.compactedOut,
      segments: h.segments,
      messageId: h.messageId,
    }))
  }, [searching, building, hits])

  const grouped = useMemo(() => {
    if (searching) return new Map<Bucket, Conversation[]>()
    const now = new Date()
    const map = new Map<Bucket, Conversation[]>()
    for (const c of conversations) {
      const b = bucketFor(c.updatedAt, now)
      const arr = map.get(b)
      if (arr) arr.push(c)
      else map.set(b, [c])
    }
    return map
  }, [conversations, searching])

  // Conversations in render order (bucket order), used for browse row indices.
  const flatConvs = useMemo(() => {
    if (searching) return []
    const out: Conversation[] = []
    for (const b of BUCKET_ORDER) {
      const items = grouped.get(b)
      if (items) out.push(...items)
    }
    return out
  }, [grouped, searching])

  const noChats = !searching && conversations.length === 0

  // The flattened interactive-row list keyboard selection walks. Order mirrors
  // the visual order in each state.
  const rows = useMemo<InteractiveRow[]>(() => {
    if (searching) {
      if (building) return []
      if (displayHits.length > 0)
        return [
          ...displayHits.map((hit) => ({ kind: 'hit', hit }) as const),
          { kind: 'new' } as const,
        ]
      return [{ kind: 'new' } as const]
    }
    return [{ kind: 'new' } as const, ...flatConvs.map((conv) => ({ kind: 'conv', conv }) as const)]
  }, [searching, building, displayHits, flatConvs])

  const rowsSignature = rows
    .map((r) =>
      r.kind === 'new' ? 'new' : r.kind === 'conv' ? `c:${r.conv.id}` : `h:${r.hit.conversationId}`,
    )
    .join('|')

  // Reset the keyboard cursor whenever the row set changes. In browse, default
  // to the active conversation (legible + selected, matching the mock); in
  // search, to the first result. New chat is only the default when it's alone.
  const rowsRef = useRef(rows)
  rowsRef.current = rows
  useEffect(() => {
    const current = rowsRef.current
    let idx = -1
    if (!searching) {
      idx = current.findIndex((r) => r.kind === 'conv' && r.conv.id === currentConversationId)
    }
    if (idx < 0) idx = current.findIndex((r) => r.kind !== 'new')
    setSelectedIndex(idx >= 0 ? idx : 0)
  }, [rowsSignature, searching, currentConversationId])

  const listRef = useRef<HTMLDivElement>(null)
  // Keep the keyboard-selected row in view (no-op when it's already visible, so
  // hover-driven selection changes don't jerk the list).
  useEffect(() => {
    const el = listRef.current?.querySelector(`[data-row-index="${selectedIndex}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [selectedIndex])

  const close = () => {
    onOpenChange(false)
    setOpenMobile(false)
  }

  const onSelectConversation = (id: string) => {
    void router.navigate({ to: '/chat/$id', params: { id } })
    close()
  }

  const onNew = () => {
    void router.navigate({ to: '/chat/new' })
    close()
  }

  const activateRow = (row: InteractiveRow | undefined) => {
    if (!row) return
    if (row.kind === 'new') {
      onNew()
    } else if (row.kind === 'conv') {
      onSelectConversation(row.conv.id)
    } else {
      // Latch the jump target BEFORE navigating — the thread mounts and decrypts
      // after navigation, so useScrollBehavior consumes this on arrival.
      if (row.hit.messageId) requestScrollToMessage(row.hit.conversationId, row.hit.messageId)
      onSelectConversation(row.hit.conversationId)
    }
  }

  const onInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSelectedIndex((i) => Math.min(i + 1, rows.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSelectedIndex((i) => Math.max(i - 1, 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      activateRow(rows[selectedIndex])
    }
  }

  const hoverTo = (index: number) => () =>
    setSelectedIndex((prev) => (prev === index ? prev : index))

  const width = searching ? WIDTH_SEARCH : WIDTH_BROWSE

  type FooterMode = 'none' | 'building' | 'results' | 'no-results' | 'browse'
  const footerMode: FooterMode = searching
    ? building
      ? 'building'
      : displayHits.length > 0
        ? 'results'
        : 'no-results'
    : noChats
      ? 'none'
      : 'browse'

  const rowClass = (selected: boolean) =>
    cn(
      'group flex w-full items-center gap-2.5 rounded-[10px] px-3 py-[9px] text-left text-sm outline-none transition-colors',
      selected ? 'bg-accent text-foreground' : INACTIVE_TEXT,
    )

  const renderNewRow = (index: number, iconAccent: boolean) => (
    <li key="new">
      <button
        type="button"
        onClick={onNew}
        onMouseMove={hoverTo(index)}
        data-testid="chat-search-new"
        data-row-index={index}
        className={rowClass(selectedIndex === index)}
      >
        <Plus
          className={cn(
            'size-4 shrink-0',
            iconAccent ? 'text-(--zs-accent-soft)' : 'text-muted-foreground',
          )}
        />
        <span className="flex-1">New chat</span>
      </button>
    </li>
  )

  const renderHitRow = (hit: DisplayHit, index: number) => {
    const selected = selectedIndex === index
    // Conceal inactive results too (title + snippet + date), matching the
    // browse list; the active conversation and the selected/hovered row stay
    // legible so keyboard navigation reveals each row as you land on it.
    const blurred = concealActive && hit.conversationId !== currentConversationId && !selected
    return (
      <li key={hit.conversationId}>
        <button
          type="button"
          onClick={() => activateRow({ kind: 'hit', hit })}
          onMouseMove={hoverTo(index)}
          data-testid={`chat-search-result-${hit.conversationId}`}
          data-row-index={index}
          className={cn(
            'group flex w-full flex-col rounded-[10px] px-3 py-2 text-left text-sm outline-none transition-colors',
            selected ? 'bg-accent' : '',
          )}
        >
          <div className={cn('flex w-full min-w-0 flex-col gap-[3px]', blurred && BLUR_CLASS)}>
            <div className="flex items-center gap-2.5">
              <span className={cn('flex-1 truncate', selected ? 'text-foreground' : INACTIVE_TEXT)}>
                <TitleText title={hit.title ?? 'New chat'} query={trimmed} />
              </span>
              {hit.compactedOut && (
                <span
                  data-testid={`chat-search-compacted-${hit.conversationId}`}
                  title="This match is in a compacted segment"
                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                >
                  <Archive className="size-2.5" />
                  compacted
                </span>
              )}
              <span
                data-testid={`chat-search-result-date-${hit.conversationId}`}
                className="shrink-0 font-mono text-[11px] text-muted-foreground"
              >
                {formatRowDate(hit.createdAt)}
              </span>
            </div>
            {hit.segments.length > 0 && (
              <p className="line-clamp-2 text-[12.5px] leading-[1.45] text-muted-foreground">
                <SnippetText segments={hit.segments} />
              </p>
            )}
          </div>
        </button>
      </li>
    )
  }

  const renderConvRow = (conv: Conversation, index: number) => {
    const selected = selectedIndex === index
    const title = conv.title ?? 'New chat'
    const blurred = concealActive && conv.id !== currentConversationId && !selected
    return (
      <li key={conv.id}>
        <button
          type="button"
          onClick={() => onSelectConversation(conv.id)}
          onMouseMove={hoverTo(index)}
          data-testid={`chat-search-result-${conv.id}`}
          data-row-index={index}
          className={rowClass(selected)}
        >
          <span className={cn('flex-1 truncate', blurred && BLUR_CLASS)}>{title}</span>
          <span
            data-testid={`chat-search-result-date-${conv.id}`}
            className={cn(
              'shrink-0 font-mono text-[11px] text-muted-foreground',
              blurred && BLUR_CLASS,
            )}
          >
            {formatRowDate(conv.updatedAt)}
          </span>
        </button>
      </li>
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        // Transparent, unpadded shell: the Spotlight layout draws its own
        // detached pill + card surfaces, so the dialog's card chrome is stripped.
        // Top-anchored so the input doesn't drift as results resize.
        className="top-[15dvh] w-auto max-w-[calc(100vw-2rem)] translate-y-0 gap-0 rounded-none border-0 bg-transparent p-0 shadow-none ring-0 sm:max-w-[calc(100vw-2rem)]"
        overlayClassName="bg-black/60"
        showCloseButton={false}
      >
        <DialogTitle className="sr-only">Search chats</DialogTitle>
        <DialogDescription className="sr-only">
          Filter conversations by title or message content, or start a new conversation.
        </DialogDescription>

        <div
          className="relative flex flex-col gap-2.5 transition-[width] duration-200 ease-(--zs-ease) motion-reduce:transition-none"
          style={{ width }}
        >
          {/* Decorative radial bloom behind both surfaces. */}
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-[-60px] -inset-y-10 -z-10"
            style={{
              background:
                'radial-gradient(ellipse 60% 45% at 50% 12%, var(--zs-glow-faint), transparent 70%)',
            }}
          />

          {/* Pill input */}
          <div className="relative flex h-12 items-center gap-2.5 rounded-full border border-border bg-popover pr-2.5 pl-[18px] shadow-2xl">
            <SearchIcon
              strokeWidth={1.8}
              className={cn(
                'size-[17px] shrink-0',
                searching ? 'text-(--zs-accent-soft)' : 'text-muted-foreground',
              )}
            />
            <input
              data-testid="chat-search-input"
              type="text"
              autoFocus
              placeholder="Search chats…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onInputKeyDown}
              className="h-full flex-1 bg-transparent text-[15px] text-foreground outline-none placeholder:text-muted-foreground"
              style={{ caretColor: 'var(--zs-accent)' }}
              aria-label="Search chats"
            />
            <button
              type="button"
              onClick={close}
              data-testid="chat-search-close"
              aria-label="Close search"
              className="shrink-0 rounded-full border border-(--zs-line) px-2 py-[3px] font-mono text-[10px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
            >
              esc
            </button>
          </div>

          {/* Results card */}
          <div className="relative overflow-hidden rounded-[18px] border border-border bg-popover text-popover-foreground shadow-2xl">
            <div ref={listRef} className="max-h-[60vh] overflow-y-auto p-2">
              {searching ? (
                building ? (
                  // First-open indexing: a loading skeleton stands in for the
                  // whole result list until the message index finishes, then the
                  // full ranked results replace it in one swap (no re-sort).
                  <div
                    data-testid="chat-search-indexing-skeleton"
                    className="flex flex-col motion-safe:animate-pulse"
                  >
                    {[0, 1, 2].map((i) => (
                      <div key={i} className="flex flex-col gap-2 px-3 py-2">
                        <div
                          className="h-3 rounded-[6px] bg-(--zs-line-2)"
                          style={{ width: ['38%', '30%', '34%'][i] }}
                        />
                        <div
                          className="h-2.5 rounded-[6px] bg-(--zs-line-2)"
                          style={{ width: ['92%', '84%', '78%'][i] }}
                        />
                      </div>
                    ))}
                  </div>
                ) : displayHits.length > 0 ? (
                  // New chat is pinned below the scroll region (see the card
                  // body) so it stays reachable when results overflow.
                  <ul className="flex flex-col" aria-label="Search results">
                    {displayHits.map((hit, i) => renderHitRow(hit, i))}
                  </ul>
                ) : (
                  <ul className="flex flex-col" aria-label="Search results">
                    {renderNewRow(0, false)}
                    <li>
                      <p
                        data-testid="chat-search-empty"
                        className="px-3 pt-[26px] pb-3.5 text-center text-[13.5px] text-muted-foreground"
                      >
                        No conversations match &ldquo;{trimmed}&rdquo;
                      </p>
                    </li>
                  </ul>
                )
              ) : noChats ? (
                <ul className="flex flex-col" aria-label="Search results">
                  {renderNewRow(0, false)}
                  <li>
                    <div className="flex flex-col items-center gap-1 px-3 pt-[26px] pb-3.5 text-center">
                      <p className="text-[13.5px] text-foreground">Nothing to search yet.</p>
                      <p className="text-[12.5px] text-muted-foreground">
                        Chats you start are stored privately on this device.
                      </p>
                    </div>
                  </li>
                </ul>
              ) : (
                <>
                  <ul className="flex flex-col" aria-label="Search results">
                    {renderNewRow(0, false)}
                  </ul>
                  {BUCKET_ORDER.map((bucket) => {
                    const items = grouped.get(bucket)
                    if (!items || items.length === 0) return null
                    return (
                      <section key={bucket} data-testid={`chat-search-bucket-${bucket}`}>
                        <h3 className="px-3 pt-2.5 pb-[5px] font-mono text-[10.5px] uppercase tracking-[0.18em] text-muted-foreground">
                          {BUCKET_LABELS[bucket]}
                        </h3>
                        <ul className="flex flex-col" aria-label={BUCKET_LABELS[bucket]}>
                          {items.map((c) => renderConvRow(c, flatConvs.indexOf(c) + 1))}
                        </ul>
                      </section>
                    )
                  })}
                </>
              )}
            </div>

            {/* New chat escape hatch, pinned below the scrolling results so it
                stays visible no matter how many matches there are. */}
            {footerMode === 'results' && (
              <div className="px-2 pb-2">
                <div className="mx-3 mb-1.5 h-px bg-(--zs-line-2)" />
                <ul className="flex flex-col">{renderNewRow(displayHits.length, true)}</ul>
              </div>
            )}

            {footerMode !== 'none' && (
              <div className="flex items-center gap-3.5 border-t border-(--zs-line-2) px-4 py-[9px] font-mono text-[10.5px] text-muted-foreground">
                {footerMode === 'building' ? (
                  <>
                    <Loader2 className="size-3 animate-spin text-(--zs-accent-soft)" />
                    <span>indexing messages…</span>
                  </>
                ) : footerMode === 'no-results' ? (
                  <>
                    <Hint keyLabel="↵" label="new chat" />
                    <Hint keyLabel="esc" label="close" />
                  </>
                ) : (
                  <>
                    <Hint keyLabel="↑↓" label="navigate" />
                    <Hint keyLabel="↵" label="open" />
                  </>
                )}
                <span className="flex-1" />
                {footerMode === 'results' && (
                  <span>
                    {displayHits.length} match{displayHits.length === 1 ? '' : 'es'}
                  </span>
                )}
                {/* Hover is the reveal on a fine pointer only; on touch the
                    row reveals by being selected, so the hint would lie. */}
                {footerMode === 'browse' && concealActive && !isMobile && (
                  <span>hover to reveal</span>
                )}
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
