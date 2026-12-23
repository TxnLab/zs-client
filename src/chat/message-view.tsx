import {
  Fragment,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type MouseEvent,
} from 'react'
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Coins,
  Copy,
  History,
  Info,
  Link as LinkIcon,
  Pencil,
  RefreshCw,
  ScanText,
  Split,
  Ticket,
  TriangleAlert,
} from 'lucide-react'
import { ProgressiveMarkdown } from '../stream/progressive-markdown'
import { ZS_WEB_SEARCH_TOOL } from '../stream/web-search-toggle'
import { ZEROSIGNAL_DOCS_TOOL_NAME } from '../docs-corpus/docs-retrieval'
import { QUERY_TABLE_TOOL_NAME } from '../tables/query'
import { connectorWorkingLabel, isConnectorToolName } from '../connectors/connector-name'
import { promptsOpen, subscribePromptsOpen } from '../connectors/approvals/prompt-signal'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { ShimmerLabel, ShimmerText } from './shimmer-text'
import { cn } from '@/lib/utils'
import { docsUrl } from '@/lib/docs'
import { isCoarsePointer } from '@/lib/is-coarse-pointer'
import { formatCostSummary } from './cost-summary'
import { useOperatorCatalog, useSelectedModel, type CatalogRow } from '../operators/catalog'
import { OperatorNfdLabel } from '../operators/operator-nfd-label'
import type {
  ChatMessage,
  MessageNotice,
  OnDevicePhase,
  TerminalReason,
} from '../state/conversation/slice'
import { requestFundingOpen } from './funding-open-signal'
import type { AttachmentInput } from '../state/conversation/actions'
import { InlineHelpUsDebug } from '../diagnostics/help-us-debug'
import { copyMessageToClipboard } from './clipboard'
import {
  AssistantImagePlaceholder,
  AssistantImageThumb,
  isImageToolCall,
  UserAttachments,
} from './image-lightbox'
import {
  extractAnswerText,
  extractInlineReasoning,
  extractTextContent,
  IMITATED_RESULT_NOTICE,
  stripInlineReasoningTags,
  stripTitleSentinel,
  stripToolCallDelimiters,
  truncateAtImitatedToolResult,
  type ToolCallItem,
  type ZsToolCallItem,
  type ImageItem,
  type ReasoningItem,
  type ResponseItem,
} from '../state/conversation/response-item'
import {
  buildCitationIndex,
  composeAssistantText,
  composeAssistantTextItem,
  type CitationIndex,
  type OrderedCitation,
} from './citation-render'
import { AssistantAvatar } from './assistant-avatar'
import { contextMeterStanding } from './context-window'
import { deriveMaxOutputTokens } from '../stream/config'
import { StatusBlock } from './status-block'
import { StepChips, StepDisclosure, StepRow, StepTail, type StepChip } from './step-row'
import {
  StepRun,
  type LiveStep,
  type RunPhase,
  type RunSegment,
  type RunStepView,
} from './step-run'
import { splitRuns, type Placement } from './step-runs'
import { stripMarkdown } from './conversation-snippet'
import {
  mergeSteps,
  REASONING_ICON,
  resolveTool,
  THINKING_LABEL,
  thoughtDurationMs,
  thoughtLabel,
  unfinishedLabel,
  type StepContext,
  type ToolEntry,
} from './tool-vocabulary'
import { ThreadEventRow } from './thread-event-row'
import {
  formatDuration,
  formatTurnAge,
  formatTurnTimestamp,
  turnDurationMs,
  useTurnClock,
} from './turn-time'
import { useProtocolFeeBps } from '../algorand/use-settlement-fee'
import type { Rail } from '../rail/rail'
import { sourceIconKey, useSourceIcon } from './favicon-store'

// Auto-compaction render affordance. Default surface is a thread
// event, "N earlier messages summarized" with a chevron; expanding inlines
// the original messages with full fidelity, then the rollup summary itself,
// then the rest of the thread continues below. The user can re-collapse via
// the same affordance. Each anchor is independently expandable.
export const CompactionAnchorView = memo(function CompactionAnchorView({
  anchor,
  summary,
  covered,
  contextWindow,
  streamingMessageId,
  isStreaming,
  onRegenerateAssistant,
  flash = false,
  registerAnchorElement,
}: {
  anchor: ChatMessage
  summary: string
  covered: ChatMessage[]
  contextWindow: number | null
  streamingMessageId: string | null
  isStreaming: boolean
  onRegenerateAssistant: (messageId: string, conversationId: string) => void
  // Manual-trigger "look here" cue: true for ~1.5s after a manual
  // compaction lands this anchor. Triggers the background pulse via
  // `data-manual-flash="true"`.
  flash?: boolean
  // Lets Chat scroll the freshly-inserted anchor into view. Called
  // with the live DOM element on mount and `null` on unmount.
  registerAnchorElement?: (id: string, el: HTMLElement | null) => void
}) {
  const [open, setOpen] = useState(false)
  const count = covered.length
  const triggerRef = useCallback(
    (el: HTMLButtonElement | null) => {
      if (registerAnchorElement) registerAnchorElement(anchor.id, el)
    },
    [anchor.id, registerAnchorElement],
  )
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-testid="compaction-anchor"
      data-message-id={anchor.id}
      data-state={open ? 'open' : 'closed'}
      data-covered-count={count}
      className="self-stretch"
    >
      <ThreadEventRow>
        <CollapsibleTrigger
          ref={triggerRef}
          data-testid="compaction-anchor-trigger"
          data-manual-flash={flash ? 'true' : 'false'}
          className="zs-compaction-anchor-trigger group/anchor inline-flex cursor-pointer select-none items-center gap-1.5 rounded-md px-1.5 py-0.5 hover:text-foreground data-[state=open]:text-foreground"
        >
          <History aria-hidden="true" className="size-3.5" />
          <span>
            {count > 0
              ? `${count} earlier message${count === 1 ? '' : 's'} summarized`
              : 'Earlier messages summarized'}
          </span>
          <ChevronDown
            aria-hidden="true"
            className="size-3.5 transition-transform duration-150 group-data-[state=open]/anchor:rotate-180"
          />
        </CollapsibleTrigger>
      </ThreadEventRow>
      <CollapsibleContent
        forceMount
        data-testid="compaction-anchor-body"
        className="mt-3 flex flex-col gap-8 data-[state=closed]:hidden"
      >
        {covered.map((m) => {
          if (m.role === 'developer' && m.compactionAnchor) {
            // Nested anchor (prior compaction) inside this expand —
            // recurse to keep each layer independently collapsible.
            return (
              <CompactionAnchorView
                key={m.id}
                anchor={m}
                summary={extractTextContent(m.items)}
                covered={[]}
                contextWindow={contextWindow}
                streamingMessageId={streamingMessageId}
                isStreaming={isStreaming}
                onRegenerateAssistant={onRegenerateAssistant}
              />
            )
          }
          const text = extractTextContent(m.items)
          const isThisStreaming = m.role === 'assistant' && m.id === streamingMessageId
          return (
            <MessageView
              key={m.id}
              message={m}
              text={text}
              isPending={false}
              isThisStreaming={isThisStreaming}
              canRetry={false}
              canRegenerate={false}
              onRegenerateAssistant={onRegenerateAssistant}
              isStreaming={isStreaming}
              showLastTurnMeter={false}
              contextWindow={contextWindow}
            />
          )
        })}
        <div
          data-testid="compaction-anchor-summary"
          className="rounded-md border border-border bg-background/40 px-3 py-2 text-sm text-foreground/80"
        >
          <div className="mb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            Rollup summary
          </div>
          <ProgressiveMarkdown text={summary} />
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
})

// Per-message structural factoring: stable header chrome (author row)
// + variable body (items[] arrival-order blocks → markdown text →
// citations trailer) + stable footer chrome (action row + cost / error
// / Retry / per-turn meter). User vs. assistant differentiation is
// alignment + bubble treatment, not separate components. Decision:
export const MessageView = memo(function MessageView({
  message,
  text,
  isPending,
  onDevicePhase = null,
  reserveConfirmedAt = null,
  imageStreamProgress = null,
  imageStreamPreview = null,
  isThisStreaming,
  canRetry,
  canRegenerate,
  canAskAgain = false,
  canFork = false,
  canEdit = false,
  selectionReady = true,
  compactionInProgress = false,
  onRegenerateAssistant,
  onForkFromMessage,
  onEditUserMessage,
  isStreaming,
  showLastTurnMeter,
  contextWindow,
  errorCopyOverride = null,
  manualCompactionCutAvailable = false,
  onManualCompact,
  expectImageOutput = false,
  dimmed = false,
  editing = false,
  onEditingChange,
}: {
  message: ChatMessage
  text: string
  isPending: boolean
  // On-device work phase of the in-flight turn (rung-2 document RAG) or the
  // network-side `reserving` leg, or null when no such work is happening. Set
  // only for the streaming message; drives the pending indicator's phase copy in
  // place of "Thinking…".
  onDevicePhase?: OnDevicePhase | null
  // Reserve-success (HTTP 200) timestamp for the streaming turn, or null. When
  // set, the pending indicator re-keys its elapsed timer to this so the counter
  // measures the post-reserve wait rather than the pre-flight reserve latency.
  reserveConfirmedAt?: string | null
  // Dedicated-route (/v1/images/*) in-flight sampling progress + latest preview
  // for the streaming turn, or null. Feeds the determinate image-route loader.
  imageStreamProgress?: { value: number; max: number } | null
  imageStreamPreview?: { dataUrl: string } | null
  isThisStreaming: boolean
  // Whether Retry is offered on this turn. The caller has already folded in
  // "a non-empty user message precedes it" (chat-view's canRetry), so this is
  // the whole condition — there is no prior-text prop to re-check it against.
  canRetry: boolean
  canRegenerate: boolean
  /** A connector line's "Ask again" may regenerate this turn (chat-view decides). */
  canAskAgain?: boolean
  // Whether this assistant message can be forked (assistant, terminated, not
  // part of a compaction rollup). Fork joins Copy/Regenerate in the action
  // row and inherits the same show/hide.
  canFork?: boolean
  canEdit?: boolean
  // Composer-side model-selection readiness. Edit's Save button is
  // gated by the same condition as composer Send so the no-model /
  // operator-offline / model-changed-mid-edit edge cases flow through
  // the existing send-time safety nets rather than bespoke edit-time
  // handling.
  selectionReady?: boolean
  compactionInProgress?: boolean
  onRegenerateAssistant: (messageId: string, conversationId: string) => void
  onForkFromMessage?: (messageId: string, conversationId: string) => void
  onEditUserMessage?: (
    messageId: string,
    conversationId: string,
    content: string,
    attachments: AttachmentInput[],
  ) => void
  isStreaming: boolean
  showLastTurnMeter: boolean
  contextWindow: number | null
  // Catalog copy for the most-recent terminally-failed assistant turn, which
  // the status block shows under the generic reason so the turn says *why* it
  // failed (the server's error code), not only that it did. Null for
  // everything else (clean turns, older failed turns).
  errorCopyOverride?: string | null
  // Structural feasibility of a manual compaction (see the hook's
  // `manualCompactionCutAvailable` memo) — "can we compact." The
  // occupancy gate ("is it worth it") is applied downstream in the ring
  // against the same percentage it displays. Only meaningful when
  // `showLastTurnMeter` is true; default false for older turns and the
  // CompactionAnchorView's expanded sub-thread.
  manualCompactionCutAvailable?: boolean
  onManualCompact?: (conversationId: string) => void
  // From the message's own model attribution (what was dispatched, not the
  // picker selection); only matters while streaming.
  expectImageOutput?: boolean
  // A user turn above is being edited: sending the edit replaces this turn.
  dimmed?: boolean
  // This user turn's inline editor is open. Chat owns it, so only one editor
  // is open at a time and the turns it dims always match the editor showing.
  editing?: boolean
  onEditingChange?: (messageId: string, editing: boolean) => void
}) {
  const isUser = message.role === 'user'
  // A purpose-built app notice (not model output) — rendered as a card in place
  // of the assistant body + action footer.
  const isNotice = !isUser && message.notice != null
  const onRetry = useMemo<(() => void) | null>(
    () => (canRetry ? () => onRegenerateAssistant(message.id, message.conversationId) : null),
    [canRetry, onRegenerateAssistant, message.id, message.conversationId],
  )
  const onAskAgain = useMemo<(() => void) | null>(
    () => (canAskAgain ? () => onRegenerateAssistant(message.id, message.conversationId) : null),
    [canAskAgain, message.id, message.conversationId, onRegenerateAssistant],
  )
  const onRegenerate = useMemo<(() => void) | null>(
    () => (canRegenerate ? () => onRegenerateAssistant(message.id, message.conversationId) : null),
    [canRegenerate, message.id, message.conversationId, onRegenerateAssistant],
  )
  const onFork = useMemo<(() => void) | null>(
    () =>
      canFork && onForkFromMessage
        ? () => onForkFromMessage(message.id, message.conversationId)
        : null,
    [canFork, onForkFromMessage, message.id, message.conversationId],
  )

  // Inline edit affordance for user messages. The bubble swaps to a
  // textarea + Save/Cancel; Save reuses the composer's selectionReady
  // gate so all model-selection edge cases flow through the existing
  // composer-side checks.
  const [editDraft, setEditDraft] = useState('')
  const openEdit = useCallback(() => {
    setEditDraft(text)
    onEditingChange?.(message.id, true)
  }, [text, onEditingChange, message.id])
  const cancelEdit = useCallback(() => {
    onEditingChange?.(message.id, false)
    setEditDraft('')
  }, [onEditingChange, message.id])
  const trimmedEditDraft = editDraft.trim()
  const editDirty = trimmedEditDraft !== text.trim()
  const saveDisabled =
    // Withdrawn while the editor was open: saving would drop the reply below.
    !canEdit ||
    !selectionReady ||
    isStreaming ||
    compactionInProgress ||
    trimmedEditDraft.length === 0
  const saveEdit = useCallback(() => {
    if (saveDisabled || !onEditUserMessage) return
    if (!editDirty) {
      // No textual change — close the editor without dispatching.
      cancelEdit()
      return
    }
    // Preserve the original message's attachments verbatim; first-cut edit is
    // text-only, so we copy ImageItems and DocumentItems forward.
    const attachments: AttachmentInput[] = message.items.flatMap((it): AttachmentInput[] => {
      if (it.type === 'image') {
        return [{ kind: 'image', id: it.id, mime: it.mime, dataUrl: it.dataUrl }]
      }
      if (it.type === 'document') {
        return [
          {
            kind: 'document',
            id: it.id,
            name: it.name,
            mime: it.mime,
            text: it.text,
            bytes: it.bytes,
          },
        ]
      }
      return []
    })
    onEditUserMessage(message.id, message.conversationId, trimmedEditDraft, attachments)
    cancelEdit()
  }, [
    saveDisabled,
    onEditUserMessage,
    editDirty,
    cancelEdit,
    message.items,
    message.id,
    message.conversationId,
    trimmedEditDraft,
  ])
  const onEditKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        cancelEdit()
        return
      }
      // Coarse primary pointer = soft keyboard: Enter inserts a newline and
      // saving is button-only. See src/lib/is-coarse-pointer.ts.
      if (e.key === 'Enter' && !e.shiftKey && !isCoarsePointer()) {
        e.preventDefault()
        saveEdit()
      }
    },
    [cancelEdit, saveEdit],
  )
  // Not while streaming: annotation positions are still arriving, and items
  // change every delta so the memo would miss anyway.
  const citationIndex = useMemo(
    () => (isUser || isThisStreaming ? null : buildCitationIndex(message.items)),
    [isUser, isThisStreaming, message.items],
  )
  const assistantText = useMemo(
    () =>
      isUser
        ? text
        : isThisStreaming || citationIndex === null
          ? truncateAtImitatedToolResult(text).text
          : composeAssistantText(message.items, citationIndex),
    [isUser, isThisStreaming, citationIndex, message.items, text],
  )
  // A connector prompt is waiting on the user: nothing is in flight, so no
  // shimmer, caret or counter claims work that isn't happening.
  const promptOpenHere = useSyncExternalStore(
    subscribePromptsOpen,
    () => promptsOpen(message.id),
    () => false,
  )
  const waitingOnUser =
    import.meta.env.VITE_ZS_CONNECTORS === '1' && isThisStreaming && promptOpenHere
  // The pinned window first. Legacy rows use the answering node's declared
  // window, not the prop, which describes whatever node is configured now: null
  // while the catalog still probes, as in useAnsweringNode, so the meter doesn't
  // flash a wrong percent on reload, and the prop only on a durable miss.
  const { rows: catalogRows, hasResolvedOnce: catalogResolved } = useOperatorCatalog()
  const resolvedContextWindow = useMemo(() => {
    if (isUser || message.model === null) return contextWindow
    // Self-contained: the denominator pinned at completion survives reload,
    // so the ring renders immediately on cold load — no catalog probe needed.
    if (message.contextWindow && message.contextWindow > 0) return message.contextWindow
    // Legacy rows (pre-dating the pinned field) fall back to the live catalog.
    if (!catalogResolved) return null
    const op = findAnsweringRow(catalogRows, message.model)
    if (op !== undefined && op.reachability !== 'ok') return null
    const declared = op?.modelInfos?.get(message.model.modelId)?.contextWindow
    return declared && declared > 0 ? declared : contextWindow
  }, [catalogRows, catalogResolved, contextWindow, isUser, message.model, message.contextWindow])
  // Part B — the per-turn meter doubles as a "context fullness for the next
  // send" reading. On a model switch we have no measured usage for the
  // newly-selected model yet, so the honest state is 0% (not a stale percent
  // under the prior model) — which is under the footer's threshold, so the
  // meter steps aside. Compare on modelId — the window-bearing axis — and only
  // zero when there is a concrete different selection; a null selection
  // (nothing picked yet / pre-resolution) leaves the turn's own reading intact.
  const { selectedModelId, modelInfo: selectedModelInfo } = useSelectedModel()
  const meterModelMatches =
    isUser ||
    message.model === null ||
    selectedModelId === null ||
    selectedModelId === message.model.modelId
  const meterUsageTokens = meterModelMatches ? (message.contextTokens ?? message.usageTokens) : 0
  // The next send's output reserve, derived as the compaction gate derives it
  // from the binding it sends with: the selected model's declared limit, or,
  // before anything is selected, the answering node's. The meter's warning and
  // its "summarizes on next send" both hang on it.
  const meterOutputReserve = useMemo(() => {
    if (isUser || !showLastTurnMeter) return 0
    const declared =
      selectedModelId !== null
        ? selectedModelInfo?.maxOutputTokens
        : message.model !== null
          ? findAnsweringRow(catalogRows, message.model)?.modelInfos?.get(message.model.modelId)
              ?.maxOutputTokens
          : undefined
    return deriveMaxOutputTokens(resolvedContextWindow, declared)
  }, [
    isUser,
    showLastTurnMeter,
    selectedModelId,
    selectedModelInfo,
    message.model,
    catalogRows,
    resolvedContextWindow,
  ])
  // scroll-mt-8 matches the list's gap-8; scroll-mb-12 matches the composer's
  // h-12 fade, so the footer row isn't scrolled under it.
  const sectionClass = cn(
    'group/message flex w-full scroll-mt-8 scroll-mb-12 transition-opacity duration-150',
    dimmed && 'opacity-40',
  )

  if (isUser) {
    return (
      <section
        data-testid="message"
        data-role={message.role}
        data-message-id={message.id}
        className={cn(sectionClass, 'justify-end')}
      >
        {/* Attachments sit above the words, the actions below them, so the
            bubble holds only text. They stay put while editing so it's clear
            they go with the edit. */}
        <div className="flex w-full min-w-0 flex-col items-end gap-1.5">
          <UserAttachments items={message.items} editing={editing} />
          {editing ? (
            <UserMessageEditor
              draft={editDraft}
              setDraft={setEditDraft}
              onKeyDown={onEditKeyDown}
              onSave={saveEdit}
              onCancel={cancelEdit}
              saveDisabled={saveDisabled}
              canEdit={canEdit}
              selectionReady={selectionReady}
              isStreaming={isStreaming}
              compactionInProgress={compactionInProgress}
            />
          ) : text.length > 0 ? (
            <div
              // tabIndex={-1} + focus-on-click makes the bubble a focus target
              // on touch (tap → focus → group-focus-within reveals the
              // Copy/Edit buttons below). preventScroll keeps the page from
              // jumping when focus lands. Non-tab-stop so keyboard nav doesn't
              // pause on every bubble.
              tabIndex={-1}
              data-testid="user-message-bubble"
              onClick={(e: MouseEvent<HTMLDivElement>) =>
                e.currentTarget.focus({ preventScroll: true })
              }
              className="flex max-w-[85%] min-w-0 flex-col rounded-2xl bg-secondary/80 px-4 py-3 text-foreground outline-none dark:bg-secondary/60"
            >
              <UserMessageText text={text} />
            </div>
          ) : null}
          {!editing && text.length > 0 ? (
            <div className="flex items-center gap-1">
              {canEdit && onEditUserMessage ? <UserMessageEditButton onClick={openEdit} /> : null}
              <UserMessageCopy text={text} />
            </div>
          ) : null}
        </div>
      </section>
    )
  }

  const reason = message.terminalReason
  // A failure the user can act on ends the body with a status block. "Stopped"
  // is the user's own doing, so it is footer meta, not a failure.
  const failedReason =
    reason !== null && reason !== 'completed-clean' && reason !== 'user-aborted' ? reason : null
  const showRetry = failedReason !== null && RETRY_REASONS.has(failedReason) && onRetry !== null
  const showCutOff =
    !isThisStreaming && reason === 'completed-clean' && message.incompleteReason !== null

  return (
    <section
      data-testid="message"
      data-role={message.role}
      data-message-id={message.id}
      className={cn(sectionClass, 'justify-start gap-3')}
    >
      <AssistantAvatar modelId={message.model?.modelId ?? null} />
      <div className="flex min-w-0 flex-1 flex-col text-foreground">
        {isNotice ? (
          // Purpose-built notice turn (e.g. the $0-trial image-funds block):
          // an app-authored card in place of model output + the action footer.
          <AssistantNotice notice={message.notice!} />
        ) : (
          <>
            <MessageAuthorRow model={message.model} />
            <div className="mt-0.5 flex flex-col gap-3 text-base leading-relaxed">
              <AssistantBody
                items={message.items}
                isThisStreaming={isThisStreaming}
                isPending={isPending}
                onDevicePhase={onDevicePhase}
                reserveConfirmedAt={reserveConfirmedAt}
                imageStreamProgress={imageStreamProgress}
                imageStreamPreview={imageStreamPreview}
                expectImageOutput={expectImageOutput}
                citationIndex={citationIndex}
                pendingCreatedAt={message.createdAt}
                messageId={message.id}
                onAskAgain={onAskAgain}
                waitingOnUser={waitingOnUser}
                finished={message.terminalReason !== null}
                roundsEndedAs={
                  isThisStreaming ? null : unfinishedRoundOutcome(message.terminalReason)
                }
              />
              {showCutOff ? <CutOffRow reason={message.incompleteReason as string} /> : null}
              {isThisStreaming ? null : <MessageSources ordered={citationIndex?.ordered ?? []} />}
              {failedReason !== null ? (
                <SeatedFailureBlock
                  reason={failedReason}
                  catalogCopy={errorCopyOverride}
                  onRetry={showRetry ? onRetry : null}
                  retryDisabled={isStreaming}
                />
              ) : null}
            </div>
            <MessageFooter
              terminalReason={message.terminalReason}
              createdAt={message.createdAt}
              finishedAt={message.finishedAt}
              // Retry and Regenerate run the same handler; with Retry in the
              // status block, a second button for it would only add noise.
              onRegenerate={showRetry ? null : onRegenerate}
              onFork={onFork}
              isStreaming={isStreaming}
              isThisStreaming={isThisStreaming}
              microUsdcCharged={message.microUsdcCharged}
              paidOn={message.model?.rail ?? 'algorand'}
              proxyCost={message.proxyCost}
              text={extractAnswerText(message.items, `[${IMITATED_RESULT_NOTICE}]`)}
              richText={assistantText}
              images={message.items.filter(
                (it): it is ImageItem => it.type === 'image' && it.source === 'generated',
              )}
              showLastTurnMeter={showLastTurnMeter}
              usageTokens={meterUsageTokens}
              // Billing aggregate (cost-hover only) — kept distinct from the
              // meter's context value above. On a tool-loop turn this is the
              // cross-iteration sum the receipt billed, which exceeds the
              // conversation's actual context occupancy.
              // Summed over every paid round (the receipt sum), like the charge
              // beside it; a row from before the sum existed has only its
              // last round's figure.
              billedTokens={message.billedTokens ?? message.usageTokens}
              cachedInputCount={message.cachedInputCount}
              contextWindow={resolvedContextWindow}
              outputReserve={meterOutputReserve}
              onMeterCompact={
                manualCompactionCutAvailable && onManualCompact
                  ? () => onManualCompact(message.conversationId)
                  : null
              }
              compactionInProgress={compactionInProgress}
            />
          </>
        )}
      </div>
    </section>
  )
})

// Resolve the catalog row for the NODE that actually answered a turn. Node-
// precise when the turn recorded a nodeId (operator/node split — an operator's
// nodes can differ in model set / context window / image tools, so the exact
// node's envelope is what the footer meter + info hover must reflect); falls
// back to the first row for that operator on legacy messages that predate
// nodeId (which hydrate with nodeId === undefined).
function findAnsweringRow(
  rows: CatalogRow[],
  model: NonNullable<ChatMessage['model']>,
): CatalogRow | undefined {
  // node ids are 1-based on chain (0 = unset sentinel), so only an explicit
  // positive id triggers the node-precise match.
  if (model.nodeId !== undefined && model.nodeId > 0n) {
    const exact = rows.find(
      (r) => r.operator.id === model.operatorId && r.operator.nodeId === model.nodeId,
    )
    if (exact) return exact
  }
  // Operator-only fallback (legacy message with no nodeId, or the recorded node
  // churned its on-chain id): an operator's nodes differ in model set, so
  // prefer a sibling node that still serves this model before defaulting to the
  // first row for the operator. Otherwise the footer meter + availability label
  // resolve to an arbitrary sibling node that may not serve the id, falsely
  // tagging the turn "no longer available" when the SAME operator still serves
  // it on another node.
  return (
    rows.find((r) => r.operator.id === model.operatorId && r.models.includes(model.modelId)) ??
    rows.find((r) => r.operator.id === model.operatorId)
  )
}

// Copy per notice kind. Keep the grammar + voice aligned with the composer
// funding cards (title = statement, body = action + reassurance).
const NOTICE_COPY: Record<MessageNotice, { title: string; body: string }> = {
  'image-funds': {
    title: 'Image generation needs funds.',
    body: 'Add funds to generate images — text chat stays free.',
  },
}

// Purpose-built assistant "notice" card — an app-authored turn (e.g. the
// $0-trial image-funds block) rendered in place of model output. Deliberately
// minimal for this hotfix; the Deposit CTA opens the funding modal via the
// shared window-event latch (no prop drilling). Design polish tracked separately.
function AssistantNotice({ notice }: { notice: MessageNotice }) {
  const copy = NOTICE_COPY[notice]
  return (
    <div
      data-testid="assistant-notice"
      data-notice={notice}
      className="flex flex-col gap-3 rounded-2xl border border-border bg-muted/40 px-4 py-3"
    >
      <div className="flex items-start gap-2.5">
        <Coins className="mt-0.5 size-4.5 shrink-0 text-muted-foreground" aria-hidden />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-[15px] font-medium text-foreground">{copy.title}</span>
          <span className="text-[13px] leading-snug text-muted-foreground">{copy.body}</span>
        </div>
      </div>
      <Button
        type="button"
        size="sm"
        className="self-start rounded-full"
        onClick={() => requestFundingOpen()}
      >
        Deposit
      </Button>
    </div>
  )
}

function MessageAuthorRow({ model }: { model: ChatMessage['model'] }) {
  // 32px tall and centred, so the name sits on the avatar's midline.
  return (
    <div data-testid="message-author-row" className="flex h-8 items-center gap-1.5">
      {model !== null ? (
        <AttributedAuthor model={model} />
      ) : (
        <span className="text-sm font-semibold text-foreground">Assistant</span>
      )}
    </div>
  )
}

function AttributedAuthor({ model }: { model: NonNullable<ChatMessage['model']> }) {
  const { op, unavailable } = useAnsweringNode(model)
  return (
    <>
      <MessageModelLabel model={model} unavailable={unavailable} />
      <ModelInfoPopover model={model} op={op} unavailable={unavailable} />
    </>
  )
}

// The node that answered a turn, and whether it still serves the model. Tag a
// turn unavailable only once the catalog's answer is durable — two "still
// loading" branches suppress the verdict to avoid the reload-window flash:
//   1. The chain-read query hasn't completed → every op-lookup misses → don't
//      pass judgement on any label.
//   2. The chain-read resolved but the matched operator's probe hasn't
//      (`reachability !== 'ok'`) → wait for the probe.
// Otherwise a missing operator, or one that dropped the model, is a durable
// miss. Historical attribution stays on the message regardless.
function useAnsweringNode(model: NonNullable<ChatMessage['model']>): {
  op: CatalogRow | undefined
  unavailable: boolean
} {
  const { rows, hasResolvedOnce } = useOperatorCatalog()
  const op = findAnsweringRow(rows, model)
  const modelStillServed = op?.models.includes(model.modelId) ?? false
  const probing = !hasResolvedOnce || (op !== undefined && op.reachability !== 'ok')
  return { op, unavailable: !probing && (op === undefined || !modelStillServed) }
}

// Popover (not HoverCard) so the details open on tap as well as click —
// hover-only surfaces are unreachable on touch pointers.
function ModelInfoPopover({
  model,
  op,
  unavailable,
}: {
  model: NonNullable<ChatMessage['model']>
  op: CatalogRow | undefined
  unavailable: boolean
}) {
  const contextWindow = op?.modelInfos?.get(model.modelId)?.contextWindow ?? null
  const nf = useMemo(() => new Intl.NumberFormat('en-US'), [])
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Model details"
          data-testid="message-model-info"
          className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:text-foreground"
        >
          <Info className="size-3.5" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-75 gap-0 rounded-xl p-3.5 text-[12.5px] shadow-md"
        data-testid="message-model-info-content"
      >
        <div className="font-mono text-xs text-foreground">{model.modelId}</div>
        {/* The node that answered: the operator's NFD avatar and name (the
            abbreviated owner address without one, as the model picker does),
            then its on-chain operator/node ids. */}
        <dl className="m-0 mt-2.5 grid grid-cols-[72px_1fr] gap-y-1.5">
          {op ? (
            <>
              <dt className="text-muted-foreground">Operator</dt>
              <dd className="m-0 min-w-0" data-testid="message-model-info-operator">
                <OperatorNfdLabel
                  operator={op.operator}
                  avatarSize={14}
                  className="font-mono text-(--zs-accent)"
                  testId="message-model-info-operator-name"
                />
              </dd>
            </>
          ) : null}
          <dt className="text-muted-foreground">Node</dt>
          <dd className="m-0 font-mono text-foreground" data-testid="message-model-info-node">
            #{String(model.operatorId)}
            {model.nodeId !== undefined && model.nodeId > 0n ? `/${String(model.nodeId)}` : ''}
          </dd>
          {contextWindow !== null && contextWindow > 0 ? (
            <>
              <dt className="text-muted-foreground">Context</dt>
              <dd
                className="m-0 font-mono text-foreground"
                data-testid="message-model-info-context-window"
              >
                {nf.format(contextWindow)} tokens
              </dd>
            </>
          ) : null}
        </dl>
        {unavailable ? (
          <p
            data-testid="message-model-info-unavailable"
            className="m-0 mt-3 border-t border-border pt-3 text-muted-foreground"
          >
            This operator no longer serves this model. Regenerate uses the model selected in the
            composer.
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

// Long user prompts collapse to ~10 lines with a Show more / Show
// less toggle (Cowork-style). The fade is a mask-image on the text
// container — a colored overlay can't match the bubble's
// `bg-secondary/60` semi-transparent composite, but mask-image fades
// the content itself and is background-agnostic.
const COLLAPSED_USER_TEXT_MAX_PX = 240

function UserMessageText({ text }: { text: string }) {
  const measureRef = useRef<HTMLDivElement>(null)
  const [overflows, setOverflows] = useState(false)
  const [expanded, setExpanded] = useState(false)
  useLayoutEffect(() => {
    const el = measureRef.current
    if (!el) return
    const measure = () => {
      // When clamped, scrollHeight reflects the full content; when
      // expanded, scrollHeight equals offsetHeight. Either way, content
      // taller than the threshold means we need the toggle.
      setOverflows(el.scrollHeight > COLLAPSED_USER_TEXT_MAX_PX + 1)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [text])
  const clamp = overflows && !expanded
  return (
    <div className="flex flex-col gap-2">
      <div className="relative">
        <div
          ref={measureRef}
          style={
            clamp
              ? {
                  maxHeight: COLLAPSED_USER_TEXT_MAX_PX,
                  overflow: 'hidden',
                  maskImage:
                    'linear-gradient(to bottom, black calc(100% - 48px), transparent 100%)',
                  WebkitMaskImage:
                    'linear-gradient(to bottom, black calc(100% - 48px), transparent 100%)',
                }
              : undefined
          }
        >
          <p className="m-0 whitespace-pre-wrap text-base">{text}</p>
        </div>
      </div>
      {overflows ? (
        <button
          type="button"
          data-testid="user-message-toggle"
          onClick={() => setExpanded((v) => !v)}
          className="self-start text-sm text-muted-foreground transition-colors hover:text-foreground"
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      ) : null}
    </div>
  )
}

// Copy button under a user-message bubble, where the assistant's actions sit.
// Hover-revealed on cursor devices; revealed on focus-within for touch (the
// bubble itself has tabIndex={-1} + onClick=focus, so a tap focuses the bubble
// which flips group-focus-within on the parent <section>).
function UserMessageCopy({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const onCopy = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      /* no-op */
    }
  }, [text])
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={onCopy}
          aria-label={copied ? 'Copied' : 'Copy message'}
          data-testid="user-message-copy"
          className={cn(
            'size-7 shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground',
            copied ? 'fade-revealed' : 'fade-reveal',
            'group-hover/message:fade-revealed',
            'group-focus-within/message:fade-revealed',
          )}
        >
          {copied ? (
            <Check className="size-3.5" aria-hidden="true" />
          ) : (
            <Copy className="size-3.5" aria-hidden="true" />
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{copied ? 'Copied' : 'Copy'}</TooltipContent>
    </Tooltip>
  )
}

// Edit button anchored alongside Copy on a user-message bubble. Same
// hover/focus-revealed pattern as Copy. Clicking flips the parent
// MessageView into its inline edit state.
function UserMessageEditButton({ onClick }: { onClick: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={onClick}
          aria-label="Edit message"
          data-testid="user-message-edit"
          className={cn(
            'size-7 shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground',
            'fade-reveal',
            'group-hover/message:fade-revealed',
            'group-focus-within/message:fade-revealed',
          )}
        >
          <Pencil className="size-3.5" aria-hidden="true" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>Edit</TooltipContent>
    </Tooltip>
  )
}

// Inline editor body for a user message. Save dispatches
// userMessageEdited; the slice reducer replaces items in place and
// truncates downstream messages, and the listener kicks off a fresh
// assistant turn.
function UserMessageEditor({
  draft,
  setDraft,
  onKeyDown,
  onSave,
  onCancel,
  saveDisabled,
  canEdit,
  selectionReady,
  isStreaming,
  compactionInProgress,
}: {
  draft: string
  setDraft: (next: string) => void
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void
  onSave: () => void
  onCancel: () => void
  saveDisabled: boolean
  canEdit: boolean
  selectionReady: boolean
  isStreaming: boolean
  compactionInProgress: boolean
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    // Place caret at end so the user can keep typing.
    const end = el.value.length
    el.setSelectionRange(end, end)
  }, [])
  const helper = !selectionReady
    ? 'Pick a model to send the edit.'
    : isStreaming
      ? 'A reply is streaming. Try again in a moment.'
      : compactionInProgress
        ? 'Compaction in progress. Try again in a moment.'
        : !canEdit
          ? 'This message can’t be sent again right now.'
          : null
  // Editing should read as changing the bubble, not swapping it for a form: it
  // keeps the bubble's fill, widens to the column and takes a focus ring.
  return (
    <div
      data-testid="user-message-editor"
      className="flex w-full flex-col gap-2 rounded-2xl bg-secondary/80 px-4 pt-3 pb-2.5 text-foreground focus-within:shadow-[0_0_0_1px_var(--ring)] dark:bg-secondary/60"
    >
      <Textarea
        ref={ref}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKeyDown}
        aria-label="Edit message"
        data-testid="user-message-edit-textarea"
        className="min-h-12 resize-none rounded-none border-0 bg-transparent p-0 text-base leading-normal shadow-none focus-visible:ring-0 md:text-base dark:bg-transparent"
      />
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1 text-xs text-muted-foreground">
          {helper !== null ? (
            <p data-testid="user-message-edit-helper" className="m-0">
              {helper}
            </p>
          ) : (
            // Keys only mean something with a hardware keyboard: on a coarse
            // pointer Enter inserts a newline and Send is the button.
            <span
              aria-hidden="true"
              className="inline-flex items-center gap-1 pointer-coarse:hidden"
            >
              <KeyCap>Esc</KeyCap> cancel <KeyCap className="ml-1.5">↵</KeyCap> send
            </span>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onCancel}
          data-testid="user-message-edit-cancel"
          className="h-8 rounded-full px-3.5 text-[13px] font-medium"
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          onClick={onSave}
          disabled={saveDisabled}
          data-testid="user-message-edit-save"
          className="h-8 rounded-full px-3.5 text-[13px] font-medium disabled:opacity-40"
        >
          Send
        </Button>
      </div>
    </div>
  )
}

function KeyCap({ children, className }: { children: string; className?: string }) {
  return (
    <kbd
      className={cn(
        'inline-flex h-4.5 items-center rounded-[4px] border border-border px-1.25 font-sans text-[11px] leading-none',
        className,
      )}
    >
      {children}
    </kbd>
  )
}

// Connector lookups in the thread (connectors builds only): their rows, chips
// and prompts live in the connectors chunk, loaded when a message has one. A
// run holding any renders there, the rest of its steps passed in.
const loadConnectorActivity =
  import.meta.env.VITE_ZS_CONNECTORS === '1'
    ? () => import('../connectors/ui/connector-activity')
    : null
const ConnectorStepRun = loadConnectorActivity
  ? lazy(() => loadConnectorActivity().then((m) => ({ default: m.ConnectorStepRun })))
  : null
const ConnectorPromptTail = loadConnectorActivity
  ? lazy(() => loadConnectorActivity().then((m) => ({ default: m.ConnectorPromptTail })))
  : null

// One wrapper per text item, so paragraphs space by their own margins inside it
// rather than by the body's block gap, and so the streaming caret has a parent
// to find the last line in (`data-caret`, styles.css). The memo is
// load-bearing: items[] is a new array every delta, and a string prop lets
// every closed block skip its markdown pipeline.
const AssistantTextBlock = memo(function AssistantTextBlock({
  text,
  caret,
}: {
  text: string
  caret: boolean
}) {
  return (
    <div data-testid="assistant-text" data-caret={caret ? 'on' : undefined} className="min-w-0">
      <ProgressiveMarkdown text={text} />
    </div>
  )
})

// A run's merge kinds for what isn't a tool: no tool id has parentheses.
const THOUGHT_KIND = '(thought)'
const CONNECTOR_SEGMENT = '(lookups)'

// Walks items[] in arrival order and emits one block per visible piece: answer
// text, generated images and the in-flight image loader as they come, and the
// steps between them as runs (step-runs.ts, step-run.tsx). The dedicated
// `/v1/images/*` route has no tool_call item to anchor a loader to, so its
// loader goes at the end of the walk.
function AssistantBody({
  messageId,
  onAskAgain,
  waitingOnUser,
  finished,
  items,
  isThisStreaming,
  isPending,
  onDevicePhase,
  reserveConfirmedAt,
  imageStreamProgress,
  imageStreamPreview,
  expectImageOutput,
  citationIndex,
  pendingCreatedAt,
  roundsEndedAs,
}: {
  items: ResponseItem[]
  isThisStreaming: boolean
  isPending: boolean
  onDevicePhase: OnDevicePhase | null
  reserveConfirmedAt: string | null
  imageStreamProgress: { value: number; max: number } | null
  imageStreamPreview: { dataUrl: string } | null
  expectImageOutput: boolean
  citationIndex: CitationIndex | null
  pendingCreatedAt: string
  messageId: string
  /** Regenerates the turn: a lookup that went unanswered offers it as "Ask again". */
  onAskAgain: (() => void) | null
  /** A connector prompt is open: nothing is being generated while it waits. */
  waitingOnUser: boolean
  /** The turn recorded an end; false for one a lock or logout cut off. */
  finished: boolean
  /** How a round still marked in progress ended, or null while the turn streams. */
  roundsEndedAs: UnfinishedRoundOutcome | null
}) {
  const blocks: React.ReactNode[] = []
  // Which runs' timelines are open, by run key: per view, never saved.
  const [openRuns, setOpenRuns] = useState<ReadonlySet<string>>(() => new Set())
  const runOpenProps = (key: string) => ({
    open: openRuns.has(key),
    onOpenChange: (open: boolean) =>
      setOpenRuns((prev) => {
        const next = new Set(prev)
        if (open) next.add(key)
        else next.delete(key)
        return next
      }),
  })

  // Suppresses the in-progress image-tool loader once any generated image
  // has landed in items[]. The image arrives in items[] immediately after
  // its in-progress tool_call slot, so once the image is present the loader
  // is redundant — the thumbnail itself is the resolved state.
  const hasGeneratedImage = items.some((it) => it.type === 'image' && it.source === 'generated')

  const isConnectorCall = (it: ResponseItem): boolean =>
    import.meta.env.VITE_ZS_CONNECTORS === '1' &&
    it.type === 'tool_call' &&
    isConnectorToolName(it.name)
  const connectorItems: ToolCallItem[] =
    import.meta.env.VITE_ZS_CONNECTORS === '1'
      ? items.filter((it): it is ToolCallItem => isConnectorCall(it))
      : []
  // A table query the app ran and saved: collapsed, so the user can check the
  // numbers an answer used.
  const isSavedQuery = (it: ResponseItem): boolean =>
    it.type === 'tool_call' && it.name === QUERY_TABLE_TOOL_NAME && it.output !== undefined
  // Docs searches. Their results are never saved, so the row has no chips;
  // while one runs the live line says so, and its own row joins once it has
  // finished or anything follows it.
  const isDocsRow = (it: ResponseItem, i: number): boolean =>
    it.type === 'tool_call' &&
    it.name === ZEROSIGNAL_DOCS_TOOL_NAME &&
    (!isThisStreaming || it.endedAt !== undefined || i < items.length - 1)

  // A text item as the body shows it. Streaming path (no citationIndex yet):
  // strip raw inline reasoning-tag leaks here so partial `<thought>…` doesn't
  // flash before the matching `</thought>` arrives, and suppress the
  // first-turn `<<<ZS_TITLE: …>>>` title sentinel (full or partial) so it
  // never flashes mid-stream — it's stripped from stored items at the terminal
  // path. The completed path reads those already-stripped items via
  // `composeAssistantTextItem` after citation splice.
  const textViews = new Map<string, { composed: string; imitated: boolean }>()
  const textView = (it: Extract<ResponseItem, { type: 'text' }>) => {
    let view = textViews.get(it.id)
    if (!view) {
      const composed = citationIndex
        ? composeAssistantTextItem(it, citationIndex)
        : truncateAtImitatedToolResult(
            stripTitleSentinel(stripToolCallDelimiters(stripInlineReasoningTags(it.text))),
            { partialTail: true },
          ).text
      // A result block the model wrote itself: the text above is cut there
      // (its numbers were never computed), and the notice says why.
      const imitated = truncateAtImitatedToolResult(
        stripToolCallDelimiters(stripInlineReasoningTags(it.text)),
      ).imitated
      view = { composed, imitated }
      textViews.set(it.id, view)
    }
    return view
  }

  // Answer text and images end a run; a step joins one. Text with nothing to
  // show (a purely-`<thought>` item, say) and calls with no row part the rows
  // either side of them without ending the run.
  //
  // `trim()`, not raw length: the reasoning strip consumes the tag and its
  // TRAILING whitespace but leaves any LEADING newline before an inline
  // `<think>` (e.g. glm-5.2's `\n<think>…`). A whitespace-only text renders
  // nothing visible anyway, and — crucially — pushing it would make
  // `blocks.length > 0` and defeat the blank-turn reasoning fallback below.
  const place = (it: ResponseItem, i: number): Placement => {
    if (it.type === 'reasoning' || it.type === 'zs_tool_call') return 'step'
    if (isConnectorCall(it) || isSavedQuery(it) || isDocsRow(it, i)) return 'step'
    if (it.type === 'image' && it.source === 'generated') return 'block'
    if (it.type === 'text') {
      const view = textView(it)
      return view.composed.trim().length > 0 || view.imitated ? 'block' : 'skip'
    }
    // Other ToolCallItems and user-uploaded image items don't render on the
    // assistant body.
    return 'skip'
  }
  const indexOf = new Map(items.map((it, i) => [it, i]))
  const stampedTurn = items.some((it) => 'startedAt' in it && it.startedAt !== undefined)
  const parts = splitRuns(items, place)

  // Within a run, consecutive items of one kind share a row: thoughts, zs_*
  // rounds of one tool, saved table queries, docs searches. Back-to-back
  // connector lookups go to the connectors chunk together, which splits them
  // into rows by its own rules.
  const kindOf = (it: ResponseItem): string | null => {
    if (place(it, indexOf.get(it)!) !== 'step') return null
    if (it.type === 'reasoning') return THOUGHT_KIND
    if (it.type === 'zs_tool_call') return resolveTool(it.tool).kind
    if (isConnectorCall(it)) return CONNECTOR_SEGMENT
    if (it.type === 'tool_call') return it.name
    return null
  }

  // What the live line says: the step in flight, or, in the pause after a
  // settled one, what the model is doing with its result.
  const liveStepOf = (run: ResponseItem[], tail: ResponseItem): LiveStep => {
    // Text that shows nothing yet (the first delta of an answer) changes
    // nothing: the line stays on the step before it, icon and count intact.
    if (tail.type === 'text' && run.length > 1) {
      return liveStepOf(run.slice(0, -1), run[run.length - 2])
    }
    if (tail.type === 'reasoning') {
      let start = run.length - 1
      while (start > 0 && run[start - 1].type === 'reasoning') start--
      const first = run[start] as ReasoningItem
      return {
        key: `r-${first.id}`,
        icon: <REASONING_ICON className="size-3.5" />,
        label: THINKING_LABEL,
        // From the thought's own stamp, so the count survives a remount.
        since: first.startedAt ?? null,
      }
    }
    if (tail.type === 'zs_tool_call') {
      const entry = resolveTool(tail.tool)
      const icon = <entry.Icon className="size-3.5" />
      if (tail.status === 'in_progress') {
        return {
          key: `h-${tail.id}`,
          icon,
          label: entry.inFlight(zsStepContext(tail)),
          since: tail.startedAt ?? null,
        }
      }
      return {
        key: `h-${tail.id}-after`,
        icon,
        label: toolWorkingLabel(tail.tool),
        since: tail.endedAt ?? null,
      }
    }
    if (tail.type === 'tool_call') {
      // A lookup's mark is in the connectors chunk, which fills it in.
      if (isConnectorCall(tail)) {
        return {
          key: `x-${tail.id}-${tail.endedAt ? 'after' : 'run'}`,
          icon: null,
          label: toolWorkingLabel(tail.name),
          since: tail.endedAt ?? null,
        }
      }
      const entry = resolveTool(tail.name)
      const icon = <entry.Icon className="size-3.5" />
      // Client calls are stamped only once they finish, so a running one
      // counts from when the line reached it.
      if (
        tail.endedAt === undefined &&
        (tail.name === QUERY_TABLE_TOOL_NAME || tail.name === ZEROSIGNAL_DOCS_TOOL_NAME)
      ) {
        return {
          key: `c-${tail.id}`,
          icon,
          label: entry.inFlight({ table: queriedTableName(tail.arguments) ?? undefined }),
          since: null,
        }
      }
      return {
        key: `c-${tail.id}-after`,
        icon,
        label: toolWorkingLabel(tail.name),
        since: tail.endedAt ?? null,
      }
    }
    // Text with nothing to show yet: the model is working on what comes next.
    return { key: `w-${tail.id}`, icon: null, label: THINKING_LABEL, since: null }
  }

  const runViews = (group: ResponseItem[], liveTail: boolean): RunStepView | null => {
    const first = group[0]
    if (first.type === 'reasoning') {
      const thoughts = group as ReasoningItem[]
      // A thought is in flight only while it's the last thing in the message:
      // anything later means the model moved past it. While a connector
      // prompt waits on the user the model isn't thinking either.
      const streaming = liveTail && !waitingOnUser
      // Primitives only (joined text, a stamp, a number), not a freshly built
      // array, so ReasoningRow's memo-by-value holds while other items stream.
      const props = {
        text: thoughts.map((it) => it.text).join(''),
        isStreaming: streaming,
        startedAt: thoughts[0].startedAt ?? null,
        durationMs: thoughtDurationMs(thoughts),
      }
      return {
        model: { key: `r-${first.id}`, kind: null, count: thoughts.length, spans: thoughts },
        icon: <REASONING_ICON className="size-3.5" />,
        row: <ReasoningRow {...props} />,
        timelineRow: <ReasoningRow {...props} preview />,
      }
    }
    if (first.type === 'zs_tool_call') {
      const rounds = group as ZsToolCallItem[]
      const entry = resolveTool(first.tool)
      return {
        model: {
          key: `h-${first.id}`,
          kind: entry.kind,
          phrase: entry.phrase,
          count: rounds.length,
          spans: rounds,
        },
        icon: <entry.Icon className="size-3.5" />,
        row:
          rounds.length === 1 ? (
            <ZsToolRow item={first} endedAs={roundsEndedAs} />
          ) : (
            <ZsToolGroupRow items={rounds} endedAs={roundsEndedAs} />
          ),
      }
    }
    if (first.type !== 'tool_call') return null
    const calls = group as ToolCallItem[]
    const entry = resolveTool(first.name)
    const model = {
      key: `${first.name === QUERY_TABLE_TOOL_NAME ? 'tq' : 'ds'}-${first.id}`,
      kind: entry.kind,
      phrase: entry.phrase,
      count: calls.length,
      // A client call is stamped once it has run. In a turn that has stamps,
      // one without them never ran (refused, or the turn ended first) and
      // took no time; in a turn saved before stamps, it leaves the total
      // unknown.
      spans: stampedTurn ? calls.filter((c) => c.startedAt !== undefined) : calls,
    }
    const icon = <entry.Icon className="size-3.5" />
    if (first.name === QUERY_TABLE_TOOL_NAME) {
      return { model, icon, row: <TableQueryRow items={calls} /> }
    }
    // A search still running when its turn ended mid-flight says how it ended.
    const last = calls[calls.length - 1]
    const cutShort =
      roundsEndedAs !== null &&
      roundsEndedAs !== 'completed' &&
      last.endedAt === undefined &&
      items[items.length - 1] === last
    return {
      model,
      icon,
      row: <DocsSearchRow count={calls.length} endedAs={cutShort ? roundsEndedAs : null} />,
    }
  }

  parts.forEach((part, p) => {
    if (part.type === 'block') {
      const it = part.item
      if (it.type === 'image') {
        blocks.push(<AssistantImageThumb key={`img-${it.id}`} image={it} />)
        return
      }
      if (it.type !== 'text') return
      const { composed, imitated } = textView(it)
      if (composed.trim().length > 0) {
        // The caret marks where text is arriving: on the item still growing,
        // and never while a connector prompt has the model waiting.
        const caret = isThisStreaming && !waitingOnUser && it === items[items.length - 1]
        blocks.push(<AssistantTextBlock key={`t-${it.id}`} text={composed} caret={caret} />)
      }
      if (imitated) {
        blocks.push(
          <p
            key={`imitated-${it.id}`}
            data-testid="imitated-result-notice"
            className="my-2 flex items-start gap-1.5 text-xs text-muted-foreground"
          >
            <AlertTriangle aria-hidden="true" className="mt-px size-3.5 shrink-0" />
            {IMITATED_RESULT_NOTICE}
          </p>,
        )
      }
      return
    }

    const run = part.items
    const tail = run[run.length - 1]
    // The in-flight image-tool loader goes after its run, and like any image
    // it ends the run.
    const activeImageCall = run.find(
      (it): it is ZsToolCallItem =>
        it.type === 'zs_tool_call' && it.status === 'in_progress' && isImageToolCall(it),
    )
    const imageLoader = isThisStreaming && !hasGeneratedImage && activeImageCall !== undefined
    // The run the turn is still working on: the last run in the body. An
    // image on its way keeps it live (the line above its loader), so the run
    // settles once, when the image or text lands, not when the round ends.
    const live = isThisStreaming && p === parts.length - 1
    const phase: RunPhase = !live
      ? { kind: 'settled' }
      : waitingOnUser
        ? { kind: 'waiting' }
        : { kind: 'live', step: liveStepOf(run, tail) }

    const segments: RunSegment[] = []
    for (const group of mergeSteps(run, kindOf)) {
      if (isConnectorCall(group[0])) {
        segments.push({ type: 'connector', items: group as ToolCallItem[] })
        continue
      }
      const view = runViews(group, isThisStreaming && group[group.length - 1] === items.at(-1))
      if (!view) continue
      const prev = segments[segments.length - 1]
      if (prev?.type === 'steps') prev.steps.push(view)
      else segments.push({ type: 'steps', steps: [view] })
    }
    const chatSteps = segments.flatMap((s) => (s.type === 'steps' ? s.steps : []))
    const hasConnectors = segments.some((s) => s.type === 'connector')
    // Nothing to show: a run with no rows, unless it's live on a call that
    // has none yet (a docs search still running). Text that shows nothing
    // yet leaves the pending row in place.
    if (
      chatSteps.length === 0 &&
      !hasConnectors &&
      !(phase.kind === 'live' && tail.type === 'tool_call')
    ) {
      return
    }

    // Keyed by its first item, not its position: a run keeps its rows mounted
    // as items arrive (an open row stays open).
    const key = `run-${run[0].id}`
    if (hasConnectors && ConnectorStepRun) {
      blocks.push(
        // The connectors chunk loads on demand, and a lookup the user always
        // allows can arrive before it has: until then a live run shows its
        // line from this side, so nothing blanks between the pending row and
        // the line. A settled one (a reload) waits for its rows.
        <Suspense
          key={key}
          fallback={
            phase.kind === 'settled' ? null : (
              <StepRun steps={chatSteps} phase={phase} {...runOpenProps(key)} />
            )
          }
        >
          <ConnectorStepRun
            segments={segments}
            phase={phase}
            {...runOpenProps(key)}
            liveToolName={
              phase.kind === 'live' && tail.type === 'tool_call' && isConnectorCall(tail)
                ? tail.name
                : null
            }
            messageId={messageId}
            streaming={isThisStreaming}
            finished={finished}
            onAskAgain={onAskAgain}
            messageItems={connectorItems}
          />
        </Suspense>,
      )
    } else {
      blocks.push(<StepRun key={key} steps={chatSteps} phase={phase} {...runOpenProps(key)} />)
    }
    if (imageLoader) {
      const progress = activeImageCall.progress
      blocks.push(
        <AssistantImagePlaceholder
          key={`hl-${run[0].id}`}
          progress={progress && progress.max > 0 ? progress.value / progress.max : undefined}
          previewSrc={activeImageCall.preview?.dataUrl}
        />,
      )
    }
  })

  // Prompt cards for rounds with no seated call yet (a prompt can arrive before
  // its call is seated). Mounted only while a prompt is open on this message:
  // mounting it on every streaming turn made each send fetch the connectors
  // chunk, and a send that couldn't fetch it (offline, say) took the whole chat
  // down with it. Kept out of `blocks` so it never stands in for the pending
  // row either.
  const promptTail =
    ConnectorPromptTail && waitingOnUser ? (
      <Suspense key="cx-tail" fallback={null}>
        <ConnectorPromptTail messageId={messageId} seatedIds={connectorItems.map((it) => it.id)} />
      </Suspense>
    ) : null

  // Dedicated /v1/images route (image-only model on the dedicated route,
  // no surrounding text, no `zs_tool_call` item): emit a single loader
  // at the end while streaming and no image has landed. The interleaving
  // concern is the in-loop tool path; this branch preserves the existing
  // single-block loader UX for the image-route case.
  if (expectImageOutput && isThisStreaming && !hasGeneratedImage) {
    const inFlightInLoopLoader = items.some(
      (it) => it.type === 'zs_tool_call' && isImageToolCall(it) && it.status === 'in_progress',
    )
    if (!inFlightInLoopLoader) {
      // When the node streams the dedicated-route response, surface its
      // whole-workflow progress + latest preview on the loader; otherwise
      // (buffered node) it stays indeterminate.
      const fraction =
        imageStreamProgress && imageStreamProgress.max > 0
          ? imageStreamProgress.value / imageStreamProgress.max
          : undefined
      blocks.push(
        <AssistantImagePlaceholder
          key="image-route-loader"
          progress={fraction}
          previewSrc={imageStreamPreview?.dataUrl}
        />,
      )
    }
  }

  // Pending indicator only when there is genuinely nothing else to show
  // (no reasoning, no tool strip, no image, no text, no loader). Once any
  // item arrives, its block stands in for the pending state.
  if (isPending && blocks.length === 0 && !expectImageOutput) {
    return (
      <>
        {/* An open prompt has the model waiting on the user, not thinking. */}
        {waitingOnUser ? null : (
          <PendingIndicator
            createdAt={pendingCreatedAt}
            onDevicePhase={onDevicePhase}
            reserveConfirmedAt={reserveConfirmedAt}
          />
        )}
        {promptTail}
      </>
    )
  }

  // A settled turn with nothing visible, classically GLM's inline `<think>`
  // out of tokens: show the thinking that was paid for rather than an empty
  // bubble (see extractInlineReasoning).
  if (!isThisStreaming && !isPending && blocks.length === 0) {
    const inlineReasoning = items
      .map((it) => (it.type === 'text' ? extractInlineReasoning(it.text) : ''))
      .filter((s) => s.length > 0)
      .join('\n\n')
    if (inlineReasoning.length > 0) {
      blocks.push(
        <ReasoningRow
          key="inline-reasoning-fallback"
          text={inlineReasoning}
          isStreaming={false}
          startedAt={null}
          durationMs={null}
        />,
      )
    }
  }

  return (
    <>
      {blocks}
      {promptTail}
    </>
  )
}

// A group of consecutive reasoning items as one step row: Brain, "Thinking…"
// while it streams, then "Thought for 3s" from the persisted stamps (StepTiming),
// or "Thought" for one saved before they existed. Default closed; the open body
// is the reasoning text. While `isStreaming` (scoped to this group by
// AssistantBody, not the whole message) the label shimmers, and after 5s a
// live counter joins it. The counter runs from the first item's `startedAt`,
// so it keeps its count across a remount; with no stamp it runs from mount.
const ReasoningRow = memo(function ReasoningRow({
  text,
  isStreaming,
  startedAt,
  durationMs,
  preview = false,
}: {
  text: string
  isStreaming: boolean
  startedAt: string | null
  durationMs: number | null
  /**
   * In a folded run's timeline: two lines of the thought while closed. The
   * chevron still opens all of it, so folding never puts reasoning out of reach.
   */
  preview?: boolean
}) {
  const reasoningText = useMemo(() => {
    // Models often lead their scratchpad with a "Thinking Process:"
    // (or "Thinking process:") header. The row already names the section —
    // strip a leading occurrence so the body doesn't repeat it.
    return text.replace(/^\s*thinking\s+process\s*:\s*\n*/i, '')
  }, [text])
  const mountedAtRef = useRef(Date.now())
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    if (!isStreaming) return
    const stamped = startedAt === null ? Number.NaN : Date.parse(startedAt)
    const origin = Number.isFinite(stamped) ? stamped : mountedAtRef.current
    const tick = () => {
      setElapsed(Math.max(0, Math.floor((Date.now() - origin) / 1000)))
    }
    tick()
    const id = window.setInterval(tick, 1000)
    return () => window.clearInterval(id)
  }, [isStreaming, startedAt])
  const showCounter = isStreaming && elapsed >= REASONING_COUNTER_AFTER_S
  const label = isStreaming ? (
    <ShimmerLabel>{THINKING_LABEL}</ShimmerLabel>
  ) : (
    <span className="truncate">{thoughtLabel(durationMs)}</span>
  )
  const tail = showCounter ? (
    <StepTail>
      <span data-testid="reasoning-disclosure-elapsed">{elapsed}s</span>
    </StepTail>
  ) : null
  // Some models return their reasoning encrypted, so the item holds no text:
  // the thought still happened, but there is nothing to open, so no chevron.
  if (reasoningText.trim() === '') {
    return (
      <StepRow
        data-testid="reasoning-disclosure"
        icon={<REASONING_ICON className="size-3.5" />}
        tail={tail}
      >
        <span data-testid="reasoning-disclosure-summary" className="flex min-w-0">
          {label}
        </span>
      </StepRow>
    )
  }
  return (
    <StepDisclosure
      data-testid="reasoning-disclosure"
      icon={<REASONING_ICON className="size-3.5" />}
      label={label}
      tail={tail}
      chips={
        preview ? (
          <p
            data-testid="reasoning-preview"
            className="m-0 line-clamp-2 pl-6 text-sm leading-[22px] text-muted-foreground"
          >
            {stripMarkdown(reasoningText)}
          </p>
        ) : null
      }
      triggerProps={{ 'data-testid': 'reasoning-disclosure-summary' }}
      bodyProps={{ 'data-testid': 'reasoning-disclosure-body' }}
      bodyClassName="text-sm leading-[22px] text-muted-foreground"
    >
      <ProgressiveMarkdown text={reasoningText} />
    </StepDisclosure>
  )
})

// The live counter appears only once a thought has run this long: a short
// one needs no reassurance.
const REASONING_COUNTER_AFTER_S = 5

// Host for a URL we're willing to show, stripped of scheme and a leading
// "www." so it reads as a recognisable site — or null when we aren't.
//
// Source URLs reach us from the OPERATOR — scraped out of third-party search
// results by a node the payer does not control — so they are untrusted on two
// counts, and they land in an `href`. Anything but http(s) (`javascript:`,
// `data:`, `vbscript:`) is refused rather than rendered: the same threat the
// clipboard renderer's `sanitizeUrl` neutralizes for model-authored markdown
// links. Restricting to http(s) rather than reusing that broader allow-list is
// deliberate — these are web-search results, so no other scheme is meaningful.
//
// This is also the label path's gate, not just the link path's. A read's URL
// is rendered as *chrome* ("Read example.com"), which a reader trusts as the
// app speaking rather than as model output, so a node must not be able to put
// arbitrary text there either — the same reasoning that makes the node
// withhold the URL until its provenance gate has passed. SPEC §5.3.1 puts the
// obligation on the consumer in as many words: a caller "MUST refuse schemes
// outside http/https itself", because the node-side rule is only hygiene.
function linkableSourceHost(url: string): string | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  if (!u.hostname) return null
  return u.hostname.replace(/^www\./, '')
}

// A round still marked in_progress once its turn is over never got its
// completed frame: the user stopped the turn, it failed, or a lock or logout
// cut it off. Nothing is happening any more, so it mustn't shimmer, and it says
// which. A turn that finished clean can't have left a round running — the
// model answered after it — so that round reads as done.
type UnfinishedRoundOutcome = 'completed' | 'stopped' | 'failed' | 'interrupted'

function unfinishedRoundOutcome(reason: TerminalReason | null): UnfinishedRoundOutcome {
  if (reason === null) return 'interrupted'
  if (reason === 'completed-clean') return 'completed'
  if (reason === 'user-aborted') return 'stopped'
  return 'failed'
}

// What the node told us the round is about (SPEC §5.3.1 `action`), for its
// label. Pre-9.4 nodes send no action, and neither do rounds with nothing to
// show or arguments that didn't parse: the label is the generic one then.
function zsStepContext(item: ZsToolCallItem): StepContext {
  const url = item.action?.url
  // Same gate as the chips: a URL we wouldn't link, we don't name either.
  const host = url ? linkableSourceHost(url) : null
  return {
    ...(item.action?.query ? { query: item.action.query } : {}),
    ...(host ? { host } : {}),
  }
}

type RoundState = 'live' | 'done' | Exclude<UnfinishedRoundOutcome, 'completed'>

function roundState(item: ZsToolCallItem, endedAs: UnfinishedRoundOutcome | null): RoundState {
  if (item.status !== 'in_progress' || endedAs === 'completed') return 'done'
  return endedAs === null ? 'live' : endedAs
}

// A source site's own favicon, or the generic glyph until (or unless) one
// arrives.
//
// The bytes came inlined on the round's completed frame and are rendered from
// a `data:` URI — this never issues a request, which is the whole point: an
// <img src="https://thatsite.com/favicon.ico"> would tell every host in a
// search result the user's IP and when they looked.
//
// Do NOT read the CSP as a backstop for that. vercel.json sets
// Content-Security-Policy-REPORT-ONLY, with no report endpoint, so a
// cross-origin img would load and report nowhere. The SDK decoder's icon
// validation (toolAction in @txnlab/zerosignal, pinned through the pipeline by
// pipeline.zs-tools.test.ts) is the only thing standing between a hostile
// node and a live request from the user's browser — treat it as load-bearing, and be
// careful what else is allowed to reach putSourceIcons, which takes a bare
// Record<string, string> and trusts it.
function SourceIcon({ host }: { host: string | null }) {
  const dataUrl = useSourceIcon(host)
  if (!dataUrl) return <LinkIcon className="size-3 shrink-0" aria-hidden="true" />
  return (
    <img
      // Keyed on the URL so a chip that rendered before its icon landed
      // replays the fade rather than popping.
      key={dataUrl}
      src={dataUrl}
      alt=""
      aria-hidden="true"
      className="zs-tool-icon-in size-3 shrink-0 rounded-[2px]"
    />
  )
}

// The sources completed rounds consulted, as domain chips: these land with the
// completed status frame, earlier than the citations below the reply. Anything
// that isn't a linkable http(s) URL is dropped (see linkableSourceHost) rather
// than shown as a dead chip that invites the click we're preventing.
function ZsToolSources({ items }: { items: readonly ZsToolCallItem[] }) {
  const seen = new Set<string>()
  const chips: StepChip[] = items.flatMap((item) =>
    (item.action?.sources ?? []).flatMap((s) => {
      const host = linkableSourceHost(s.url)
      if (!host || seen.has(s.url)) return []
      seen.add(s.url)
      return [
        {
          key: s.url,
          text: host,
          href: s.url,
          // iconKey is deliberately a different normalization from `host`: the
          // display label trims `www.`, the lookup key must not. See sourceIconKey.
          leading: <SourceIcon host={sourceIconKey(s.url)} />,
          attrs: { 'data-testid': 'zs-tool-source', 'data-url': s.url },
        },
      ]
    }),
  )
  return <StepChips data-testid="zs-tool-sources" chips={chips} />
}

function ZsToolLabel({
  label,
  live,
  announce = false,
}: {
  label: string
  live: boolean
  /** The label is its own live region (a merged row's trigger can't be one). */
  announce?: boolean
}) {
  return live ? (
    <ShimmerLabel
      data-testid="zs-tool-activity-summary"
      className="truncate"
      role={announce ? 'status' : undefined}
      aria-live={announce ? 'polite' : undefined}
    >
      {label}
    </ShimmerLabel>
  ) : (
    // Keyed on the label so React remounts it when the round flips
    // in_progress → completed, replaying the crossfade.
    <span key={label} data-testid="zs-tool-activity-summary" className="zs-tool-label-in truncate">
      {label}
    </span>
  )
}

/** " · stopped" after a round its turn ended mid-flight. */
function endedTail(state: RoundState) {
  if (state === 'live' || state === 'done') return null
  return (
    <StepTail>
      <span data-testid="zs-tool-activity-ended" data-ended={state}>
        {' · '}
        {state}
      </span>
    </StepTail>
  )
}

/** The words for one zs_* round in its current state, from the vocabulary. */
function zsRoundLabel(entry: ToolEntry, item: ZsToolCallItem, state: RoundState): string {
  const ctx = zsStepContext(item)
  if (state === 'live') return entry.inFlight(ctx)
  if (state === 'done') return entry.done(ctx)
  return unfinishedLabel(entry, ctx)
}

// One server-side zs_* round. An unmapped tool opens to its raw id, the only
// place an id is ever shown; everything else is a plain row with its chips.
function ZsToolRow({
  item,
  endedAs,
  nested = false,
}: {
  item: ZsToolCallItem
  /** Null while the turn streams; otherwise how an unfinished round ended. */
  endedAs: UnfinishedRoundOutcome | null
  /** Inside a merged row's body, which shows an unmapped tool's id once for all. */
  nested?: boolean
}) {
  const entry = resolveTool(item.tool)
  const state = roundState(item, endedAs)
  const live = state === 'live'
  const label = <ZsToolLabel label={zsRoundLabel(entry, item, state)} live={live} />
  const icon = <entry.Icon className="size-3.5" />
  if (entry.unmapped && !nested) {
    return (
      <StepDisclosure
        data-testid="zs-tool-activity"
        data-tool={item.tool}
        icon={icon}
        label={label}
        tail={endedTail(state)}
      >
        <RawToolId id={item.tool} />
      </StepDisclosure>
    )
  }
  return (
    <div className="flex max-w-full flex-col">
      <StepRow
        data-testid="zs-tool-activity"
        data-tool={item.tool}
        role={live ? 'status' : undefined}
        aria-live={live ? 'polite' : undefined}
        icon={icon}
        tail={endedTail(state)}
      >
        {label}
      </StepRow>
      <ZsToolSources items={[item]} />
    </div>
  )
}

function RawToolId({ id }: { id: string }) {
  return (
    <p data-testid="raw-tool-id" className="m-0 font-mono text-xs text-muted-foreground">
      {id}
    </p>
  )
}

// Consecutive zs_* rounds of one kind as one row ("Read 3 pages"), their chips
// combined. While one of them runs, the row shows what that one is doing, since
// a count of finished rounds would read as stalled.
function ZsToolGroupRow({
  items,
  endedAs,
}: {
  items: readonly ZsToolCallItem[]
  endedAs: UnfinishedRoundOutcome | null
}) {
  const entry = resolveTool(items[0].tool)
  const states = items.map((it) => roundState(it, endedAs))
  const liveIdx = states.indexOf('live')
  const ended = states.find((st) => st !== 'live' && st !== 'done') ?? null
  const text =
    liveIdx >= 0 ? zsRoundLabel(entry, items[liveIdx], 'live') : entry.doneMany(items.length)
  return (
    <StepDisclosure
      data-testid="zs-tool-group"
      data-tool={items[0].tool}
      icon={<entry.Icon className="size-3.5" />}
      label={<ZsToolLabel label={text} live={liveIdx >= 0} announce />}
      tail={ended ? endedTail(ended) : null}
      triggerProps={{ 'data-testid': 'zs-tool-group-summary' }}
      chips={<ZsToolSources items={items} />}
      bodyClassName="flex flex-col gap-0.5"
    >
      {items.map((it) => (
        <ZsToolRow key={`hgi-${it.id}`} item={it} endedAs={endedAs} nested />
      ))}
      {entry.unmapped ? <RawToolId id={items[0].tool} /> : null}
    </StepDisclosure>
  )
}

/** The table a saved query_table call named, for its row label. */
function queriedTableName(args: string): string | null {
  try {
    const parsed = JSON.parse(args) as { table?: unknown }
    return typeof parsed.table === 'string' && parsed.table.trim() ? parsed.table.trim() : null
  } catch {
    return null
  }
}

// A run of saved query_table calls: one default-closed row, expanding to the
// exact outputs the model was given (errors included, so a failed query is
// visible too).
function TableQueryRow({ items }: { items: ToolCallItem[] }) {
  const entry = resolveTool(QUERY_TABLE_TOOL_NAME)
  const names = [...new Set(items.map((it) => queriedTableName(it.arguments) ?? 'the table'))]
  const table = names.length === 1 ? names[0] : 'the tables'
  const failed = items.filter((it) => it.output?.startsWith('Error:')).length
  let label: string
  if (items.length === 1) label = failed ? `Query failed on ${table}` : entry.done({ table })
  else label = `Queried ${table} · ${items.length} queries${failed ? ` (${failed} failed)` : ''}`
  return (
    <StepDisclosure
      data-testid="table-query"
      icon={<entry.Icon className="size-3.5" />}
      label={<span className="truncate">{label}</span>}
      triggerProps={{ 'data-testid': 'table-query-summary' }}
      bodyProps={{ 'data-testid': 'table-query-body' }}
      bodyClassName="flex flex-col gap-2"
    >
      {items.map((it) => (
        <pre
          key={it.id}
          data-testid="table-query-output"
          className="overflow-x-auto whitespace-pre text-xs text-muted-foreground"
        >
          {it.output}
        </pre>
      ))}
    </StepDisclosure>
  )
}

/** Docs searches: nothing to open, since their results are never saved. */
function DocsSearchRow({
  count,
  endedAs,
}: {
  count: number
  /** The last search was still running when the turn ended this way. */
  endedAs: Exclude<RoundState, 'live' | 'done'> | null
}) {
  const entry = resolveTool(ZEROSIGNAL_DOCS_TOOL_NAME)
  const label =
    endedAs !== null && count === 1
      ? unfinishedLabel(entry, {})
      : count === 1
        ? entry.done({})
        : entry.doneMany(count)
  return (
    <StepRow
      data-testid="docs-search"
      icon={<entry.Icon className="size-3.5" />}
      tail={endedAs ? endedTail(endedAs) : null}
    >
      <span className="truncate">{label}</span>
    </StepRow>
  )
}

// "4 cited sources" after the reply, opening to the numbered list.
// Gated on stream termination at the call site because the node emits all
// annotations up-front; live rendering would pop the list ahead of the reply. The inline `[N]` markers in the reply are
// composed upstream by composeAssistantText from this same `ordered` list, so
// inline numbers and list numbers stay in sync.
function MessageSources({ ordered }: { ordered: OrderedCitation[] }) {
  if (ordered.length === 0) return null
  const count = ordered.length
  return (
    <StepDisclosure
      data-testid="message-sources"
      icon={<LinkIcon className="size-3.5" />}
      label={
        <span className="truncate">
          {count} {count === 1 ? 'cited source' : 'cited sources'}
        </span>
      }
      triggerProps={{ 'data-testid': 'message-sources-summary' }}
      bodyProps={{ 'data-testid': 'message-sources-body' }}
    >
      <ol className="m-0 flex list-decimal flex-col gap-1 pl-5 text-sm text-muted-foreground">
        {ordered.map((a, i) => {
          const label = a.title.length > 0 ? a.title : a.url
          return (
            <li key={`${a.url}-${i}`} data-testid="message-sources-item" data-url={a.url}>
              <a
                href={a.url}
                title={a.url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-link no-underline hover:underline"
              >
                {label}
              </a>
            </li>
          )
        })}
      </ol>
    </StepDisclosure>
  )
}

export const RETRY_REASONS: ReadonlySet<TerminalReason> = new Set<TerminalReason>([
  'aead-failed',
  'transport-broken',
  'timed-out',
])

type FailureReason = Exclude<TerminalReason, 'completed-clean' | 'user-aborted'>

const FAILURE_TITLES: Record<FailureReason, string> = {
  'aead-failed': 'Decryption failed.',
  'transport-broken': 'Connection dropped.',
  'timed-out': 'Stream timed out.',
  'upstream-errored': 'The model returned an error.',
}

// The end of a seated turn that failed: the reason as the title and, for the
// latest such turn, the catalog's copy for the server's error code as the body.
// That copy often opens with the same sentence as the title, so it isn't said
// twice. Retry sits here only when the failure is one a retry can fix.
function SeatedFailureBlock({
  reason,
  catalogCopy,
  onRetry,
  retryDisabled,
}: {
  reason: FailureReason
  catalogCopy: string | null
  onRetry: (() => void) | null
  retryDisabled: boolean
}) {
  const title = FAILURE_TITLES[reason]
  const body =
    catalogCopy === null
      ? null
      : catalogCopy.startsWith(title)
        ? catalogCopy.slice(title.length).trim() || null
        : catalogCopy
  return (
    <StatusBlock
      data-testid="message-status-block"
      data-terminal-reason={reason}
      title={title}
      body={body}
      extra={<InlineHelpUsDebug />}
      onRetry={onRetry}
      retryDisabled={retryDisabled}
      retryTestId="message-retry"
    />
  )
}

// The short line for a turn the upstream cut short, in the step row grammar.
// It isn't a failure — the turn completed clean — so it isn't red; the full
// explanation (incompleteNoticeCopy) is its tooltip, and a second line where
// there's no hover to show one.
function cutOffLabel(reason: string): string {
  if (reason === 'max_output_tokens') return 'Cut off: the model hit its output limit'
  if (reason === 'reasoning-only') return 'No answer: the model stopped after reasoning'
  if (reason === 'docs-unanswered') return 'No answer: the model kept searching the docs'
  if (reason === 'table-unanswered') return 'No answer: the model kept querying the table'
  // The connector reasons sit behind the literal flag, as in
  // incompleteNoticeCopy, so their names drop out of a build without it.
  if (import.meta.env.VITE_ZS_CONNECTORS === '1' && reason === 'connector-unanswered') {
    return 'No answer: the model kept looking things up'
  }
  if (import.meta.env.VITE_ZS_CONNECTORS === '1' && reason === 'connector-resume-refused') {
    return "Stopped: this node didn't pass the connector check"
  }
  // Not designed yet: the filter's own copy stands as the label.
  if (reason === 'content_filter') return incompleteNoticeCopy(reason)
  return 'Cut off before the model finished'
}

function CutOffRow({ reason }: { reason: string }) {
  const label = cutOffLabel(reason)
  const detail = incompleteNoticeCopy(reason)
  const row = (
    <StepRow
      data-testid="message-incomplete-notice"
      data-incomplete-reason={reason}
      icon={<TriangleAlert className="size-3.5" />}
      tabIndex={detail === label ? undefined : 0}
      className="w-fit outline-none focus-visible:text-foreground"
    >
      {label}
    </StepRow>
  )
  if (detail === label) return row
  return (
    <div className="flex flex-col">
      <Tooltip>
        <TooltipTrigger asChild>{row}</TooltipTrigger>
        <TooltipContent className="max-w-xs">{detail}</TooltipContent>
      </Tooltip>
      <p className="m-0 hidden pl-6 text-[13px] leading-snug text-muted-foreground pointer-coarse:block">
        {detail}
      </p>
    </div>
  )
}

// The full explanation for a turn the upstream cut short (CutOffRow's tooltip).
// A truncated turn still completes clean — this is a content warning, not a
// failure.
function incompleteNoticeCopy(reason: string): string {
  if (reason === 'max_output_tokens') {
    return 'Response cut off — the model reached its output-token limit (it may have spent the budget reasoning). Regenerate to try again.'
  }
  // content_filter is a distinct outcome: the output was withheld, not
  // length-truncated, so "Regenerate" would just re-trigger the filter — steer
  // the user to rephrase instead.
  if (reason === 'content_filter') {
    return 'Response withheld by a content filter. Try rephrasing your request.'
  }
  // reasoning-only: the turn completed CLEAN (not truncated) but the model
  // streamed only reasoning and never returned an answer — a DeepSeek-R1 turn
  // that ends mid-thought. Distinct copy from the cut-off cases: nothing was
  // cut, the model just stopped. The reasoning stays visible above; Regenerate
  // is still the recovery.
  if (reason === 'reasoning-only') {
    return 'The model stopped after reasoning without returning an answer. Regenerate to try again.'
  }
  // docs-unanswered: the turn completed CLEAN but the model kept calling the
  // zerosignal_docs tool (or returned only reasoning/whitespace) instead of
  // answering, even after the client forced a final answer round. Distinct copy
  // from reasoning-only — it searched rather than merely stopping. Regenerate is
  // the recovery.
  if (reason === 'docs-unanswered') {
    return 'The model kept searching the documentation without returning an answer. Regenerate to try again.'
  }
  if (reason === 'table-unanswered') {
    return 'The model kept querying the table without returning an answer. Regenerate to try again.'
  }
  // Connectors were set to attested nodes only (or a review card said the
  // content goes through an attested node), and after a lookup waited the
  // node's seal key had no qualifying verdict (it rotated, or the switch was
  // turned on meanwhile): nothing was sent, so nothing more was charged.
  // Regenerate routes afresh, to an attested node or the usual refusal.
  if (import.meta.env.VITE_ZS_CONNECTORS === '1' && reason === 'connector-resume-refused') {
    return "Couldn't continue: this reply's connector content can only go to an attested node, and this node's current key hasn't passed the check. Nothing more was sent or charged. Regenerate to try again."
  }
  if (import.meta.env.VITE_ZS_CONNECTORS === '1' && reason === 'connector-unanswered') {
    return 'The model kept looking things up in a connected app without returning an answer. Regenerate to try again.'
  }
  return 'Response cut off before the model finished. Regenerate to try again.'
}

// The "Working…" fallback is true for any tool, so an unmapped one can never
// show a wrong label. Not "Continuing…", which reads as idle during a long
// operator pause.
function toolWorkingLabel(toolId: string | undefined): string {
  if (
    toolId === ZS_WEB_SEARCH_TOOL ||
    toolId === ZEROSIGNAL_DOCS_TOOL_NAME ||
    toolId === QUERY_TABLE_TOOL_NAME
  ) {
    return 'Reviewing results…'
  }
  if (import.meta.env.VITE_ZS_CONNECTORS === '1' && toolId && isConnectorToolName(toolId)) {
    return connectorWorkingLabel(toolId)
  }
  return 'Working…'
}

function MessageFooter({
  terminalReason,
  createdAt,
  finishedAt,
  onRegenerate,
  onFork,
  isStreaming,
  isThisStreaming,
  microUsdcCharged,
  paidOn,
  proxyCost,
  text,
  richText,
  images,
  showLastTurnMeter,
  usageTokens,
  billedTokens,
  cachedInputCount,
  contextWindow,
  outputReserve,
  onMeterCompact,
  compactionInProgress = false,
}: {
  terminalReason: TerminalReason | null
  // Seat and termination stamps: the footer's time and duration.
  createdAt: string
  finishedAt: string | undefined
  onRegenerate: (() => void) | null
  onFork: (() => void) | null
  isStreaming: boolean
  isThisStreaming: boolean
  microUsdcCharged: ChatMessage['microUsdcCharged']
  // The rail the turn paid on: its cost line adds that rail's protocol fee.
  paidOn: Rail
  proxyCost: ChatMessage['proxyCost']
  text: string
  richText: string
  images: ImageItem[]
  showLastTurnMeter: boolean
  // Context-occupancy tokens for the per-turn meter (already resolved to
  // `contextTokens ?? usageTokens` by the caller).
  usageTokens: number | null
  // Billing aggregate the receipt charged for — surfaced in the cost hover
  // so the (often larger, tool-loop) "tokens paid for" figure is accounted
  // for alongside the meter's context occupancy.
  billedTokens: number | null
  // Cached-read input tokens from the receipt — surfaced in the cost hover so
  // the payer sees how much of the prompt was billed at the discounted
  // cache-read rate. Null/0 → the clause is omitted.
  cachedInputCount: number | null
  contextWindow: number | null
  // The next send's output reserve, which sets where compaction comes.
  outputReserve: number
  // Handler for the per-turn ring's manual-compaction offer, surfaced as
  // the `Compact now` button inside the ring's explanatory popover. Null
  // when compaction is not structurally feasible (no cut, mid-stream,
  // mid-compaction) — the ring still renders and still opens its popover,
  // just without the action area.
  onMeterCompact: (() => void) | null
  // While a compaction runs, the occupancy this meter shows is about to
  // change; the in-thread "Compacting…" indicator carries the state, so the
  // meter steps aside rather than freezing a stale number.
  compactionInProgress?: boolean
}) {
  // Additive-fee posture: the headline
  // shows payer-net cost = `amount_charged + netFee`. The protocol-fee rate
  // is address-independent (the HAY discount is retired), so it's read once
  // from the contract's on-chain globals; when it hasn't returned yet (or
  // fails), the helper falls back to the operator-net headline and no receipt
  // split is shown.
  const { feeBps: protocolFeeBps } = useProtocolFeeBps(paidOn)
  const now = useTurnClock()
  // Every turn that ended gets the footer, failed and stopped ones included,
  // so Copy and Branch never disappear. A turn still streaming, or one a lock
  // or logout cut off before it recorded an end, has none.
  if (isThisStreaming || terminalReason === null) return null

  // A turn that ended any other way still shows what its settled rounds
  // charged: the user paid for them.
  const costLine =
    terminalReason === 'completed-clean' || microUsdcCharged !== null
      ? formatCostSummary({
          microUsdcCharged,
          proxyCost,
          feeBps: protocolFeeBps,
        })
      : null
  const nf = new Intl.NumberFormat('en-US')
  const showCostTooltip =
    costLine !== null &&
    (costLine.tooltip !== null || billedTokens !== null || (cachedInputCount ?? 0) > 0)

  // Context is about the conversation, not this reply, so it sits apart on the
  // right of the latest one — and only once compaction is getting close
  // enough to think about.
  const standing =
    showLastTurnMeter && !compactionInProgress && usageTokens !== null && contextWindow !== null
      ? contextMeterStanding({
          occupied: usageTokens,
          contextWindow,
          maxOutputTokens: outputReserve,
        })
      : null

  // A finish stamp that doesn't parse (the sealed blob accepts any string) is
  // no better than none: show the seat time instead of "Invalid Date".
  const shownAt =
    finishedAt !== undefined && Number.isFinite(Date.parse(finishedAt)) ? finishedAt : createdAt
  // How long a turn took is a debugging fact: shown to users it mostly
  // advertises latency they can't act on (a slower model, device or network).
  // So it rides the time's hover only under `pnpm dev`. Deliberately not
  // diagnosticsEnabled(): diagnostics are on in production, which would put
  // it in front of every user. The DEV literal also
  // drops this from production bundles.
  const durationMs = import.meta.env.DEV ? turnDurationMs(createdAt, finishedAt) : null
  const timeDetail =
    durationMs !== null
      ? `${formatTurnTimestamp(new Date(shownAt))} · took ${formatDuration(durationMs)}`
      : formatTurnTimestamp(new Date(shownAt))
  const meta: { key: string; node: React.ReactNode }[] = [
    {
      key: 'time',
      node: (
        <Tooltip>
          <TooltipTrigger asChild>
            <time
              data-testid="message-time"
              dateTime={shownAt}
              tabIndex={0}
              className="cursor-default outline-none focus-visible:text-foreground"
            >
              {formatTurnAge(new Date(shownAt), new Date(now))}
            </time>
          </TooltipTrigger>
          <TooltipContent data-testid="message-time-detail">{timeDetail}</TooltipContent>
        </Tooltip>
      ),
    },
  ]
  if (terminalReason === 'user-aborted') {
    meta.push({
      key: 'stopped',
      node: (
        <span data-testid="message-stopped" className="text-foreground">
          Stopped
        </span>
      ),
    })
  }
  if (costLine !== null) {
    meta.push({
      key: 'cost',
      node: showCostTooltip ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              data-testid="message-cost-summary"
              data-cost-tooltip="present"
              tabIndex={0}
              className="cursor-default underline decoration-dotted underline-offset-4 outline-none focus-visible:text-foreground"
            >
              {costLine.headline}
            </span>
          </TooltipTrigger>
          <TooltipContent>
            <div className="flex flex-col gap-1">
              {costLine.tooltip !== null ? (
                <div className="grid grid-cols-[auto_auto] gap-x-3 font-mono tabular-nums">
                  <span>Operator</span>
                  <span className="text-right">{costLine.tooltip.base}</span>
                  <span>Protocol</span>
                  <span className="text-right">{costLine.tooltip.fee}</span>
                  {costLine.tooltip.network !== null ? (
                    <>
                      <span>Network</span>
                      <span className="text-right">{costLine.tooltip.network}</span>
                    </>
                  ) : null}
                  <span>Total</span>
                  <span className="text-right">{costLine.tooltip.total}</span>
                </div>
              ) : null}
              {billedTokens !== null ? (
                <div data-testid="message-billed-tokens">
                  {nf.format(billedTokens)} tokens billed
                  {(cachedInputCount ?? 0) > 0 ? (
                    <span data-testid="message-cached-tokens">
                      , {nf.format(cachedInputCount as number)} of them cached at a discount
                    </span>
                  ) : null}
                </div>
              ) : (cachedInputCount ?? 0) > 0 ? (
                <div data-testid="message-cached-tokens">
                  {nf.format(cachedInputCount as number)} tokens cached at a discount
                </div>
              ) : null}
            </div>
          </TooltipContent>
        </Tooltip>
      ) : (
        <span data-testid="message-cost-summary">{costLine.headline}</span>
      ),
    })
  }

  return (
    <div
      data-testid="message-footer"
      data-terminal-reason={terminalReason}
      className="mt-3 flex min-h-7 flex-wrap items-center gap-y-1 text-xs"
    >
      <MessageActionRow
        text={text}
        richText={richText}
        images={images}
        onRegenerate={onRegenerate}
        onFork={onFork}
        isStreaming={isStreaming}
      />
      <div
        data-testid="message-meta"
        className="ml-2 flex items-center gap-1.5 text-muted-foreground tabular-nums"
      >
        {meta.map((m, i) => (
          <Fragment key={m.key}>
            {i > 0 ? <span aria-hidden="true">·</span> : null}
            {m.node}
          </Fragment>
        ))}
      </div>
      {standing?.visible && usageTokens !== null && contextWindow !== null ? (
        <div className="ml-auto pl-3">
          <PerTurnContextMeter
            actual={usageTokens}
            window={contextWindow}
            compactsOnNextSend={standing.compactsOnNextSend}
            onCompact={onMeterCompact}
          />
        </div>
      ) : null}
    </div>
  )
}

function MessageActionRow({
  text,
  richText,
  images,
  onRegenerate,
  onFork,
  isStreaming,
}: {
  text: string
  richText: string
  images: ImageItem[]
  onRegenerate: (() => void) | null
  onFork: (() => void) | null
  isStreaming: boolean
}) {
  const [copied, setCopied] = useState(false)
  const onCopy = useCallback(async () => {
    const ok = await copyMessageToClipboard({ text, richText, images })
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }
  }, [text, richText, images])
  return (
    // -ml-1.5 pulls the first glyph back onto the text edge above it.
    <div data-testid="message-action-row" className="-ml-1.5 flex items-center gap-0.5">
      {onRegenerate !== null ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={onRegenerate}
              disabled={isStreaming}
              aria-label="Regenerate reply"
              data-testid="message-regenerate"
              className="size-7 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Regenerate</TooltipContent>
        </Tooltip>
      ) : null}
      {onFork !== null ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={onFork}
              disabled={isStreaming}
              aria-label="Branch to a new chat"
              data-testid="message-fork"
              className="size-7 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              {/* rotate-90: stem on the left branching to the right, matching
                  left-to-right reading (cf. Cowork's "spin off" split arrow). */}
              <Split className="size-3.5 rotate-90" aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Branch</TooltipContent>
        </Tooltip>
      ) : null}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onCopy}
            aria-label={copied ? 'Copied' : 'Copy reply'}
            data-testid="message-copy"
            className="size-7 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {copied ? (
              <Check className="size-3.5" aria-hidden="true" />
            ) : (
              <Copy className="size-3.5" aria-hidden="true" />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{copied ? 'Copied' : 'Copy'}</TooltipContent>
      </Tooltip>
    </div>
  )
}

// A tap always opens a popover: a hover tooltip is unreachable on touch. The
// ring itself never compacts; "Compact now" in the popover does. The footer
// mounts it only once compaction is close, so `clickable` needs only a cut to
// exist; a dimmed ring means there is none.
function PerTurnContextMeter({
  actual,
  window: ctxWindow,
  compactsOnNextSend,
  onCompact,
}: {
  actual: number
  window: number
  compactsOnNextSend: boolean
  // Null = not structurally feasible (streaming / compaction in progress / no
  // cut / not the most-recent terminal turn). A callback = a cut exists.
  onCompact: (() => void) | null
}) {
  const pctRaw = ctxWindow > 0 ? (actual / ctxWindow) * 100 : 0
  const pct = Math.round(pctRaw)
  const occupancyTier = pickTier(pctRaw)
  const tier = compactsOnNextSend && occupancyTier === 'ok' ? 'warn' : occupancyTier
  const nf = new Intl.NumberFormat('en-US')
  const [open, setOpen] = useState(false)
  const r = 9
  const c = 2 * Math.PI * r
  const dash = (Math.min(pctRaw, 100) / 100) * c
  const clickable = onCompact !== null
  // Track + band share one color; the track just renders it at low alpha.
  // Idle = calm muted-gray (indicator only). Once clickable the ring takes
  // the brand accent (--zs-accent — lighter cyan in dark mode) and escalates
  // by occupancy tier: cyan → amber → red. The label never picks up the tier
  // hue: it is muted, or foreground once the next send summarizes.
  const ringColorClass = !clickable
    ? 'text-muted-foreground'
    : tier === 'ok'
      ? 'text-(--zs-accent)'
      : tier === 'warn'
        ? 'text-amber-600 dark:text-amber-400'
        : 'text-destructive'
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="per-turn-context-meter"
          data-tier={tier}
          // "clickable" here means compaction is offered inside the popover;
          // the ring itself is always tappable (the popover is the payoff).
          data-clickable={clickable ? 'true' : 'false'}
          aria-haspopup="dialog"
          aria-label={`Context usage ${pct}%.${compactsOnNextSend ? ' Summarizes on next send.' : ''} ${
            clickable ? 'Compaction available.' : 'Show details.'
          }`}
          // Reset native button chrome; no pill/border chrome. The colored
          // signal lives entirely in the ring; the label sets its own tone.
          className="inline-flex cursor-pointer items-center gap-1.5 rounded bg-transparent p-0 text-xs focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
            {/* Track — same color as the band, rendered at low alpha. */}
            <circle
              cx="12"
              cy="12"
              r={r}
              fill="none"
              stroke="currentColor"
              strokeOpacity="0.2"
              strokeWidth="2"
              className={ringColorClass}
            />
            {/* Band — the filled progress arc. */}
            <circle
              cx="12"
              cy="12"
              r={r}
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeDasharray={`${dash} ${c}`}
              transform="rotate(-90 12 12)"
              className={ringColorClass}
            />
          </svg>
          {/* Once the next send would summarize, the label says so in the
              foreground rather than as a quiet ratio — whatever the percent,
              since a large output reserve brings that point well under 80%. */}
          <span className={compactsOnNextSend ? 'text-foreground' : 'text-muted-foreground'}>
            {pct}%
            {/* A phone footer has no room for the words: the percent, the
                ring's colour and a tap for the popover carry it there. */}
            <span className="max-sm:hidden">
              {compactsOnNextSend ? ' · summarizes on next send' : ' context'}
            </span>
          </span>
        </button>
      </PopoverTrigger>
      {/* Centered over the trigger like the tooltip it replaced; Radix
          collision handling (plus the padding) shifts it inward on small
          screens while the arrow keeps tracking the trigger. */}
      <PopoverContent side="top" arrow collisionPadding={8} className="w-64 gap-2 text-xs">
        <div className="text-foreground">{pct}% of context used</div>
        <div data-testid="per-turn-context-meter-tooltip-usage" className="text-muted-foreground">
          <span className="font-mono">
            {nf.format(actual)} / {nf.format(ctxWindow)}
          </span>{' '}
          tokens
        </div>
        <p className="text-muted-foreground">
          When it fills up, earlier messages are summarized to make room.
        </p>
        {clickable ? (
          // The ONLY place the manual-compaction dispatch fires — an explicit
          // second step, so a curious tap on the ring can never compact.
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="per-turn-context-meter-compact"
            className="h-7 w-full text-xs"
            onClick={() => {
              setOpen(false)
              onCompact?.()
            }}
          >
            Compact now
          </Button>
        ) : null}
        {docsUrl('conversations') !== null ? (
          <a
            href={`${docsUrl('conversations')}#long-conversations`}
            target="_blank"
            rel="noopener noreferrer"
            className="self-start text-muted-foreground underline decoration-dotted underline-offset-4 hover:text-foreground"
          >
            Learn more
          </a>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

// Per-turn model attribution label rendered on completed assistant turns: the
// model id, plus a quiet "Unavailable" pill when the node that answered no
// longer serves it (the info popover says what that means).
function MessageModelLabel({
  model,
  unavailable,
}: {
  model: NonNullable<ChatMessage['model']>
  unavailable: boolean
}) {
  return (
    <span
      data-testid="message-model-label"
      data-model-id={model.modelId}
      data-operator-id={String(model.operatorId)}
      data-unavailable={unavailable}
      className="inline-flex min-w-0 items-center gap-1.5 text-sm font-semibold tracking-normal normal-case text-foreground"
    >
      <span className="truncate">{model.modelId}</span>
      {unavailable ? (
        <span
          data-testid="message-model-unavailable-pill"
          className="inline-flex h-4.5 shrink-0 items-center rounded-full border border-border px-1.75 text-[11px] font-normal text-muted-foreground"
        >
          Unavailable
        </span>
      ) : null}
    </span>
  )
}

// The rotating copy is for models (Qwen's reasoning mode) that buffer for
// minutes before the first item, so the wait reads as work, not a hang. Timer
// styling matches the reasoning disclosure's for a seamless handoff.
function PendingIndicator({
  createdAt,
  onDevicePhase = null,
  reserveConfirmedAt = null,
}: {
  createdAt: string
  // When set, the wait is a distinct pre-stream sub-phase — name it rather than
  // attributing it to the operator. `loading-model`/`indexing` are on-device
  // rung-2 RAG (they share one copy); `reserving` is the network-side reserve
  // ticket-mint. null keeps the normal elapsed-based rotation.
  onDevicePhase?: OnDevicePhase | null
  // Reserve-success timestamp; when set, the elapsed timer starts here instead
  // of createdAt so it measures the post-reserve wait, not the reserve latency.
  reserveConfirmedAt?: string | null
}) {
  // Re-key the elapsed timer to reserve success when it's known, else fall back
  // to submit time (createdAt). The counter is suppressed during the reserve
  // phase anyway; once reserve confirms, this restarts the timer from ~0.
  const startMs = useMemo(
    () => new Date(reserveConfirmedAt ?? createdAt).getTime(),
    [reserveConfirmedAt, createdAt],
  )
  const [elapsedSec, setElapsedSec] = useState(() =>
    Math.max(0, Math.floor((Date.now() - startMs) / 1000)),
  )
  useEffect(() => {
    const tick = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startMs) / 1000)))
    }
    tick()
    const id = window.setInterval(tick, 1000)
    return () => window.clearInterval(id)
  }, [startMs])

  const stamp = formatDuration(elapsedSec * 1000)
  // Pre-stream sub-phases pin their own copy, suppress the operator-latency
  // rotation (the 30s/60s/120s lines blame the operator — the exact
  // misattribution this fixes), and hide the mm:ss counter. Precedence:
  // on-device indexing → reserving → awaiting-first-chunk ("Thinking…").
  const indexing = onDevicePhase === 'loading-model' || onDevicePhase === 'indexing'
  const reserving = onDevicePhase === 'reserving'
  const copy = indexing
    ? 'Indexing document'
    : reserving
      ? 'Reserving capacity'
      : elapsedSec < 30
        ? 'Thinking'
        : elapsedSec < 60
          ? 'Still thinking'
          : elapsedSec < 120
            ? "Waiting for the operator's response"
            : 'Still working — the operator may be under heavy load'
  // Reserve suppresses the mm:ss counter (it's a fast round trip; a timer would
  // just re-introduce the setup-latency misattribution). Indexing keeps it (the
  // slow q8 index benefits from the reassurance). Otherwise show once past 5s.
  const showCounter = !reserving && elapsedSec >= 5
  // Leading glyph distinguishes each pre-stream sub-phase from the plain
  // "Thinking…" wait at a glance: ScanText for device-side indexing, Ticket for
  // the reserve ticket-mint. No pulse (the shimmer carries the in-flight tell).
  const Icon = indexing ? ScanText : reserving ? Ticket : undefined
  const ariaLabel = indexing
    ? 'Indexing document on-device'
    : reserving
      ? 'Reserving capacity'
      : 'Assistant is thinking'

  return (
    <ShimmerText
      Icon={Icon}
      rowClassName="min-h-6 text-sm text-muted-foreground"
      rowProps={{
        role: 'status',
        'aria-label': ariaLabel,
        'data-testid': 'assistant-pending-indicator',
      }}
      data-testid="assistant-pending-message"
      trailing={
        showCounter ? (
          <span data-testid="assistant-pending-elapsed" className="tabular-nums">
            {stamp}
          </span>
        ) : null
      }
    >
      {`${copy}…`}
    </ShimmerText>
  )
}

function pickTier(pct: number): 'ok' | 'warn' | 'danger' {
  if (pct >= 90) return 'danger'
  if (pct >= 75) return 'warn'
  return 'ok'
}

const TIER_TEXT_CLASSES: Record<'ok' | 'warn' | 'danger', string> = {
  ok: 'text-muted-foreground',
  warn: 'text-amber-700 dark:text-amber-400',
  danger: 'text-destructive',
}

const TIER_BAR_CLASSES: Record<'ok' | 'warn' | 'danger', string> = {
  ok: 'bg-foreground/70',
  warn: 'bg-amber-600 dark:bg-amber-400',
  danger: 'bg-destructive',
}

export function ContextMeter({
  projected,
  actual,
  window: ctxWindow,
}: {
  projected: number
  actual: number | null
  window: number
}) {
  const fill = Math.max(projected, actual ?? 0)
  const pctRaw = ctxWindow > 0 ? (fill / ctxWindow) * 100 : 0
  const pct = Math.round(pctRaw)
  const tier = pickTier(pctRaw)
  const nf = new Intl.NumberFormat('en-US')

  const projectedLabel = `~${nf.format(projected)} projected`
  const actualLabel = actual !== null ? `${nf.format(actual)} actual (last turn)` : null
  const left = actualLabel ? `${projectedLabel} · ${actualLabel}` : projectedLabel
  const right = `${nf.format(ctxWindow)} window (${pct}%)`

  return (
    <div
      data-testid="context-meter"
      data-tier={tier}
      className={cn('mt-1.5 max-w-130 font-mono text-xs', TIER_TEXT_CLASSES[tier])}
    >
      <div className="flex justify-between gap-2">
        <span>{left}</span>
        <span>/ {right}</span>
      </div>
      <div
        role="progressbar"
        aria-label="Context window usage"
        aria-valuemin={0}
        aria-valuemax={ctxWindow}
        aria-valuenow={fill}
        className="mt-1 h-1 overflow-hidden rounded-sm bg-muted"
      >
        <div
          data-testid="context-meter-fill"
          style={{ width: `${Math.min(pctRaw, 100)}%` }}
          className={cn(
            'h-full transition-[width] duration-100 ease-linear',
            TIER_BAR_CLASSES[tier],
          )}
        />
      </div>
    </div>
  )
}
