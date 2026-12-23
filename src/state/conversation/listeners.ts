import type {
  Dispatch,
  ListenerEffectAPI,
  UnknownAction,
  TypedStartListening,
  UnsubscribeListener,
} from '@reduxjs/toolkit'
import {
  ENDPOINT_IMAGES,
  ENDPOINT_IMAGE_EDITS,
  ENDPOINT_RESPONSES,
} from '@txnlab/zs-proto/selection'
import {
  OVERALL_DEADLINE_MS,
  sweepDelayMs,
  wait as transientWait,
} from '@txnlab/zs-proto/transient'
import { runZsStream, type VerifiedReceiptValues } from '../../stream/pipeline.ts'
import { getTemperature, getTopP } from '../../stream/text-generation-params.ts'
import { runImageGeneration } from '../../stream/image-client.ts'
import { runImageEdit } from '../../stream/image-edit-client.ts'
import { findError, StreamIdleTimeoutError } from '@txnlab/zerosignal'
import {
  ZsServerError,
  backgroundInterruptionPayload,
  toErrorPayload,
  type ErrorPayload,
} from '../../stream/error-catalog.ts'
import { brokeInBackground } from '../../lib/page-background.ts'
import {
  annotationAdded,
  assistantMessageModelAttributed,
  assistantOnDevicePhaseChanged,
  assistantReserveConfirmed,
  assistantMessageRegenerated,
  assistantMessageStarted,
  assistantNoticeApplied,
  assistantTurnRetried,
  userMessageEdited,
  zsToolCallStatusChanged,
  zsImageProgress,
  zsImagePartial,
  imageRouteProgress,
  imageRoutePartial,
  imageEditFromLightboxRequested,
  viewerEditHeldToAttested,
  messageReceiptApplied,
  outputItemClosed,
  outputItemOpened,
  reasoningDeltaAppended,
  conversationSelectors,
  selectMessagesForConversation,
  sessionCleared,
  settlementWindowAbandoned,
  streamAbortRequested,
  streamErrored,
  manualCompactionRequested,
  conversationTitleGenerated,
  connectorCallSeated,
  toolCallTimed,
  connectorCallDecided,
  conversationConnectorTrusted,
  streamTerminated,
  textDeltaAppended,
  ticketSettleConfirmed,
  settlementWindowOpened,
  tokenUsageReported,
  toolCallArgumentsAppended,
  toolCallOutputRecorded,
  userMessageSubmitted,
  type MessageModelAttribution,
  type TerminalReason,
} from './slice.ts'
import {
  buildConversationContextSystem,
  deriveHeuristicTitle,
  extractTextContent,
  extractTitleSentinel,
  findImageItem,
  imageInputDeclaredSupported,
  messagesToWireInput,
  normalizeGeneratedTitle,
  todayUtcIso,
  type DocumentItem,
  type ImageMime,
} from './response-item.ts'
import {
  getActiveOperatorBinding,
  resolveEditRerun,
  type ActiveOperatorBinding,
} from '../../operators/active-binding.ts'
import { getRail, type Rail } from '../../rail/rail.ts'
import {
  ZEROSIGNAL_PLATFORM_SECTION,
  ZEROSIGNAL_PLATFORM_SECTION_WITH_DOCS,
  renderActiveModelSection,
} from './platform-context.ts'
import { getGlobalUserPromptSync } from '../user-prompt/store.ts'
import { getPlatformLayerEnabled } from '../../stream/platform-layer-toggle.ts'
import { getDocsToolEnabled } from '../../stream/docs-tool-toggle.ts'
import { classifyPlatformQuestion } from '../../docs-corpus/platform-question.ts'
import { getActiveCredentialId } from '../../auth/active-credential.ts'
import {
  bindingProducesImageEdit,
  getAutoModeMirror,
  isTextRoute,
} from '../../operators/auto-mode-binding.ts'
import {
  attestedServingFunding,
  resolveDispatchCandidates,
  selectedSignerUnderfunded,
} from '../../operators/dispatch-candidates.ts'
import { isPrivacyEnabled } from '../../operators/privacy-config.ts'
import { servesImageEdit, servesImageGen } from '../../stream/operator-details.ts'
import {
  effectiveRequireTee,
  getRequireTee,
  REQUIRE_TEE_SETTING_LABEL,
  ROUTING_SETTINGS_LABEL,
} from '../../operators/routing-prefs.ts'
import { idToNumber } from '../../operators/selection-adapter.ts'
import { recordTargetOutcome } from '../../operators/target-backoff.ts'
import {
  classifyDispatchFailure,
  extractErrorCode,
  isEphemeralGap,
  shouldResweepDispatch,
} from './dispatch-failure.ts'
import { messagesRanConnectors, messagesUseConnectors } from '../../connectors/connector-name.ts'
import { diagnosticsStore } from '../../diagnostics/store.ts'
import { diagnosticsEnabled } from '../../diagnostics/enabled.ts'
import { recordJournalEvent } from '../../diagnostics/journal.ts'
import { recordDocumentContextFit } from '../../diagnostics/document-context-fit.ts'
import { createDiagnosticId } from '../../diagnostics/report-store.ts'
import type { ConversationState } from '../../router/types.ts'
import type { Route } from '../../router/config/routes.ts'
import { decideContextAction, projectContextUsage } from '../../chat/context-window.ts'
import { putSourceIcons } from '../../chat/favicon-store.ts'
import {
  K_TURNS_KEPT_INTACT,
  K_TURNS_KEPT_INTACT_MANUAL,
  runCompaction,
} from '../../chat/compaction.ts'
import { deriveMaxOutputTokens, StreamEndpointConfigUnavailableError } from '../../stream/config.ts'
import { isMobileWebKit } from '../../lib/is-mobile-webkit.ts'

export type RunStreamFn = typeof runZsStream
export type RunImageGenFn = typeof runImageGeneration
export type RunImageEditFn = typeof runImageEdit

// A seed image for an edit turn — the minimal shape the edit client needs.
interface SeedImage {
  dataUrl: string
  mime: ImageMime
}

// Surfaced when an edit turn has no seed image anywhere in the conversation.
// This fault is conversation-level (identical on every operator), so it's
// raised in two places that must stay in sync: hoisted ahead of the failover
// loop in `startAssistantTurn`, and as the `terminal` outcome inside
// `runImageTurn` (the lightbox call site's safety net).
const NO_SEED_IMAGE_MESSAGE = 'this model only edits images — attach an image or generate one first'

// Why an image-viewer edit can't run again. The chat stops offering it by then
// (`canRerun` in chat-view), so these answer a click that raced the catalog.
const EDITED_IMAGE_GONE_MESSAGE =
  'The image this edits is no longer in this chat, so nothing was sent.'
// Names the settings because attested-only can be what leaves nothing.
const NO_EDIT_MODEL_MESSAGE =
  'No model your settings allow can edit images right now, so nothing was sent.'

// Synthetic `incompleteReason` for a clean-but-empty reasoning-only turn (see
// the `onEmptyCompletion` handler). Reuses the message's `incompleteReason`
// footer-notice channel; message-view's `incompleteNoticeCopy` maps this value
// to its own "stopped after reasoning" copy.
const REASONING_ONLY_REASON = 'reasoning-only'

// Returned, not dispatched, so the candidate loop decides retry or surface.
// 'terminal' is a request-shape fault every peer would repeat (an edit-only
// model with no seed image), so it never fails over.
type ImageTurnOutcome =
  // servedBy: the node the SDK reserved with, when it got that far.
  | { kind: 'ok'; servedBy?: { operatorId: number; nodeId: number } }
  | { kind: 'error'; error: unknown }
  | { kind: 'terminal'; error: Error }

// Output-modality check shared between `startAssistantTurn` and any
// caller (e.g. a composer-side affordance). Empty array means "no
// modality info on the wire" — treated as text-only, matching how text-
// only operators advertised before image generation shipped.
function bindingProducesImage(outputModalities: string[] | undefined | null): boolean {
  if (!outputModalities) return false
  for (const m of outputModalities) {
    if (m.toLowerCase() === 'image') return true
  }
  return false
}

// The refusal spoken when routing leaves NO candidate, named by the gate that
// emptied the list. Two can: "attested nodes only", and the signer-funding
// floor (the selection's signer can't cover network fees and no funded peer
// serves the model); every other empty resolve falls back to the selection.
// Under attested-only the two can combine, so the copy is decided by what the
// attested set actually looks like, not by the selection alone: the attested
// peers may all be broke while the selection is merely unattested, and "no
// attested node serves this" is false then.
function noDispatchTargetError(
  binding: ActiveOperatorBinding | null,
  what: 'turn' | 'image request',
): StreamEndpointConfigUnavailableError {
  if (effectiveRequireTee(binding)) {
    // Name the constraint the user can actually act on. Two sources reach this
    // branch now, and each has a different remedy: the global toggle is in
    // Settings, the per-selection pin is undone by picking the model's unbadged
    // picker row. Naming Settings for a pinned selection sends the user to a
    // switch that is already off — a refusal that misdescribes its own cause.
    // The preference is named when both hold, since turning it off is the change
    // that widens the whole list.
    const why = getRequireTee()
      ? `"${REQUIRE_TEE_SETTING_LABEL}" is on in Settings → ${ROUTING_SETTINGS_LABEL}`
      : 'this model is pinned to attested nodes (pick its unbadged row to unpin)'
    const attested = binding === null ? 'none' : attestedServingFunding(binding.modelId)
    if (attested === 'all-underfunded') {
      return new StreamEndpointConfigUnavailableError(
        'No attested node serving this model currently has enough ALGO to pay network fees. ' +
          `Because ${why}, this ${what} was not sent. Try again later.`,
      )
    }
    if (attested === 'some-funded') {
      return new StreamEndpointConfigUnavailableError(
        `No attested node serving this model can take this ${what} right now. Because ${why}, ` +
          'it was not sent. Try again later.',
      )
    }
    return new StreamEndpointConfigUnavailableError(
      `No attested node currently serves this model. Because ${why}, this ${what} was not sent.`,
    )
  }
  return new StreamEndpointConfigUnavailableError(
    "This model's node doesn't currently have enough ALGO to pay network fees, and no " +
      `other node serving it can take this ${what}, so it was not sent. Try again later ` +
      'or pick another model.',
  )
}

// Browsers surface fetch failures with engine-specific message phrases —
// `Failed to fetch` (Chromium), `NetworkError` / `network error` (Firefox
// & Chromium body-read failures from ERR_INCOMPLETE_CHUNKED_ENCODING and
// friends), `Load failed` (Safari), `Network request failed` (RN). Class
// varies by surface (TypeError for the initial fetch, plain Error for
// some body-read paths and SDK-wrapped propagations) so match on message
// alone — the phrases are engine-runtime specific enough that a stray
// programming error won't collide with them.
const NETWORK_ERROR_MESSAGE = /failed to fetch|network ?error|load failed|network request failed/i

function isNetworkError(err: unknown): boolean {
  return (
    err instanceof Error &&
    typeof err.message === 'string' &&
    NETWORK_ERROR_MESSAGE.test(err.message)
  )
}

const SDK_LINK_BREAKS: ReadonlySet<string> = new Set([
  'upstream_unreachable',
  'read_upstream',
  'stream_interrupted',
  // The relay brought back nothing that shows it came from the node, so the
  // model may have answered fine: the link failed, not the model.
  'unverified_response',
])

// A frame that fails to open ends an SDK turn as stream_interrupted, as in Go,
// so it reads as a broken link; 'aead-failed' stays for turns recorded before.
export function mapErrorToReason(err: unknown): TerminalReason {
  // A turn the SDK ran: its idle watchdog's timeout, or the link breaking. A
  // node's own refusal is also kind interrupted, and reads as the node's.
  if (findError(err, StreamIdleTimeoutError)) return 'timed-out'
  if (err instanceof ZsServerError && err.zs && SDK_LINK_BREAKS.has(err.zs.code)) {
    return 'transport-broken'
  }
  // A fetch the client made outside the SDK failing outright, possibly wrapped.
  if (isNetworkError(err)) return 'transport-broken'
  if (err instanceof Error && isNetworkError(err.cause)) return 'transport-broken'

  return 'upstream-errored'
}

// What a failed turn tells the user. A link break while the page was in the
// background is the phone closing a suspended browser's connection, and gets
// copy that says so; an idle timeout counts, since timers a suspended page
// held fire on its return. Any other failure, including a node's refusal that
// happened to land then, keeps its own copy. So does an unverified reply: a
// suspended page doesn't change what a relay sends.
export function failurePayload(
  err: unknown,
  reason: TerminalReason,
  turnStartedAt: number,
): ErrorPayload {
  if (
    (reason === 'transport-broken' || reason === 'timed-out') &&
    extractErrorCode(err) !== 'unverified_response' &&
    brokeInBackground(turnStartedAt)
  ) {
    return backgroundInterruptionPayload()
  }
  return toErrorPayload(err)
}

// Test-only override for the outer-sweep backoff, so an integration test can
// exercise the re-walk mechanism without the real 4s/12s/30s waits. null (always,
// in production) uses the shared schedule. Mirrors the proxy's fastSweeps seam.
let testSweepDelayMs: number | null = null
export function __setDispatchSweepDelayForTests(ms: number | null): void {
  testSweepDelayMs = ms
}
function dispatchSweepDelayMs(nextSweep: number): number {
  return testSweepDelayMs ?? sweepDelayMs(nextSweep)
}

// A keyless last candidate is most likely mid-restart: a node drops its
// in-memory key on shutdown and mints a new one before serving again. ~3.6s
// covers a quick restart; anything longer surfaces as the outage it is.
export const EPHEMERAL_GAP_RETRIES = 3
export const EPHEMERAL_GAP_DELAY_MS = 1200

// Promise-based sleep that resolves early if the turn is aborted mid-wait, so a
// user Stop during a backoff tears down immediately instead of blocking on the
// timer. Never rejects — the caller re-checks `signal.aborted` after it
// resolves.
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

interface MinimalState {
  conversation: Parameters<typeof selectMessagesForConversation>[0]['conversation']
}

// Latest user-turn text in the active conversation. Image-generation
// turns are non-conversational (the upstream model can't see prior
// image bytes or assistant history), so we forward only the most-recent
// user message's text — matching ui/'s buildImagesRequest behaviour.
// Returns the empty string when no user turn precedes the just-seated
// assistant slot, which the image client will surface as a 400 from the
// upstream provider.
function latestUserPromptText<S extends MinimalState>(
  api: ListenerEffectAPI<S, Dispatch<UnknownAction>>,
  conversationId: string,
): string {
  const state = api.getState() as Parameters<typeof selectMessagesForConversation>[0]
  const all = selectMessagesForConversation(state, conversationId)
  for (let i = all.length - 1; i >= 0; i--) {
    const m = all[i]
    if (m.role === 'user' && !m.compactedOut) {
      return extractTextContent(m.items)
    }
  }
  return ''
}

// First image in the latest non-compacted user message — the seed for an
// "edit this attachment" turn. `null` when the latest user turn carries no
// image (the listener then either generates, or falls back to the most-
// recent conversation image for edit-only models).
function latestUserImage<S extends MinimalState>(
  api: ListenerEffectAPI<S, Dispatch<UnknownAction>>,
  conversationId: string,
): SeedImage | null {
  const state = api.getState() as Parameters<typeof selectMessagesForConversation>[0]
  const all = selectMessagesForConversation(state, conversationId)
  for (let i = all.length - 1; i >= 0; i--) {
    const m = all[i]
    if (m.role !== 'user' || m.compactedOut) continue
    for (const it of m.items) {
      if (it.type === 'image') return { dataUrl: it.dataUrl, mime: it.mime }
    }
    return null
  }
  return null
}

// Most-recent image anywhere in the conversation (assistant-generated or a
// prior user attachment), scanning messages and items newest-first. The
// implicit seed for edit-only models when the current turn carries no
// attachment ("generate → now make it red"). Mirrors ui/'s mostRecentImage.
function mostRecentImage<S extends MinimalState>(
  api: ListenerEffectAPI<S, Dispatch<UnknownAction>>,
  conversationId: string,
): SeedImage | null {
  const state = api.getState() as Parameters<typeof selectMessagesForConversation>[0]
  const all = selectMessagesForConversation(state, conversationId)
  for (let i = all.length - 1; i >= 0; i--) {
    const m = all[i]
    if (m.compactedOut) continue
    for (let p = m.items.length - 1; p >= 0; p--) {
      const it = m.items[p]
      if (it.type === 'image') return { dataUrl: it.dataUrl, mime: it.mime }
    }
  }
  return null
}

// Image-output sibling of the streaming pipeline. Runs one generation or edit
// request through the SDK, dispatches each returned image as an `ImageItem`
// with `source: 'generated'`, and hands the outcome to the dispatch loop, which
// owns the terminal action. Errors map through the same `toErrorPayload` /
// reason classifier as the text path so banner / inline copy stay consistent.
async function runImageTurn<S extends MinimalState, D extends Dispatch<UnknownAction>>(args: {
  api: ListenerEffectAPI<S, D>
  assistantId: string
  conversationId: string
  binding: NonNullable<ReturnType<typeof getActiveOperatorBinding>>
  /** An edit's seed image; absent for a generation. */
  edit?: { seed: SeedImage | null }
  requireTee: boolean
  controller: AbortController
  runImageGen: RunImageGenFn
  runImageEditFn: RunImageEditFn
  onPaymentCommitted: () => void
  terminalAlreadyDispatched: () => boolean
}): Promise<ImageTurnOutcome> {
  const {
    api,
    assistantId,
    conversationId,
    binding,
    edit,
    requireTee,
    controller,
    runImageGen,
    runImageEditFn,
    onPaymentCommitted,
    terminalAlreadyDispatched,
  } = args
  const prompt = latestUserPromptText(api, conversationId)
  // Eligibility is the price-independent serves signal (a deliberately-free
  // route advertises a 0 rate, so it can't be read off the rate). A miss is
  // this operator's probe gap, so fail over to a peer that published it (the
  // candidate loop pre-filters to capable peers, so this is a rare race).
  // Nothing has been sent, so it can't double-charge.
  if (edit ? !servesImageEdit(binding) : !servesImageGen(binding)) {
    return {
      kind: 'error',
      error: new Error(
        `image model ${binding.modelId} does not serve ${edit ? 'image edits' : 'image generation'} on this operator`,
      ),
    }
  }
  if (edit && !edit.seed) {
    // Conversation-level: the seed comes from the chat (attachment / most-
    // recent image), identical for every operator — retrying a peer can't
    // help, so this is terminal, not a failover.
    return { kind: 'terminal', error: new Error(NO_SEED_IMAGE_MESSAGE) }
  }
  const surface = edit ? 'image-edit' : 'image-generation'
  // The rail the image Client pays on, read once: the node it reserves with
  // is that rail's.
  const rail = getRail()
  let servedBy: { operatorId: number; nodeId: number } | undefined
  // Tester-diagnostics capture,
  // parallel to the text path's in pipeline.ts. Shape-only: the synthetic
  // events never carry the seed or result `b64_json` bytes (the redactor
  // doesn't know about data URLs and a single PNG would blow the 20-record
  // buffer).
  const diagnosticId = diagnosticsEnabled() ? createDiagnosticId() : null
  if (diagnosticId) {
    diagnosticsStore.enqueue({
      id: diagnosticId,
      capturedAt: Date.now(),
      conversationId,
      request: { model: binding.modelId, prompt, n: 1 },
      responseEvents: [],
      terminalState: null,
    })
    recordJournalEvent({
      category: 'request',
      type: 'request:start',
      conversationId,
      payload: { diagnosticId, model: binding.modelId, surface },
    })
  }
  const common = {
    model: binding.modelId,
    prompt,
    requireTee,
    signal: controller.signal,
    // The node the SDK reserved with answers the message. A generation is
    // pinned to this candidate; an edit's multipart body can't carry the pin,
    // so the SDK may pick a peer.
    onReserved: (target: { operatorId: number; nodeId: number }) => {
      servedBy = target
      api.dispatch(
        assistantMessageModelAttributed({
          messageId: assistantId,
          model: {
            operatorId: BigInt(target.operatorId),
            nodeId: BigInt(target.nodeId),
            modelId: binding.modelId,
            rail,
          },
        }) as unknown as UnknownAction,
      )
    },
    onPaymentCommitted,
    onReceipt: (values: VerifiedReceiptValues) =>
      api.dispatch(
        messageReceiptApplied({
          messageId: assistantId,
          ticketId: values.ticketId,
          microUsdcCharged: values.microUsdcCharged,
          cachedInputCount: values.cachedInputTokens,
          billedTokens: values.actualInputTokens + values.actualOutputTokens,
        }) as unknown as UnknownAction,
      ),
    // As on the text path: the SDK journals and reconciles the ticket, so
    // these only freeze the displayed balance until the settle is submitted.
    onTicketPaid: (ticketId: string) =>
      api.dispatch(settlementWindowOpened({ ticketId }) as unknown as UnknownAction),
    onRoundEnded: (ticketId: string) => settlementRoundEnded(ticketId, api.dispatch),
    onSettleSubmitted: ({ ticketId, txId }: { ticketId: string; txId: string }) =>
      api.dispatch(
        ticketSettleConfirmed({
          conversationId,
          messageId: assistantId,
          ticketId,
          txid: txId,
        }) as unknown as UnknownAction,
      ),
    onImageProgress: ({ value, max }: { value: number; max: number }) =>
      api.dispatch(imageRouteProgress({ conversationId, value, max }) as unknown as UnknownAction),
    onImagePartial: ({ b64, mime }: { b64: string; mime?: string }) =>
      api.dispatch(
        imageRoutePartial({
          conversationId,
          dataUrl: `data:${mime ?? 'image/jpeg'};base64,${b64}`,
        }) as unknown as UnknownAction,
      ),
  }
  try {
    const result = edit?.seed
      ? await runImageEditFn({
          ...common,
          seedDataUrl: edit.seed.dataUrl,
          seedMime: edit.seed.mime,
          // Over every message, compacted ones included, as on the text path.
          connectorTainted: messagesUseConnectors(
            selectMessagesForConversation(
              api.getState() as Parameters<typeof selectMessagesForConversation>[0],
              conversationId,
            ),
          ),
        })
      : await runImageGen({
          ...common,
          node: `${idToNumber(binding.operatorId)}:${idToNumber(binding.nodeId)}`,
        })
    if (terminalAlreadyDispatched()) return { kind: 'ok' }
    for (const img of result.images) {
      api.dispatch(
        outputItemOpened({
          messageId: assistantId,
          item: {
            type: 'image',
            id: crypto.randomUUID(),
            mime: img.mime,
            dataUrl: img.dataUrl,
            source: 'generated',
          },
        }) as unknown as UnknownAction,
      )
    }
    if (diagnosticId) {
      diagnosticsStore.update(diagnosticId, (r) => {
        r.responseEvents.push({
          type: `${surface}.buffered-response`,
          imageCount: result.images.length,
          mimes: result.images.map((img) => img.mime),
        })
        r.terminalState = { reason: 'completed-clean', timestamp: Date.now() }
      })
    }
    return { kind: 'ok', servedBy }
  } catch (err) {
    if (diagnosticId) {
      const aborted = controller.signal.aborted
      const message = err instanceof Error ? err.message : String(err)
      diagnosticsStore.update(diagnosticId, (r) => {
        r.terminalState = {
          reason: aborted ? 'user-aborted' : `error: ${message}`,
          timestamp: Date.now(),
        }
      })
    }
    // Aborted mid-flight: the abort fork already dispatched the terminal —
    // return a benign outcome (the loop's post-await terminalDispatched check
    // breaks before inspecting it). Otherwise hand the error to the loop.
    if (terminalAlreadyDispatched()) return { kind: 'ok' }
    return { kind: 'error', error: err }
  }
}

// Drives the streaming pipeline for a freshly-seated empty assistant slot:
// dispatches `assistantMessageStarted`, captures the abort task, runs the
// stream, and routes per-event dispatches back into the slice. Shared
// between `userMessageSubmitted` (new turn) and `assistantMessageRegenerated`
// (replace the most-recent assistant slot in place) — the only difference
// between the two callers is which timestamp acts as the createdAt floor
// for the new assistant message.
async function startAssistantTurn<S extends MinimalState, D extends Dispatch<UnknownAction>>(
  api: ListenerEffectAPI<S, D>,
  conversationId: string,
  afterCreatedAt: string | undefined,
  runStream: RunStreamFn,
  runImageGen: RunImageGenFn = runImageGeneration,
  runImageEditFn: RunImageEditFn = runImageEdit,
  /** Auto-mode binding override. When supplied, the
   *  router's resolved (operator, model) replaces the persisted-pair
   *  binding for this turn only — the warm-session pair is preserved so
   *  the manual-override fallback stays one click away. */
  bindingOverride?: ActiveOperatorBinding | null,
  /** When supplied, the caller has already dispatched
   *  `assistantMessageStarted` for this turn (auto-mode does so early
   *  with `model: null` so the pending indicator shows while routing
   *  resolves). The model attribution is patched in via
   *  `assistantMessageModelAttributed` once the binding is known. */
  preDispatchedAssistantId?: string,
  /** The auto-mode classifier's chosen route for this turn, when auto
   *  mode resolved one. The image-dispatch tree honours route intent
   *  (new-image vs edit) over capability-based heuristics — without it,
   *  a dual-capable binding would always be classified by the
   *  attachment-present rule, ignoring the classifier's judgement. */
  autoModeRoute?: Route,
): Promise<void> {
  const assistantId = preDispatchedAssistantId ?? crypto.randomUUID()
  // Capture the active selection at submit time, not at receipt
  // time: it "captures the selection-as-the-user-meant-it
  // even if the catalog mutates between submit and stream-
  // completion." `null` here yields a `model: null` field on the
  // assistant message, which the renderer omits the per-turn
  // label for (matches the pre-amendment legacy-message shape).
  const binding = bindingOverride ?? getActiveOperatorBinding()
  // The rail this turn pays on, which every attribution of it carries.
  const rail = getRail()
  const model: (MessageModelAttribution & { rail: Rail }) | null = binding
    ? {
        operatorId: binding.operatorId,
        nodeId: binding.nodeId,
        modelId: binding.modelId,
        rail,
      }
    : null
  if (preDispatchedAssistantId === undefined) {
    api.dispatch(
      assistantMessageStarted({
        id: assistantId,
        conversationId,
        afterCreatedAt,
        model,
      }) as unknown as UnknownAction,
    )
  } else if (model !== null) {
    // Patch the model attribution onto the pre-dispatched assistant
    // message now that routing has resolved.
    api.dispatch(
      assistantMessageModelAttributed({
        messageId: assistantId,
        model,
      }) as unknown as UnknownAction,
    )
  }

  const turnStartedAt = Date.now()
  const controller = new AbortController()
  let terminalDispatched = false

  const abortTask = api.fork(async (forkApi) => {
    // Filter abort actions by the in-flight assistant id so a Stop in
    // conversation A doesn't tear down conversation B's stream.
    const result = await forkApi.pause(
      api.take(
        (a): a is ReturnType<typeof streamAbortRequested> =>
          streamAbortRequested.match(a) && a.payload.assistantMessageId === assistantId,
      ),
    )
    if (result !== null && !controller.signal.aborted) {
      controller.abort()
      api.dispatch(
        streamTerminated({
          messageId: assistantId,
          reason: 'user-aborted',
        }) as unknown as UnknownAction,
      )
      terminalDispatched = true
    }
  })

  // In auto mode the classifier's edit-or-generate route wins: it sees edit
  // phrasing about an earlier image, which the binding can't. Manually, an
  // image attached this turn is edited, else we generate, and an edit-only
  // model seeds from the conversation's latest image.
  if (binding && bindingProducesImage(binding.outputModalities)) {
    const canEdit = bindingProducesImageEdit(
      binding.outputModalities,
      binding.imageEditRateMicroUsdc,
      binding.servesImageEdit,
    )
    const canGen = servesImageGen(binding)
    const attached = latestUserImage(api, conversationId)
    const failCapabilityMismatch = (message: string) => {
      recordJournalEvent({
        category: 'router',
        type: 'router:catalog-miss',
        conversationId,
        payload: {
          route: autoModeRoute ?? null,
          path: 'capability-mismatch',
          modelId: binding.modelId,
        },
      })
      api.dispatch(
        streamTerminated({
          messageId: assistantId,
          reason: 'upstream-errored',
        }) as unknown as UnknownAction,
      )
      api.dispatch(streamErrored(toErrorPayload(new Error(message))) as unknown as UnknownAction)
      terminalDispatched = true
    }
    // Resolve the operation (gen vs edit) + seed ONCE from the selected
    // binding, using the same routing precedence as before. This decision is
    // then FIXED across every failover candidate: resolveDispatchCandidates
    // returns same-model peers, which advertise the same gen/edit modality by
    // construction, so re-deriving per candidate could switch gen↔edit
    // mid-failover (a correctness regression). Each candidate's own factor is
    // read inside the turn function purely for reserve sizing. `null` operation
    // ⇒ failCapabilityMismatch already dispatched the terminal; skip the loop.
    let operation: 'gen' | 'edit' | null = null
    let seed: SeedImage | null = null
    if (autoModeRoute === 'image-generation-edit') {
      // Classifier picked edit. Honour that even when no attachment is
      // staged — the conversation may already carry an image the user
      // wants edited ("make the sky in the last image more dramatic").
      // If the resolved binding cannot edit (env-var pinning misconfig
      // or catalog churn between resolve and dispatch), fail closed and
      // journal the gap instead of silently falling back to generation.
      if (!canEdit) {
        failCapabilityMismatch(
          `auto mode picked the image-edit route but the resolved model ` +
            `${binding.modelId} cannot edit images`,
        )
      } else {
        operation = 'edit'
        seed = attached ?? mostRecentImage(api, conversationId)
      }
    } else if (autoModeRoute === 'image-generation-new') {
      if (!canGen) {
        failCapabilityMismatch(
          `auto mode picked the image-generation route but the resolved ` +
            `model ${binding.modelId} cannot generate images`,
        )
      } else {
        operation = 'gen'
      }
    } else if (canEdit && attached) {
      operation = 'edit'
      seed = attached
    } else if (canGen) {
      operation = 'gen'
    } else if (canEdit) {
      operation = 'edit'
      seed = mostRecentImage(api, conversationId)
    } else {
      // Image-output model that serves neither route — run the generation
      // path so its per-operator miss surfaces the fail-closed "does not serve
      // image generation" error (existing behaviour).
      operation = 'gen'
    }

    // An edit with no seed image fails on every operator, so it surfaces
    // before the loop, in this tick.
    if (operation === 'edit' && seed === null) {
      api.dispatch(
        streamTerminated({
          messageId: assistantId,
          reason: 'upstream-errored',
        }) as unknown as UnknownAction,
      )
      api.dispatch(
        streamErrored(toErrorPayload(new Error(NO_SEED_IMAGE_MESSAGE))) as unknown as UnknownAction,
      )
      terminalDispatched = true
    }

    if (operation !== null && !terminalDispatched) {
      const endpoint = operation === 'edit' ? ENDPOINT_IMAGE_EDITS : ENDPOINT_IMAGES
      // Same failover rule as the text path: retry only before payment
      // committed, so it can never double-charge. Re-resolvable so the outer sweep (below) picks up recovered nodes and
      // re-demotes backed-off ones each pass — see the text loop for the rationale.
      const buildImageCandidates = (): ActiveOperatorBinding[] => {
        const failoverCandidates = resolveDispatchCandidates(binding, endpoint, autoModeRoute)
        // `>= 1`, not `> 1`, and the difference is the gate. `> 1`
        // discarded a resolved list of exactly ONE candidate and used the
        // raw selection instead — so under "attested nodes only", a
        // selection that is unattested while a PEER is attested still sent
        // the prompt to the selection. And an empty list (the gate's
        // routine answer) fell through to the same place. This mirrors what
        // buildAttempts does for text; the two had drifted.
        if (failoverCandidates.length >= 1) return failoverCandidates
        return effectiveRequireTee(binding) || selectedSignerUnderfunded(binding) ? [] : [binding]
      }
      let candidates = buildImageCandidates()
      let lastErr: unknown = null

      // Same shape as the text loop: an empty list falls straight through
      // `i < candidates.length` and leaves the turn hanging, so the refusal
      // has to be spoken.
      if (candidates.length === 0) {
        const err = noDispatchTargetError(binding, 'image request')
        api.dispatch(
          streamTerminated({
            messageId: assistantId,
            reason: mapErrorToReason(err),
          }) as unknown as UnknownAction,
        )
        api.dispatch(streamErrored(toErrorPayload(err)) as unknown as UnknownAction)
        return
      }

      // Outer-sweep state (see the text loop): re-walk the whole candidate list on
      // the shared backoff when a pass fails with only transient weather.
      let sweep = 0
      const sweepDeadlineMs = Date.now() + OVERALL_DEADLINE_MS
      let sweepAnyTransient = false
      let sweepHadRefusal = false
      // Longest Retry-After any transient failure asked for (see the text loop).
      let sweepHintMs = 0
      // The first size refusal, surfaced once nothing could serve (see the text loop).
      let sizeRefusal: unknown = null
      // Retries spent on a node mid-restart (see EPHEMERAL_GAP_RETRIES).
      let ephemeralGapRetries = 0

      for (let i = 0; i < candidates.length; i++) {
        if (terminalDispatched) break
        const candidate = candidates[i]
        let isLast = i === candidates.length - 1
        let paymentCommitted = false
        const onPaymentCommitted = () => {
          paymentCommitted = true
        }
        const outcome = await runImageTurn({
          api,
          assistantId,
          conversationId,
          binding: candidate,
          ...(operation === 'edit' ? { edit: { seed } } : {}),
          requireTee: effectiveRequireTee(binding) || effectiveRequireTee(candidate),
          controller,
          runImageGen,
          runImageEditFn,
          onPaymentCommitted,
          terminalAlreadyDispatched: () => terminalDispatched,
        })

        if (terminalDispatched) break // user aborted mid-attempt
        if (outcome.kind === 'ok') {
          api.dispatch(
            streamTerminated({
              messageId: assistantId,
              reason: 'completed-clean',
            }) as unknown as UnknownAction,
          )
          terminalDispatched = true
          // The node that served the image turn → clear any backoff (see the
          // text path). An edit's is the SDK's pick, which may be a peer.
          const served = outcome.servedBy ?? {
            operatorId: idToNumber(candidate.operatorId),
            nodeId: idToNumber(candidate.nodeId),
          }
          recordTargetOutcome(served.operatorId, served.nodeId, true)
          break
        }
        if (outcome.kind === 'terminal') {
          api.dispatch(
            streamTerminated({
              messageId: assistantId,
              reason: 'upstream-errored',
            }) as unknown as UnknownAction,
          )
          api.dispatch(streamErrored(toErrorPayload(outcome.error)) as unknown as UnknownAction)
          terminalDispatched = true
          break
        }
        // outcome.kind === 'error'
        lastErr = outcome.error
        if (terminalDispatched) break
        // An edit isn't pinned, so the connector rule has judged every node
        // serving this model id, and another candidate for it would only ask
        // them again. A candidate with another id (Auto's next model, or
        // another spelling of this one) has nodes it hasn't asked about.
        if (
          import.meta.env.VITE_ZS_CONNECTORS === '1' &&
          lastErr instanceof ZsServerError &&
          (lastErr.code === 'connector_attested_required' ||
            lastErr.code === 'connector_attestation_pending')
        ) {
          candidates = candidates.filter((c, j) => j <= i || c.modelId !== candidate.modelId)
          isLast = i === candidates.length - 1
        }
        // A node mid-restart (see EPHEMERAL_GAP_RETRIES), the text loop's rule.
        if (
          isLast &&
          !paymentCommitted &&
          isEphemeralGap(lastErr) &&
          ephemeralGapRetries < EPHEMERAL_GAP_RETRIES
        ) {
          ephemeralGapRetries++
          await abortableDelay(EPHEMERAL_GAP_DELAY_MS, controller.signal)
          if (terminalDispatched) break
          i--
          continue
        }
        const failure = classifyDispatchFailure(lastErr, isPrivacyEnabled())
        // Vote on this candidate's failure class for the outer-sweep decision
        // below (see the text path): transient weather vs a considered refusal.
        if (!paymentCommitted) {
          if (failure.transient) {
            sweepAnyTransient = true
            sweepHintMs = Math.max(sweepHintMs, failure.hintMs)
          } else sweepHadRefusal = true
          if (failure.sizeRefused) sizeRefusal ??= lastErr
        }
        // Per-target backoff (see the text path): record a pre-payment strike so
        // this node is demoted on later turns. The 'terminal' branch above is
        // request-shape, not the node's fault.
        if (!paymentCommitted && failure.strike) {
          recordTargetOutcome(idToNumber(candidate.operatorId), idToNumber(candidate.nodeId), false)
        }
        if (!paymentCommitted && !isLast && !failure.terminal) {
          console.debug('[zs/failover] retrying next operator (image)', {
            fromOperatorId: String(candidate.operatorId),
            code: extractErrorCode(lastErr),
          })
          continue
        }
        // Outer sweep (see the text path): re-walk the re-resolved list on the
        // shared backoff when the whole pass was pure transient weather.
        if (
          isLast &&
          shouldResweepDispatch({
            paymentCommitted,
            terminalDispatched,
            anyTransient: sweepAnyTransient,
            hadRefusal: sweepHadRefusal,
            nextSweep: sweep + 1,
          })
        ) {
          const decision = transientWait(
            dispatchSweepDelayMs(sweep + 1),
            sweepHintMs,
            sweepDeadlineMs - Date.now(),
          )
          if (decision.ok) {
            console.debug('[zs/failover] re-sweeping candidate list (image, all transient)', {
              sweep: sweep + 1,
              delayMs: decision.delayMs,
            })
            await abortableDelay(decision.delayMs, controller.signal)
            if (!controller.signal.aborted && !terminalDispatched) {
              sweep += 1
              sweepAnyTransient = false
              sweepHadRefusal = false
              candidates = buildImageCandidates()
              if (candidates.length > 0) {
                i = -1 // for-loop ++ lands on 0
                continue
              }
              // A gate emptied the list between sweeps (a balance pass or an
              // attestation expiry landed mid-request). Walking nothing would
              // exit the loop with no terminal and hang the turn.
              lastErr = noDispatchTargetError(binding, 'image request')
            }
          }
        }
        // Every candidate failed before payment: a size refusal outranks the
        // rest (see the text loop).
        const surfaced =
          sizeRefusal !== null && !paymentCommitted && !failure.terminal ? sizeRefusal : lastErr
        const reason = mapErrorToReason(surfaced)
        api.dispatch(
          streamTerminated({ messageId: assistantId, reason }) as unknown as UnknownAction,
        )
        api.dispatch(
          streamErrored(
            failurePayload(surfaced, reason, turnStartedAt),
          ) as unknown as UnknownAction,
        )
        terminalDispatched = true
        break
      }
    }
    abortTask.cancel()
    return
  }

  // Strip the empty assistant placeholder we just inserted so the OpenAI-
  // shaped API sees the user turn we're responding to as last. Filter
  // `compactedOut: true` messages so the wire payload reflects the
  // post-compaction shape.
  const state = api.getState() as Parameters<typeof selectMessagesForConversation>[0]
  const allMessagesNoTail = selectMessagesForConversation(state, conversationId).slice(0, -1)
  const sliceMessages = allMessagesNoTail.filter((m) => !m.compactedOut)
  // Over EVERY message, compacted-out ones included: a connector call that has
  // scrolled out of the live slice still left its content in answers that are
  // replayed or summarised into the anchor. Fixed for the turn, so every
  // failover attempt is judged on the same history.
  const connectorTainted = messagesUseConnectors(allMessagesNoTail)
  // Narrower: a call that actually ran. Tells the model its earlier connector
  // answers were grounded (guardrails.ts, the history line).
  const connectorHistory = messagesRanConnectors(allMessagesNoTail)
  // The connectors on in this chat when the turn starts; a chip removed
  // mid-turn takes effect on the next one.
  const activeConnectors =
    import.meta.env.VITE_ZS_CONNECTORS === '1'
      ? (conversationSelectors.selectById(state, conversationId)?.activeConnectors ?? [])
      : []
  // Fresh each request, never the creation-day `developerContext`: a chat
  // resumed tomorrow must reason from today. The latest anchor's rollup is
  // folded into the same system message, and the anchor itself never goes on
  // the wire.
  const seedText = todayUtcIso()
  // Most-recent surviving anchor (anchors persist in IDB as
  // developer-role records with `compactionAnchor: true`). Multiple
  // compactions are possible historically; the wire shape carries only
  // the most-recent rollup's text.
  let anchorSummary: string | null = null
  for (let i = sliceMessages.length - 1; i >= 0; i--) {
    const m = sliceMessages[i]
    if (m.compactionAnchor) {
      anchorSummary = extractTextContent(m.items)
      break
    }
  }
  // Checked against the whole history, compacted turns included, so a fully
  // compacted chat isn't mistaken for a new one. Only a heuristic (or null)
  // title is replaced; `replaceableTitle` is snapshotted now so a rename made
  // mid-stream still wins.
  const isFirstTurn = !allMessagesNoTail.some((m) => m.role === 'assistant')
  const firstUserItems = allMessagesNoTail.find((m) => m.role === 'user')?.items ?? []
  const replaceableTitle = deriveHeuristicTitle(firstUserItems)
  const convForTitle = state.conversation.conversations.entities[conversationId]
  const wantTitle =
    isFirstTurn &&
    convForTitle !== undefined &&
    (convForTitle.title === null || convForTitle.title === replaceableTitle)
  // Product-context sections.
  // Platform is unconditional on the chat path; active_model describes the
  // resolved `binding` — the Auto-mode-routed pair when auto is on (resolved
  // upstream at the bindingOverride seam), so it reflects the model actually
  // answering this turn, not a stale picker selection.
  const activeModelSection = binding ? renderActiveModelSection(binding) : null
  // User-editable system prompt.
  // Effective value = the conversation's override if set, else the profile-global
  // prompt, else nothing (merge rule is REPLACE-when-set, never concatenate). The
  // global rides the decrypt-once send-path cache warmed at profile-unlock.
  const promptOverride = (convForTitle?.systemPrompt ?? '').trim()
  const effectiveUserPrompt = promptOverride || getGlobalUserPromptSync()
  // Platform-layer toggle: when off, omit `<zerosignal_platform>`
  // only — `<active_model>` always rides (it powers capability-mismatch redirects).
  // When on, pick the docs-aware variant iff the zerosignal_docs tool is offered
  // this turn (same predicate as the docs entry's `isOffered` in
  // stream/client-tools.ts: the per-profile toggle AND a tool-capable model), so
  // the pointer line is present exactly when the tool is. This is the send path (not the summariser), so suppressTools is
  // moot here.
  const credentialIdForContext = getActiveCredentialId() ?? undefined
  const docsToolOffered =
    getDocsToolEnabled(credentialIdForContext) && binding?.modelInfo?.toolUse !== false
  const platformSection = getPlatformLayerEnabled(credentialIdForContext)
    ? docsToolOffered
      ? ZEROSIGNAL_PLATFORM_SECTION_WITH_DOCS
      : ZEROSIGNAL_PLATFORM_SECTION
    : null
  // A model without tools can't call `zerosignal_docs`, and the lean platform
  // section alone was seen steering one to a confident wrong answer, worse than
  // a refusal. So a platform question gets the top docs chunks in this turn's
  // system head only. Gated on the docs toggle, which governs tool and
  // injection alike, not the platform-layer toggle. Best-effort.
  let docsContextSection: string | null = null
  if (binding?.modelInfo?.toolUse === false && getDocsToolEnabled(credentialIdForContext)) {
    let latestUserText = ''
    for (let i = sliceMessages.length - 1; i >= 0; i--) {
      if (sliceMessages[i].role === 'user') {
        latestUserText = extractTextContent(sliceMessages[i].items)
        break
      }
    }
    const platformRule = classifyPlatformQuestion(latestUserText)
    if (platformRule) {
      // -1 = retrieval failed, 0 = fired but nothing matched, >0 = injected.
      let chunks = -1
      try {
        // Lazy-imported (mirrors the document-RAG import below) so turns that never
        // trigger don't pull the corpus machinery into play.
        const { retrieveDocs, renderInjectedDocsContext } =
          await import('../../docs-corpus/docs-retrieval.ts')
        const hits = await retrieveDocs(latestUserText)
        chunks = hits.length
        docsContextSection = renderInjectedDocsContext(hits)
        if (docsContextSection) {
          // Journal records only real injections (safe for diagnostics export —
          // rule + count, no user content), now annotated with which rule fired.
          recordJournalEvent({
            category: 'request',
            type: 'request:docs-injection',
            conversationId,
            payload: { rule: platformRule, chunks },
          })
        }
      } catch {
        // Injection is best-effort; fall through to no injection.
      }
      // Shows how often the tier-3 heuristic fires on prompts it shouldn't.
      // Fires on every heuristic hit (injected, empty or failed). It carries a
      // prompt prefix, so it stays in dev builds and out of the journal and
      // the diagnostics export.
      if (import.meta.env.DEV) {
        console.debug('[zs/docs-injection]', {
          rule: platformRule,
          chunks,
          prompt: latestUserText.slice(0, 80),
        })
      }
    }
  }
  const systemMessage = buildConversationContextSystem({
    platform: platformSection,
    activeModel: activeModelSection,
    userInstructions: effectiveUserPrompt,
    currentDate: seedText,
    previousConversationSummary: anchorSummary,
    docsContext: docsContextSection,
    includeTitleInstruction: wantTitle,
  })
  // The gate's floor: the latest completed assistant turn with pinned usage.
  // Found before retrieval, which needs it to price the excerpt blocks that
  // floor request carried but this one doesn't. Retrieval maps messages 1:1, so
  // the index holds for `retrievedSlice` too.
  let lastActualIdx = -1
  for (let i = sliceMessages.length - 1; i >= 0; i--) {
    const m = sliceMessages[i]
    if (m.role === 'assistant' && m.usageTokens !== null) {
      lastActualIdx = i
      break
    }
  }
  // Large documents become a stub plus per-turn retrieved passages. Applied
  // before the wire mapper and the gate, so the gate prices what is actually
  // sent; otherwise retrieval couldn't rescue a document the gate blocks on its
  // full text. Lazy so turns without one never load the embedder. Best-effort.
  let retrievedSlice = sliceMessages
  let excerptFloorOvercount = 0
  // CSV/XLSX tables query_table may run over:
  // routed ones, whose cards ride retrievedSlice, and whole ones big enough to
  // carry a query_table note. The pipeline offers the tool while any is present.
  let queryTables: import('../../tables/table.ts').ParsedTable[] = []
  if (sliceMessages.some((m) => m.items.some((it) => it.type === 'document'))) {
    try {
      const [{ applyDocumentRetrieval }, { getCompositeRouter }] = await Promise.all([
        import('../../rag/apply-retrieval.ts'),
        import('../../router/router.ts'),
      ])
      const result = await applyDocumentRetrieval(sliceMessages, {
        // Compacted-out rows included: a turn's query window must not change
        // when a later compaction hides the turns before it.
        queryMessages: allMessagesNoTail,
        contextWindow: binding?.contextWindow ?? null,
        // Decides the table route's mode (query tool, or the no-tool fallback)
        // and whether whole tables get a query_table note.
        toolUse: binding?.modelInfo?.toolUse ?? null,
        floorIndex: lastActualIdx,
        floorContextWindow: lastActualIdx >= 0 ? sliceMessages[lastActualIdx].contextWindow : null,
        embed: (texts) => getCompositeRouter().embed(texts),
        embedDtype: () => getCompositeRouter().embedDtype(),
        // Skip the WebGPU + fp32 upgrade on iOS/iPadOS WebKit: the fp32 model
        // load + embed blows the content-process memory ceiling there and kills
        // the tab (taking the in-memory vault with it). A null upgrader keeps
        // the shared q8 WASM embedder, so semantic retrieval still runs on
        // mobile — only the precision upgrade is dropped. Desktop is untouched.
        upgradeEmbedder: isMobileWebKit() ? null : () => getCompositeRouter().upgradeEmbedder(),
        // Surface the on-device work phase to the in-flight indicator so the
        // long q8 embed reads as device-side, not operator latency. Fires only
        // on a rung-2 turn; sub-trigger/no-doc turns never call it.
        onPhase: (phase) => api.dispatch(assistantOnDevicePhaseChanged({ conversationId, phase })),
      })
      retrievedSlice = result.messages
      excerptFloorOvercount = result.floorOvercountTokens
      // Empty for a model without tools: its routed tables' cards say no tool
      // is available, and its whole tables carry no query_table note.
      queryTables = result.queryTables
      if (result.tableMode || queryTables.length > 0) {
        recordJournalEvent({
          category: 'document',
          type: 'document:table-route',
          conversationId,
          payload: {
            tables: result.tables.length,
            mode: result.tableMode,
            queryable: queryTables.length,
          },
        })
      }
      if (result.retrieved) {
        recordJournalEvent({
          category: 'document',
          type: 'document:rag-retrieval',
          conversationId,
          payload: {
            docCount: result.docs.length,
            chunks: result.docs.reduce((sum, d) => sum + d.chunkCount, 0),
            usedEmbeddings: result.docs.some((d) => d.usedEmbeddings),
          },
        })
      }
    } catch {
      // Retrieval is best-effort; fall through to rung-1 whole-text injection.
    }
    // On-device work is done (or never engaged) — revert the indicator to the
    // operator-latency "Thinking…" before the stream starts. Idempotent and
    // also clears any phase left set when retrieval threw mid-flight.
    api.dispatch(assistantOnDevicePhaseChanged({ conversationId, phase: null }))
  }

  const wireSliceMessages = retrievedSlice.filter((m) => !m.compactionAnchor)
  // Capability-gate the generated-image carry (opt-in): inlined input_image
  // bytes ride only when the resolved target positively declares image input.
  // On any other target — including empty/unknown modalities — the wire mapper
  // suppresses them and degrades to the `[generated an image]` marker +
  // regenerate framing, because a false-carry hard-rejects (1210) while a
  // false-suppress is recoverable.
  const targetInputModalities = binding?.inputModalities
  // Breadcrumb the drop once (real request only — not the gate projection) so
  // the journal records why a generated image wasn't carried forward. Now also
  // fires for unknown/empty-modality targets (intended diagnostics visibility).
  if (
    !imageInputDeclaredSupported(targetInputModalities) &&
    wireSliceMessages.some(
      (m) => m.role === 'assistant' && m.items.some((it) => it.type === 'image'),
    )
  ) {
    recordJournalEvent({
      category: 'request',
      type: 'request:image-carry-suppressed',
      conversationId,
      payload: { modelId: binding?.modelId, inputModalities: targetInputModalities },
    })
  }
  // Sibling breadcrumb for USER-turn image suppression: a pasted/attached image
  // (replayed from history or freshly attached) is dropped to a text marker
  // because the target doesn't declare image input, so inlining the bytes would
  // hard-reject (1210). Fired independently of the carry breadcrumb above — a
  // turn can have both a carried generated image and a pasted user image.
  if (
    !imageInputDeclaredSupported(targetInputModalities) &&
    wireSliceMessages.some((m) => m.role === 'user' && m.items.some((it) => it.type === 'image'))
  ) {
    recordJournalEvent({
      category: 'request',
      type: 'request:image-input-suppressed',
      conversationId,
      payload: { modelId: binding?.modelId, inputModalities: targetInputModalities },
    })
  }
  // Carry generated images forward as framed input_image messages so the
  // model can edit an image it produced on an earlier turn (cross-turn
  // zs_image_edit). The summariser path (runCompaction) opts out.
  const messages = systemMessage
    ? [
        systemMessage,
        ...messagesToWireInput(wireSliceMessages, {
          carryGeneratedImages: true,
          targetInputModalities,
        }),
      ]
    : messagesToWireInput(wireSliceMessages, {
        carryGeneratedImages: true,
        targetInputModalities,
      })
  // Must match the composer's gate in chat-view.tsx. `contextTokens`, so a
  // tool loop's billing aggregate can't inflate it. Adjusted for excerpts that
  // have aged out since that turn.
  const pinnedActual =
    lastActualIdx >= 0
      ? (retrievedSlice[lastActualIdx].contextTokens ?? retrievedSlice[lastActualIdx].usageTokens)
      : null
  const lastActualTokens =
    pinnedActual === null ? null : Math.max(0, pinnedActual - excerptFloorOvercount)
  const postActualMessages = (() => {
    const tail = retrievedSlice.slice(lastActualIdx + 1).filter((m) => !m.compactionAnchor)
    // Match the real request's carry-forward (including the capability gate) so
    // the gate's token projection accounts for the replayed image tiles — or
    // their suppression — exactly as the real request will.
    return systemMessage
      ? [
          systemMessage,
          ...messagesToWireInput(tail, { carryGeneratedImages: true, targetInputModalities }),
        ]
      : messagesToWireInput(tail, { carryGeneratedImages: true, targetInputModalities })
  })()

  // Probe-derived context window for the pipeline's defense-in-depth
  // gate — same source the composer meter and active gate read, sourced
  // from the binding that `SyncActiveOperatorBinding` populates. `null`
  // when the probe hasn't reported a window; the pipeline gate then
  // skips and lets upstream stay authoritative.
  const contextWindow = binding?.contextWindow ?? null

  // A failed attempt moves to the next candidate only if payment never
  // committed and the error isn't terminal (isFailoverTerminal), so failover
  // can never double-charge. The escrow open precedes the inference POST, so an
  // unpaid failure produced no output and the retry starts from an empty slot.
  // The fallback attempt carries `bindingOverride ?? null`, and null means the
  // active binding: config-unavailable only when there is none.
  // A builder, because each outer sweep re-resolves: restarted nodes come back
  // and newly backed-off ones drop, as in the proxy.
  const buildAttempts = (): Array<{
    binding: ActiveOperatorBinding | null
    contextWindow: number | null
  }> => {
    const failoverCandidates = binding
      ? resolveDispatchCandidates(binding, ENDPOINT_RESPONSES, autoModeRoute)
      : []
    if (failoverCandidates.length >= 1) {
      return failoverCandidates.map((c) => ({ binding: c, contextWindow: c.contextWindow }))
    }
    // The fallback below is for a turn with no catalog snapshot and passes no
    // gate. Under "attested nodes only" an empty list is the routine answer,
    // not that case, and the fallback would put the prompt on an unattested
    // node. Same for a selection under the signer-funding floor.
    //
    // RETURN NO ATTEMPTS, not one carrying `null`: `getStreamEndpointConfig`
    // reads `bindingOverride ?? getActiveOperatorBinding()`, so a null attempt
    // resolves straight back to the selected node with the gate never asked.
    // The empty list is the only shape this seam cannot reinterpret.
    if (effectiveRequireTee(binding) || (binding !== null && selectedSignerUnderfunded(binding)))
      return []
    return [{ binding: bindingOverride ?? null, contextWindow }]
  }
  let attempts = buildAttempts()
  let lastErr: unknown = null

  // An EMPTY attempt list is a refusal that has to be spoken. The loop
  // below is `i < attempts.length`, so an empty list falls straight
  // through it, dispatches no terminal, and leaves the composer waiting
  // on an assistant message that will never arrive — the gate holding
  // correctly, presented as a hang. Only `require_tee` and the
  // signer-funding floor produce this shape (every other path yields at
  // least the fallback attempt), so the message can name the reason.
  if (attempts.length === 0) {
    const err = noDispatchTargetError(binding, 'turn')
    api.dispatch(
      streamTerminated({
        messageId: assistantId,
        reason: mapErrorToReason(err),
      }) as unknown as UnknownAction,
    )
    api.dispatch(streamErrored(toErrorPayload(err)) as unknown as UnknownAction)
    abortTask.cancel()
    return
  }

  // Outer-sweep state. When a whole pass over the candidate list fails with only
  // transient infrastructure weather, re-walk the (re-resolved) list on the
  // shared backoff schedule up to SWEEPS passes within OVERALL_DEADLINE_MS —
  // mirroring the proxy's outer sweep so a fleet-wide node restart is ridden out
  // instead of surfaced after one pass. The SDK's own retries within a turn
  // (relay rotation, its re-sweeps) already handle a single node's brief blip; this adds
  // the "everyone is briefly down at once" case. Trackers reset at each pass.
  let sweep = 0
  const sweepDeadlineMs = Date.now() + OVERALL_DEADLINE_MS
  let sweepAnyTransient = false
  let sweepHadRefusal = false
  // Longest Retry-After any transient failure asked for, across every pass, as
  // the proxy keeps it: a gateway that says when it will be back knows better
  // than the fixed table, so it paces the sweeps (and ends them early when the
  // wait would outrun the deadline).
  let sweepHintMs = 0
  // The first size refusal (context_length_exceeded). It fails over, since
  // another candidate may be larger, but once every candidate has failed it is
  // what surfaces, ahead of whatever the last one said: as in the proxy's
  // terminal ladder, no wait or retry makes the request fit.
  let sizeRefusal: unknown = null
  // Retries spent on a node mid-restart (see EPHEMERAL_GAP_RETRIES).
  let ephemeralGapRetries = 0

  for (let i = 0; i < attempts.length; i++) {
    if (terminalDispatched) break
    const attempt = attempts[i]
    const isLast = i === attempts.length - 1
    // Per attempt, so the turn names the node that answers: re-ranking and
    // failover can land on another node of the same operator than the one
    // stamped at submit.
    if (attempt.binding) {
      api.dispatch(
        assistantMessageModelAttributed({
          messageId: assistantId,
          model: {
            operatorId: attempt.binding.operatorId,
            nodeId: attempt.binding.nodeId,
            modelId: attempt.binding.modelId,
            rail,
          },
        }) as unknown as UnknownAction,
      )
    }
    let paymentCommitted = false
    // Buffer the most-recent onUsage payload and only pin it to the assistant
    // message after a clean completion. Non-clean terminals (transport-broken,
    // timed-out, etc.) leave `usageTokens`/`contextTokens` null on the message
    // rather than overwriting them with the operator-signed zero-token receipt
    // — that zero would otherwise collapse the context gate's pinnedActualOnTail
    // floor to 0 on the very next turn. The gate's
    // `usageTokens !== null` walk already falls through null pins, so no
    // change is needed at the lookup site.
    let pendingUsage: {
      promptTokens: number
      completionTokens: number
    } | null = null
    // From `response.completed.usage` only: the receipt is a tool loop's
    // aggregate, wrong for the context meter.
    //
    // Ordering matters: emitUsage gates the sdk source once a receipt has
    // emitted (pipeline.ts), so this relies on the sdk emission landing first.
    // Nothing guarantees that: receipt verification is synchronous, and the
    // sealed-stream reader can open the receipt frame before the `for await`
    // consumer has read `response.completed`. When it does, capture here falls
    // back to billing.
    let pendingContextUsage: {
      promptTokens: number
      completionTokens: number
    } | null = null
    // Footer-notice signal, buffered like the usage figures and pinned only on
    // clean completion so a turn that later errors or is aborted doesn't carry a
    // stale notice. Two sources: a content-truncation reason from
    // `response.incomplete` (e.g. `'max_output_tokens'`), or the synthetic
    // `REASONING_ONLY_REASON` from `onEmptyCompletion` (a clean turn that
    // produced only reasoning). Stays null on a normally-answered turn.
    let pendingIncompleteReason: string | null = null

    const outcome = await new Promise<'ok' | 'error'>((resolve) => {
      runStream({
        messages,
        connectorTainted,
        connectorHistory,
        activeConnectors,
        lastActualTokens,
        postActualMessages,
        contextWindow: attempt.contextWindow,
        conversationId,
        bindingOverride: attempt.binding,
        signal: controller.signal,
        // User-set sampling params for this primary chat turn. null when
        // unset ⇒ omitted from the request (operator default applies). The
        // summariser path (runCompaction) deliberately omits these.
        temperature: getTemperature(),
        topP: getTopP(),
        onPaymentCommitted: () => {
          paymentCommitted = true
        },
        // Reserve-phase in-flight feedback: name the pre-flight reserve round
        // trip as "Reserving capacity…" (no timer), then on reserve success
        // clear the phase and stamp the success time so the pending indicator's
        // elapsed timer measures the post-reserve operator wait rather than the
        // setup latency. Re-emitted per failover attempt (reserve re-runs).
        onReserveStart: () => {
          // A fresh round is starting its own reserve. Clear any truncation
          // reason buffered from a PRIOR round so only the FINAL round's
          // terminal decides the message's incompleteReason — otherwise a
          // docs-tool turn whose round 1 hit `length` (after emitting the tool
          // call) but whose round 2 answers cleanly would pin a stale "cut off"
          // notice over a good answer.
          pendingIncompleteReason = null
          api.dispatch(
            assistantOnDevicePhaseChanged({
              conversationId,
              phase: 'reserving',
            }) as unknown as UnknownAction,
          )
        },
        onReserveSuccess: () =>
          api.dispatch(
            assistantReserveConfirmed({
              conversationId,
              at: new Date().toISOString(),
            }) as unknown as UnknownAction,
          ),
        // Step stamps (StepTiming) are read here, not in the reducers.
        onItemOpened: ({ item }) =>
          api.dispatch(
            outputItemOpened({
              messageId: assistantId,
              item,
              at: new Date().toISOString(),
            }) as unknown as UnknownAction,
          ),
        onTextDelta: ({ itemId, delta }) =>
          api.dispatch(
            textDeltaAppended({
              messageId: assistantId,
              itemId,
              delta,
              at: new Date().toISOString(),
            }) as unknown as UnknownAction,
          ),
        onReasoningDelta: ({ itemId, delta }) =>
          api.dispatch(
            reasoningDeltaAppended({
              messageId: assistantId,
              itemId,
              delta,
              at: new Date().toISOString(),
            }) as unknown as UnknownAction,
          ),
        onToolCallDelta: ({ itemId, delta }) =>
          api.dispatch(
            toolCallArgumentsAppended({
              messageId: assistantId,
              itemId,
              delta,
            }) as unknown as UnknownAction,
          ),
        onItemClosed: ({ itemId }) =>
          api.dispatch(
            outputItemClosed({
              messageId: assistantId,
              itemId,
              at: new Date().toISOString(),
            }) as unknown as UnknownAction,
          ),
        onZsToolCallStatus: ({ itemId, status, action }) =>
          api.dispatch(
            zsToolCallStatusChanged({
              messageId: assistantId,
              itemId,
              status,
              toolAction: action,
              at: new Date().toISOString(),
            }) as unknown as UnknownAction,
          ),
        // Icons bypass redux and the persistence layer entirely — they are
        // per-tab decoration, and items are persisted verbatim. See
        // chat/favicon-store.ts.
        onSourceIcons: (icons) => putSourceIcons(icons),
        onImageProgress: ({ itemId, value, max, node }) =>
          api.dispatch(
            zsImageProgress({
              messageId: assistantId,
              itemId,
              value,
              max,
              node,
            }) as unknown as UnknownAction,
          ),
        onImagePartial: ({ itemId, b64, mime }) =>
          api.dispatch(
            zsImagePartial({
              messageId: assistantId,
              itemId,
              dataUrl: `data:${mime ?? 'image/jpeg'};base64,${b64}`,
            }) as unknown as UnknownAction,
          ),
        onAnnotationAdded: ({ itemId, annotation }) =>
          api.dispatch(
            annotationAdded({
              messageId: assistantId,
              itemId,
              annotation,
            }) as unknown as UnknownAction,
          ),
        onUsage: (usage, source) => {
          // Buffer; dispatched only on clean completion (see `pendingUsage`
          // comment above). Last write wins if the pipeline emits more than
          // one usage frame per attempt — the authoritative billing source
          // (receipt > proxy > sdk, gated in pipeline.ts) lands last.
          pendingUsage = {
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
          }
          // Separately keep the SDK figure as the context-occupancy source —
          // it's the real per-call size, not the tool-loop billing aggregate.
          if (source === 'sdk') {
            pendingContextUsage = {
              promptTokens: usage.promptTokens,
              completionTokens: usage.completionTokens,
            }
          }
        },
        onIncomplete: ({ reason }) => {
          // Buffer; pinned onto the message alongside the clean terminal (see
          // pendingIncompleteReason). The turn still completes clean — a receipt
          // frame follows this event — so the notice rides `completed-clean`.
          pendingIncompleteReason = reason
        },
        onEmptyCompletion: () => {
          // Clean-but-empty reasoning-only turn (DeepSeek-R1 ended mid-thought
          // with no answer/tool/image). Funnel into the SAME footer-notice
          // channel as the cut-off case, tagged with a distinct reason so the
          // copy reads "stopped after reasoning" rather than "cut off". `??=`
          // so a real upstream truncation reason (max_output_tokens /
          // content_filter) always wins if both somehow fire this round.
          pendingIncompleteReason ??= REASONING_ONLY_REASON
        },
        onToolUnanswered: (reason) => {
          // The model kept calling its tool instead of answering. A real
          // truncation reason still wins; reasoning-only doesn't, since a blank
          // last round is how such a loop ends, and the tool's copy says why.
          // Set after the last round so the per-round reset can't clear it.
          if (
            pendingIncompleteReason == null ||
            pendingIncompleteReason === REASONING_ONLY_REASON
          ) {
            pendingIncompleteReason = reason
          }
        },
        tables: queryTables,
        onClientToolOutput: ({ itemId, callId, name, arguments: args, output }) =>
          api.dispatch(
            toolCallOutputRecorded({
              messageId: assistantId,
              itemId,
              callId,
              name,
              arguments: args,
              output,
            }) as unknown as UnknownAction,
          ),
        onConnectorCallRun: ({ itemId, callId, name, seatId }) =>
          api.dispatch(
            connectorCallSeated({
              messageId: assistantId,
              itemId,
              callId,
              name,
              seatId,
            }) as unknown as UnknownAction,
          ),
        onClientCallTimed: ({ seatId, name, startedAt, endedAt }) =>
          api.dispatch(
            toolCallTimed({
              messageId: assistantId,
              seatId,
              name,
              startedAt,
              endedAt,
            }) as unknown as UnknownAction,
          ),
        // Connector prompts (part 2): where they show, what this chat already
        // always allows (read per attempt, so a choice made earlier in the turn
        // counts), and the two things they record on the chat.
        assistantMessageId: assistantId,
        trustedConnectors:
          import.meta.env.VITE_ZS_CONNECTORS === '1'
            ? (conversationSelectors.selectById(
                api.getState() as Parameters<typeof conversationSelectors.selectById>[0],
                conversationId,
              )?.trustedConnectors ?? [])
            : [],
        onConnectorTrustChat: (vendorId) =>
          api.dispatch(
            conversationConnectorTrusted({
              id: conversationId,
              vendorId,
            }) as unknown as UnknownAction,
          ),
        onConnectorCallDecided: ({ seatId, name, decision }) =>
          api.dispatch(
            connectorCallDecided({
              messageId: assistantId,
              seatId,
              name,
              decision,
            }) as unknown as UnknownAction,
          ),
        onReceipt: (values) =>
          api.dispatch(
            messageReceiptApplied({
              messageId: assistantId,
              ticketId: values.ticketId,
              microUsdcCharged: values.microUsdcCharged,
              cachedInputCount: values.cachedInputTokens,
              billedTokens: values.actualInputTokens + values.actualOutputTokens,
            }) as unknown as UnknownAction,
          ),
        // The SDK journals and reconciles the ticket, so these only freeze the
        // displayed balance. The SDK reports the settle's submit, not its
        // confirmation, so the window closes there and the 30s poll picks up
        // a refund that lands after.
        onTicketPaid: (ticketId) =>
          api.dispatch(settlementWindowOpened({ ticketId }) as unknown as UnknownAction),
        onRoundEnded: (ticketId) => settlementRoundEnded(ticketId, api.dispatch),
        onSettleSubmitted: ({ ticketId, txId }) =>
          api.dispatch(
            ticketSettleConfirmed({
              conversationId,
              messageId: assistantId,
              ticketId,
              txid: txId,
            }) as unknown as UnknownAction,
          ),
        onDone: () => resolve('ok'),
        onError: (err) => {
          lastErr = err
          resolve('error')
        },
      })
    })

    if (outcome === 'ok') {
      // Clean completion — or a user-abort, which runZsStream also reports
      // via onDone; the abort task already dispatched the terminal in that
      // case, so the guard skips a duplicate here.
      if (!terminalDispatched) {
        // Model-generated title: on the first text turn, extract the in-band
        // `<<<ZS_TITLE: …>>>` sentinel from the completed reply and dispatch
        // BEFORE `streamTerminated` so the terminal persist writes the already-
        // stripped message + titled conversation. Absence/malformed = heuristic
        // stands (one debug line, no retry, no error).
        if (wantTitle) {
          const finalState = api.getState() as Parameters<typeof selectMessagesForConversation>[0]
          const assistantMsg = finalState.conversation.messages.entities[assistantId]
          const replyText = assistantMsg ? extractTextContent(assistantMsg.items) : ''
          // First turn: a title was explicitly requested, so recover mangled
          // sentinels aggressively (dropped closer, trailing junk, or a
          // label-less bare `<<<…>>>`). Scoped to this first assistant message.
          const sentinel = extractTitleSentinel(replyText, { lenient: true })
          const title = sentinel ? normalizeGeneratedTitle(sentinel.title) : null
          if (title) {
            api.dispatch(
              conversationTitleGenerated({
                conversationId,
                messageId: assistantId,
                title,
                replaceableTitle,
              }) as unknown as UnknownAction,
            )
          }
          // Shape-only breadcrumb for the "Help us debug" bundle (journal
          // events never carry user text — see journal-store.ts). `sawMarker`
          // discriminates the two miss modes without leaking content: our
          // injected `ZS_TITLE` token appearing while `outcome` is 'missing'
          // means a format mismatch (trailing text after `>>>`, markdown
          // wrapping, a space in the token, or it wasn't the last line); its
          // absence means the model ignored the instruction. `titleLength` is a
          // count, not the title. `modelId` correlates adherence per model.
          recordJournalEvent({
            category: 'request',
            type: 'request:title-generation',
            conversationId,
            payload: {
              outcome: title ? 'generated' : 'missing',
              sawMarker: replyText.includes('ZS_TITLE'),
              modelId: attempt.binding?.modelId,
              titleLength: title?.length ?? null,
            },
          })
          if (!title) {
            console.debug('[zs/title] no ZS_TITLE sentinel on first turn; heuristic title stands', {
              sawMarker: replyText.includes('ZS_TITLE'),
            })
          }
        }
        api.dispatch(
          streamTerminated({
            messageId: assistantId,
            reason: 'completed-clean',
            // Pin the truncation reason (if the upstream sent one) so the
            // footer's "response was cut off" notice survives reload. Null on a
            // naturally-finished turn ⇒ omitted by the action's prepare.
            incompleteReason: pendingIncompleteReason,
          }) as unknown as UnknownAction,
        )
        terminalDispatched = true
        // This node just served a turn end-to-end → clear any backoff so it
        // returns to the preferred tier immediately (streak reset). Skipped on a
        // user-abort (terminalDispatched already set by the abort fork) — an
        // abort doesn't prove the node healthy.
        if (attempt.binding) {
          recordTargetOutcome(
            idToNumber(attempt.binding.operatorId),
            idToNumber(attempt.binding.nodeId),
            true,
          )
        }
        // Pin pendingUsage now that we know the turn terminated clean. On a
        // user-abort the terminal was already dispatched by the abort fork
        // (with reason 'user-aborted'), so we skip the pin — the operator's
        // receipt for an aborted turn is not a representative actual count.
        if (pendingUsage !== null) {
          const { promptTokens, completionTokens } = pendingUsage
          // SDK-sourced final-call usage drives the context meter; absent
          // ⇒ slice falls back to the billing sum. Read it via
          // destructure-in-guard (mirroring pendingUsage above): TS narrows
          // a let assigned only inside a callback to its null initializer in
          // linear flow, and destructuring tolerates that where member access
          // (`x.prop`) reports a spurious `never`. The runtime guard is
          // genuine — pendingContextUsage holds the SDK figure when one landed.
          let contextPromptTokens: number | undefined
          let contextCompletionTokens: number | undefined
          if (pendingContextUsage !== null) {
            const { promptTokens: ctxIn, completionTokens: ctxOut } = pendingContextUsage
            contextPromptTokens = ctxIn
            contextCompletionTokens = ctxOut
          }
          api.dispatch(
            tokenUsageReported({
              promptTokens,
              completionTokens,
              contextPromptTokens,
              contextCompletionTokens,
              messageId: assistantId,
              // Pin the serving attempt's declared window so the per-turn
              // ContextMeter's denominator survives reload without re-probing.
              // Read `attempt.contextWindow`, NOT `attempt.binding` — the window
              // rides the attempt on every path (including the no-destination
              // fallback, where `attempt.binding` is null), so this is the single
              // source (see the `attempts` array construction above).
              contextWindow: attempt.contextWindow,
            }) as unknown as UnknownAction,
          )
        }
      }
      break
    }

    // outcome === 'error'
    if (terminalDispatched) break // user aborted mid-attempt
    // A node mid-restart: the last candidate gets a short bounded window (see
    // EPHEMERAL_GAP_RETRIES). Ahead of the strike below, so a node that merely
    // restarted doesn't eat one; the wait aborts at once on a user Stop.
    if (
      attempt.binding &&
      isLast &&
      !paymentCommitted &&
      isEphemeralGap(lastErr) &&
      ephemeralGapRetries < EPHEMERAL_GAP_RETRIES
    ) {
      ephemeralGapRetries++
      await abortableDelay(EPHEMERAL_GAP_DELAY_MS, controller.signal)
      if (terminalDispatched) break
      i--
      continue
    }
    const failure = classifyDispatchFailure(lastErr, isPrivacyEnabled())
    // Vote on this candidate's failure for the outer-sweep decision below: a
    // transient/infrastructure failure is weather a re-sweep can heal; any
    // considered refusal (a recognized non-retryable code) is an answer that ends
    // the sweeps. Only pre-payment failures count — a post-payment error is not a
    // "pool unreachable" signal, and payment anywhere this pass terminates the
    // loop before it could re-sweep anyway.
    if (!paymentCommitted) {
      if (failure.transient) {
        sweepAnyTransient = true
        sweepHintMs = Math.max(sweepHintMs, failure.hintMs)
      } else sweepHadRefusal = true
      if (failure.sizeRefused) sizeRefusal ??= lastErr
    }
    // Per-target backoff: a node that failed before payment with a strike-worthy
    // error (see DispatchFailure.strike) is failing to serve us — record it so
    // resolveDispatchCandidates demotes it next turn with an exponentially-growing
    // window (reset by the clean-completion clear above). Gated on
    // !paymentCommitted to match the failover boundary: once payment commits the
    // node demonstrably admitted us, so a downstream error isn't a "node
    // unreachable" signal. attempt.binding is null only on the single-attempt
    // fallback (no concrete node to key).
    if (attempt.binding && !paymentCommitted && failure.strike) {
      recordTargetOutcome(
        idToNumber(attempt.binding.operatorId),
        idToNumber(attempt.binding.nodeId),
        false,
      )
    }
    if (!paymentCommitted && !isLast && !failure.terminal) {
      console.debug('[zs/failover] retrying next operator', {
        fromOperatorId: attempt.binding ? String(attempt.binding.operatorId) : null,
        code: extractErrorCode(lastErr),
      })
      continue
    }
    // Every candidate failed. If it was all transient, back off and re-walk a
    // re-resolved list, as the proxy's outer sweep does, so a fleet-wide restart
    // is ridden out. Stop ends the wait at once.
    if (
      isLast &&
      shouldResweepDispatch({
        paymentCommitted,
        terminalDispatched,
        anyTransient: sweepAnyTransient,
        hadRefusal: sweepHadRefusal,
        nextSweep: sweep + 1,
      })
    ) {
      const decision = transientWait(
        dispatchSweepDelayMs(sweep + 1),
        sweepHintMs,
        sweepDeadlineMs - Date.now(),
      )
      if (decision.ok) {
        console.debug('[zs/failover] re-sweeping candidate list (all transient)', {
          sweep: sweep + 1,
          delayMs: decision.delayMs,
        })
        await abortableDelay(decision.delayMs, controller.signal)
        if (!controller.signal.aborted && !terminalDispatched) {
          sweep += 1
          sweepAnyTransient = false
          sweepHadRefusal = false
          attempts = buildAttempts()
          if (attempts.length > 0) {
            i = -1 // for-loop ++ lands on 0
            continue
          }
          // A gate emptied the list between sweeps (a balance pass or an
          // attestation expiry landed mid-request). Walking nothing would
          // exit the loop with no terminal and hang the turn.
          lastErr = noDispatchTargetError(binding, 'turn')
        }
      }
    }
    // Every candidate failed before payment: a size refusal outranks the rest.
    // A terminal code still surfaces itself (it is the request's fault on every
    // peer), and so does a failure after payment, which no earlier refusal
    // describes.
    const surfaced =
      sizeRefusal !== null && !paymentCommitted && !failure.terminal ? sizeRefusal : lastErr
    const reason = mapErrorToReason(surfaced)
    api.dispatch(streamTerminated({ messageId: assistantId, reason }) as unknown as UnknownAction)
    api.dispatch(
      streamErrored(failurePayload(surfaced, reason, turnStartedAt)) as unknown as UnknownAction,
    )
    terminalDispatched = true
    break
  }

  abortTask.cancel()
}

// How recently a generated image must appear (counting back from the
// tail) for the heuristic to consider the next prompt as referencing it
// — a small horizon keeps the edit-vs-new disambiguation grounded to
// the *just-completed* image rather than something three turns ago.
const RECENT_GENERATED_IMAGE_LOOKBACK = 4

/** Build the heuristic-relevant conversation state from the just-submitted
 *  user turn: did the user attach an image, and does the conversation
 *  already contain a recently-generated image? Edit-vs-new is
 *  conversation-stateful. The router's embedding layer ignores this
 *  shape (see `EmbeddingRouter.route`'s unused `_context`), but the
 *  heuristic layer reads it to disambiguate image-edit from
 *  image-new. */
function buildConversationState<S extends MinimalState>(
  api: ListenerEffectAPI<S, Dispatch<UnknownAction>>,
  conversationId: string,
): ConversationState {
  const state = api.getState() as Parameters<typeof selectMessagesForConversation>[0]
  const all = selectMessagesForConversation(state, conversationId)
  let hasAttachedImage = false
  for (let i = all.length - 1; i >= 0; i--) {
    const m = all[i]
    if (m.role === 'user' && !m.compactedOut) {
      hasAttachedImage = m.items.some((it) => it.type === 'image')
      break
    }
  }
  let hasRecentGeneratedImage = false
  const lookbackStart = Math.max(0, all.length - RECENT_GENERATED_IMAGE_LOOKBACK)
  for (let i = all.length - 1; i >= lookbackStart; i--) {
    const m = all[i]
    if (m.role !== 'assistant' || m.compactedOut) continue
    if (m.items.some((it) => it.type === 'image' && it.source === 'generated')) {
      hasRecentGeneratedImage = true
      break
    }
  }
  return { hasAttachedImage, hasRecentGeneratedImage }
}

/** The router's first call in a session can take seconds, so the slot is
 *  seated first and the pending indicator shows meanwhile. */
function preDispatchAssistantSlotForAutoMode<
  S extends MinimalState,
  D extends Dispatch<UnknownAction>,
>(
  api: ListenerEffectAPI<S, D>,
  conversationId: string,
  afterCreatedAt: string | undefined,
): string | undefined {
  if (!getAutoModeMirror().enabled) return undefined
  const assistantId = crypto.randomUUID()
  api.dispatch(
    assistantMessageStarted({
      id: assistantId,
      conversationId,
      afterCreatedAt,
      model: null,
    }) as unknown as UnknownAction,
  )
  return assistantId
}

interface AutoModeDispatch {
  /** Null still carries `route`, so an image route with no capable model
   *  fails the image tree's capability check clearly instead of
   *  mis-dispatching on the fallback binding. */
  binding: ActiveOperatorBinding | null
  route: Route
  /** Set when a $0 trial user's prompt routed to an image surface that has no
   *  free model. The turn must NOT dispatch (a null binding would otherwise
   *  fall back to the persisted free *text* model and answer an image prompt
   *  in words); instead `initiateAssistantTurnWithAutoMode` surfaces the
   *  existing add-funds blocker (the free trial is free models only). */
  fundsBlocked?: boolean
}

/** `undefined`: use the persisted pair (auto off, no decision, or a text route
 *  nothing serves). A null binding is an image route with no capable model. */
async function resolveAutoModeBinding<S extends MinimalState>(
  api: ListenerEffectAPI<S, Dispatch<UnknownAction>>,
  conversationId: string,
): Promise<AutoModeDispatch | undefined> {
  const mirror = getAutoModeMirror()
  if (!mirror.enabled) return undefined
  const prompt = latestUserPromptText(api, conversationId)
  if (!prompt) return undefined
  const context = buildConversationState(api, conversationId)
  // Dynamic import so the router module (heuristic regex + exemplar
  // JSON + transformers.js trampoline) stays in its own lazy chunk and
  // doesn't inflate the main bundle.
  const { getCompositeRouter } = await import('../../router/router.ts')
  const router = getCompositeRouter()
  let decision
  try {
    decision = await router.route(prompt, context)
  } catch (err) {
    // Router failure is non-fatal — auto-mode degrades to the
    // persisted-pair binding rather than blocking the turn. Surface
    // via the journal so a trusted tester can see why a turn fell
    // back when they expected a specific route.
    recordJournalEvent({
      category: 'router',
      type: 'router:error',
      conversationId,
      payload: {
        message: err instanceof Error ? err.message : String(err),
      },
    })
    return undefined
  }
  // Worker-init failure: the embedding proxy returns
  // `path: 'fallback'` and the router:worker-init-failed journal event
  // has already fired from inside the proxy. Treat this as "auto mode
  // unavailable" and fall back to the persisted-pair binding rather
  // than dispatching against text-general (which would silently
  // mis-route image prompts to a text model). The heuristic layer's
  // genuine hits still take precedence — only fall back when the
  // worker actually failed.
  if (decision.path === 'fallback' && router.embedding.getMetrics().workerInitError !== null) {
    return undefined
  }
  const resolved = mirror.resolveRoute(decision.route)
  if (resolved === null) {
    // The catalog has no row in the route's family (e.g. an
    // image-generation route fired but no capable image model is
    // available). The breadcrumb surfaces the gap to /debug so
    // the tester can see why a route landed on an unexpected model.
    recordJournalEvent({
      category: 'router',
      type: 'router:catalog-miss',
      conversationId,
      payload: {
        route: decision.route,
        path: decision.path,
        confidence: decision.confidence,
        durationMs: decision.durationMs ?? null,
      },
    })
    // For an image route, keep the route intent even with no resolved
    // binding: `startAssistantTurn` falls back to the persisted-pair
    // binding (`bindingOverride ?? getActiveOperatorBinding()`), and the
    // preserved `autoModeRoute` makes the image-dispatch tree's capability
    // check fail closed with a clear "cannot generate/edit images" error
    // rather than silently mis-dispatching (e.g. editing the last image in
    // response to a fresh new-image request). Text routes keep the plain
    // persisted-pair fallback — a weak within-text pick is not an error.
    if (!isTextRoute(decision.route)) {
      // $0 trial user (freeOnly): the image route has no free model, and the
      // persisted-pair fallback is the free *text* model (which does NOT
      // produce images, so the capability check above is skipped and the turn
      // would otherwise answer an image prompt in words). Convert this into an
      // explicit add-funds block instead — surfaced by the caller through the
      // existing funding blocker. Gated on the resolved-0 freeOnly signal, so a
      // balance mid-load falls through to the normal persisted-pair fallback.
      if (getAutoModeMirror().freeOnly) {
        // Distinct from the catalog-miss already recorded above: the route
        // resolved to nothing AND we are deliberately blocking (not falling
        // back), so the tester can tell an add-funds block apart from a plain
        // catalog gap in /debug.
        recordJournalEvent({
          category: 'router',
          type: 'router:funds-blocked',
          conversationId,
          payload: {
            route: decision.route,
            path: decision.path,
            confidence: decision.confidence,
            durationMs: decision.durationMs ?? null,
          },
        })
        return { binding: null, route: decision.route, fundsBlocked: true }
      }
      return { binding: null, route: decision.route }
    }
    return undefined
  }
  recordJournalEvent({
    category: 'router',
    type: 'router:decision',
    conversationId,
    payload: {
      route: decision.route,
      path: decision.path,
      confidence: decision.confidence,
      modelId: resolved.binding.modelId,
      representativeModelId: resolved.representativeModelId,
      exactMatch: resolved.exactMatch,
      durationMs: decision.durationMs ?? null,
    },
  })
  return { binding: resolved.binding, route: resolved.route }
}

// Display only: a window whose settle never shows up stops holding the balance
// poll, so the sidebar can't freeze on an over-debited figure. The SDK drives
// the real settlement.
//
// The bound runs from the round's end, because the settle is submitted only
// after the node's response: timed from payment, a round streaming longer
// than the bound would drop suppression mid-answer. 40s was sized to the old
// envelope path's settle-confirmation wait; the SDK reports the submit, which
// comes sooner.
const SETTLEMENT_WINDOW_TIMEOUT_MS = 40_000

// The bound from payment, for a round whose end is never reported, so such a
// window can't freeze the balance until logout. A round's events loop
// usually ends by the SDK's 5-minute header backstop, its idle watchdog, or
// the user's stop once the node has answered. A node that stalls the body of
// a non-streamed reply escapes all three, as in Go. Fixed rather than tied to
// the ticket's deadline, so an exceptionally long answer (a full 32k-token
// reply on a slow node) can still outlast it.
const SETTLEMENT_WINDOW_UNENDED_ROUND_MS = 15 * 60_000

// Live suppression timers keyed by ticket id. Timers can't live in Redux
// state, so they sit at module scope alongside the listener middleware:
// armed long on `settlementWindowOpened`, re-armed short when the round ends,
// cleared on `ticketSettleConfirmed`, and self-drop (dispatching
// `settlementWindowAbandoned`) on timeout.
const settlementWindowTimers = new Map<string, ReturnType<typeof setTimeout>>()

function clearSettlementWindowTimer(ticketId: string): void {
  const timer = settlementWindowTimers.get(ticketId)
  if (timer !== undefined) {
    clearTimeout(timer)
    settlementWindowTimers.delete(ticketId)
  }
}

function armSettlementWindowTimer(
  ticketId: string,
  dispatch: (a: UnknownAction) => unknown,
  ms: number,
): void {
  clearSettlementWindowTimer(ticketId)
  const timer = setTimeout(() => {
    settlementWindowTimers.delete(ticketId)
    dispatch(settlementWindowAbandoned({ ticketId }) as unknown as UnknownAction)
  }, ms)
  settlementWindowTimers.set(ticketId, timer)
}

// A paid round's events loop has ended, so its settle submit is due. Only a
// window still waiting is re-armed: one already closed, or cleared by a logout,
// stays closed.
function settlementRoundEnded(ticketId: string, dispatch: (a: UnknownAction) => unknown): void {
  if (!settlementWindowTimers.has(ticketId)) return
  armSettlementWindowTimer(ticketId, dispatch, SETTLEMENT_WINDOW_TIMEOUT_MS)
}

/**
 * What the latest prompt edits, when that prompt came from the image viewer;
 * null for any other. Its `seed` is null when the chat no longer holds the
 * picture: editing another one instead would be the wrong edit.
 */
function viewerEditOf<S extends MinimalState>(
  api: ListenerEffectAPI<S, Dispatch<UnknownAction>>,
  conversationId: string,
): { messageId: string; seed: SeedImage | null; requireTee: boolean } | null {
  const state = api.getState() as Parameters<typeof selectMessagesForConversation>[0]
  const all = selectMessagesForConversation(state, conversationId)
  const prompt = all.at(-1)
  if (prompt?.viewerEdit === undefined) return null
  const { imageId, requireTee } = prompt.viewerEdit
  return { messageId: prompt.id, seed: findImageItem(all, imageId), requireTee }
}

/**
 * Runs an edit started from the image viewer, the first time or again: seats
 * the assistant slot, forks the abort watcher (mirroring `startAssistantTurn`'s
 * scaffolding) and surfaces the outcome.
 */
async function startViewerEdit<S extends MinimalState, D extends Dispatch<UnknownAction>>(
  api: ListenerEffectAPI<S, D>,
  args: {
    conversationId: string
    afterCreatedAt: string | undefined
    seed: SeedImage | null
    /** Null when nothing can edit right now. */
    binding: ActiveOperatorBinding | null
  },
): Promise<void> {
  const { conversationId, afterCreatedAt, seed, binding } = args
  const assistantId = crypto.randomUUID()
  const model: MessageModelAttribution | null = binding && {
    operatorId: binding.operatorId,
    nodeId: binding.nodeId,
    modelId: binding.modelId,
    rail: getRail(),
  }
  api.dispatch(
    assistantMessageStarted({
      id: assistantId,
      conversationId,
      afterCreatedAt,
      model,
    }) as unknown as UnknownAction,
  )

  const turnStartedAt = Date.now()
  const controller = new AbortController()
  let terminalDispatched = false

  const abortTask = api.fork(async (forkApi) => {
    const result = await forkApi.pause(
      api.take(
        (a): a is ReturnType<typeof streamAbortRequested> =>
          streamAbortRequested.match(a) && a.payload.assistantMessageId === assistantId,
      ),
    )
    if (result !== null && !controller.signal.aborted) {
      controller.abort()
      api.dispatch(
        streamTerminated({
          messageId: assistantId,
          reason: 'user-aborted',
        }) as unknown as UnknownAction,
      )
      terminalDispatched = true
    }
  })

  let outcome: ImageTurnOutcome
  if (seed === null) {
    outcome = { kind: 'terminal', error: new Error(EDITED_IMAGE_GONE_MESSAGE) }
  } else if (binding === null) {
    outcome = {
      kind: 'error',
      error: new StreamEndpointConfigUnavailableError(NO_EDIT_MODEL_MESSAGE),
    }
  } else {
    // Single explicit binding — no failover here, so onPaymentCommitted is
    // a no-op (the commit/retry distinction only matters across candidates).
    outcome = await runImageTurn({
      api,
      assistantId,
      conversationId,
      binding,
      edit: { seed },
      // The edit is unpinned, so this is the only attestation gate: the
      // binding carries the selection's pin (pickEditBinding).
      requireTee: effectiveRequireTee(binding),
      controller,
      runImageGen: runImageGeneration,
      runImageEditFn: runImageEdit,
      onPaymentCommitted: () => {},
      terminalAlreadyDispatched: () => terminalDispatched,
    })
  }
  // The turn function no longer self-terminates; surface its outcome here
  // (unless the abort fork already dispatched the terminal).
  if (!terminalDispatched) {
    if (outcome.kind === 'ok') {
      api.dispatch(
        streamTerminated({
          messageId: assistantId,
          reason: 'completed-clean',
        }) as unknown as UnknownAction,
      )
    } else {
      const reason =
        outcome.kind === 'terminal' ? 'upstream-errored' : mapErrorToReason(outcome.error)
      api.dispatch(streamTerminated({ messageId: assistantId, reason }) as unknown as UnknownAction)
      api.dispatch(
        streamErrored(
          failurePayload(outcome.error, reason, turnStartedAt),
        ) as unknown as UnknownAction,
      )
    }
    terminalDispatched = true
  }
  abortTask.cancel()
}

export function registerConversationListeners<
  S extends MinimalState,
  D extends Dispatch<UnknownAction>,
>(
  startListening: TypedStartListening<S, D>,
  runStream: RunStreamFn = runZsStream,
): UnsubscribeListener {
  const unsubs: UnsubscribeListener[] = []

  // Shared assistant-turn dispatch sequence. Every entry point that
  // starts a fresh assistant reply (submit, regenerate, retry, edit)
  // runs the same three steps: pre-seat the auto-mode slot, resolve the
  // router binding, then start the turn. Only the `afterCreatedAt`
  // monotonicity anchor differs between call sites, so it is the sole
  // parameter — keeping the auto-mode/turn-start protocol in one place.
  const initiateAssistantTurnWithAutoMode = async (
    api: ListenerEffectAPI<S, D>,
    conversationId: string,
    afterCreatedAt: string | undefined,
  ): Promise<void> => {
    // Running an image-viewer edit again (Retry, Regenerate, or its prompt
    // rewritten) edits the same picture. Neither Auto nor the selected model
    // would know the prompt was about one.
    const viewerEdit = viewerEditOf(api, conversationId)
    if (viewerEdit !== null) {
      const { messageId, seed, requireTee } = viewerEdit
      const binding = resolveEditRerun(requireTee)
      if (binding !== null && !requireTee && effectiveRequireTee(binding)) {
        api.dispatch(viewerEditHeldToAttested({ messageId }) as unknown as UnknownAction)
      }
      await startViewerEdit(api, { conversationId, afterCreatedAt, seed, binding })
      return
    }
    const preDispatchedId = preDispatchAssistantSlotForAutoMode(api, conversationId, afterCreatedAt)
    const autoMode = await resolveAutoModeBinding(api, conversationId)
    // $0 trial user routed to an image surface with no free model: block the
    // turn and seat a purpose-built NOTICE in the pre-seated slot instead of
    // dispatching. Rendered as an add-funds card (Deposit CTA; no generic error
    // bubble / regenerate / copy). Crucially it's a REAL assistant turn on the
    // wire (carries `text`), so a later user question isn't coalesced into the
    // blocked image prompt (the context-bleed the earlier discard approach
    // caused). `streamTerminated({completed-clean})` flips the terminal state,
    // clears the streaming pointer, and persists via the existing listener.
    if (autoMode?.fundsBlocked && preDispatchedId !== undefined) {
      api.dispatch(
        assistantNoticeApplied({
          messageId: preDispatchedId,
          conversationId,
          notice: 'image-funds',
          // Rides the wire as the assistant turn's content (the card copy is
          // fixed in the render layer). Phrased so a later turn's context reads
          // as a coherent decline, not an app string.
          text: 'I can’t generate images on the free trial — image generation requires funds. Text chat stays free.',
        }) as unknown as UnknownAction,
      )
      api.dispatch(
        streamTerminated({
          messageId: preDispatchedId,
          reason: 'completed-clean',
        }) as unknown as UnknownAction,
      )
      return
    }
    // Defensive fallback: no pre-seated slot to fill (auto-mode always seats one,
    // so this is unreachable in practice) — surface the scoped add-funds blocker
    // through the composer card so the block is never silent.
    if (autoMode?.fundsBlocked) {
      api.dispatch(
        streamErrored(
          toErrorPayload(
            new ZsServerError({
              code: 'image_generation_requires_funds',
              message: 'Image generation requires funds.',
            }),
          ),
        ) as unknown as UnknownAction,
      )
      return
    }
    await startAssistantTurn(
      api,
      conversationId,
      afterCreatedAt,
      runStream,
      runImageGeneration,
      runImageEdit,
      autoMode?.binding ?? null,
      preDispatchedId,
      autoMode?.route,
    )
  }

  unsubs.push(
    startListening({
      actionCreator: userMessageSubmitted,
      effect: async (action, api) => {
        const conversationId = action.payload.conversationId
        const submittedMessageId = action.payload.id

        // Projected after the submit, so the compaction indicator shows under
        // the user's message. A failed compaction skips the turn and leaves
        // the banner for the user.
        const binding = getActiveOperatorBinding()
        const window = binding?.contextWindow ?? null
        const maxOut = deriveMaxOutputTokens(binding?.contextWindow, binding?.maxOutputTokens)
        // Image-output turns are stateless and forward only the latest
        // user prompt — context-window pressure is structurally absent,
        // and running a text-model summariser through an image model
        // would just fail. Skip the auto-compaction pre-check entirely.
        const skipCompaction = bindingProducesImage(binding?.outputModalities)
        // Documents carried by this turn — derived once for the
        // `document:context-fit` rung-2 signal (emitted below at the gate
        // decision, with a bypass fallback for turns that skip the gate).
        const documents = action.payload.items.filter(
          (it): it is DocumentItem => it.type === 'document',
        )
        if (!skipCompaction && window !== null) {
          const stateAtSubmit = api.getState() as Parameters<
            typeof selectMessagesForConversation
          >[0]
          const sliceMessages = selectMessagesForConversation(stateAtSubmit, conversationId)
          // Project the context size: char-walk over post-floor
          // messages on top of pinned actuals when present.
          let lastActualIdx = -1
          for (let i = sliceMessages.length - 1; i >= 0; i--) {
            const m = sliceMessages[i]
            if (m.role === 'assistant' && !m.compactedOut && m.usageTokens !== null) {
              lastActualIdx = i
              break
            }
          }
          // Context-only floor (see the pipeline gate above): a prior image
          // turn's inflated billing count must not trip auto-compaction on a
          // later text turn. contextTokens ?? usageTokens covers legacy rows.
          const lastActualTokens =
            lastActualIdx >= 0
              ? (sliceMessages[lastActualIdx].contextTokens ??
                sliceMessages[lastActualIdx].usageTokens)
              : null
          const visibleNonCompacted = sliceMessages.filter((m) => !m.compactedOut)
          const projection = projectContextUsage({
            lastActualTokens,
            postActualMessages: visibleNonCompacted.slice(lastActualIdx + 1),
            fallbackMessages: visibleNonCompacted,
          })
          // cutAvailable: at least one non-pending visible user
          // turn exists to roll up. The just-submitted message is
          // excluded from the count because it's the K-th (pending)
          // turn that planCompaction itself excludes.
          let cutAvailable = false
          let nonPendingUserTurns = 0
          for (const m of visibleNonCompacted) {
            if (m.role === 'user' && m.id !== submittedMessageId) {
              nonPendingUserTurns++
              if (nonPendingUserTurns >= K_TURNS_KEPT_INTACT) {
                cutAvailable = true
                break
              }
            }
          }
          const decision = decideContextAction({
            projected: projection.projected,
            maxOutputTokens: maxOut,
            contextWindow: window,
            cutAvailable,
          })
          // Rung-2 signal: record the real fit decision for any
          // document-bearing turn that reaches the gate. Reuses the gate's
          // own numbers — no recomputation.
          if (documents.length > 0) {
            recordDocumentContextFit({
              documents,
              gate: {
                totalProjected: decision.totalProjected,
                contextWindow: decision.contextWindow,
                gateDecision: decision.action,
                cutAvailable,
              },
              messageId: submittedMessageId,
              conversationId,
            })
          }
          if (decision.action === 'compact') {
            const compactResult = await (
              api.dispatch as unknown as (
                t: ReturnType<typeof runCompaction>,
              ) => Promise<{ ok: boolean }>
            )(
              runCompaction({
                conversationId,
                contextWindow: window,
                pendingMessageId: submittedMessageId,
                runStream,
              }),
            )
            if (!compactResult.ok) {
              // runCompaction has already dispatched a failure
              // banner via compactionFailed (or returned no-cut,
              // in which case we just proceed without compacting
              // — the pipeline-side gate may still backstop).
              if (compactResult.ok === false) {
                // No assistant turn fires on compaction failure
                // unless the failure was the no-cut case (nothing
                // to roll up — fall through to the regular flow).
                const reason = (compactResult as { ok: false; reason?: string }).reason
                if (reason && reason !== 'no-cut') return
              }
            }
          }
        }

        // Turns that skipped the gate still get a row, with zero sentinels,
        // so bypasses stay countable. A real fitRatio would mislead: an image
        // model never receives the history it would sum.
        if (documents.length > 0 && (skipCompaction || window === null)) {
          recordDocumentContextFit({
            documents,
            gate: {
              totalProjected: 0,
              contextWindow: 0,
              gateDecision: 'allow',
              cutAvailable: false,
            },
            messageId: submittedMessageId,
            conversationId,
          })
        }

        await initiateAssistantTurnWithAutoMode(api, conversationId, action.payload.createdAt)
      },
    }),
  )

  // K=2 keeps the clicked exchange after the anchor; K=1 when no K=2 cut
  // exists. No turn follows.
  unsubs.push(
    startListening({
      actionCreator: manualCompactionRequested,
      effect: async (action, api) => {
        const conversationId = action.payload.conversationId
        const binding = getActiveOperatorBinding()
        const window = binding?.contextWindow ?? null
        const dispatchCompaction = api.dispatch as unknown as (
          t: ReturnType<typeof runCompaction>,
        ) => Promise<{ ok: boolean; reason?: string }>
        // Prefer K=2 (keep the last exchange visible as a continuity hint). If
        // no K=2 cut exists — e.g. a single large exchange that's still worth
        // compacting — degrade to K=1, which rolls the whole exchange into the
        // anchor. Only the no-cut miss falls through; a stream/empty-summary
        // failure already surfaced its banner and must not be retried.
        const result = await dispatchCompaction(
          runCompaction({
            conversationId,
            contextWindow: window,
            k: K_TURNS_KEPT_INTACT_MANUAL,
            pendingMessageId: null,
            runStream,
          }),
        )
        if (!result.ok && result.reason === 'no-cut') {
          await dispatchCompaction(
            runCompaction({
              conversationId,
              contextWindow: window,
              k: K_TURNS_KEPT_INTACT,
              pendingMessageId: null,
              runStream,
            }),
          )
        }
      },
    }),
  )

  // Regenerate flow: the reducer has already removed the target assistant
  // turn (plus any downstream messages on a non-tail regenerate) from
  // in-memory state. Start a fresh assistant slot tied to the unchanged
  // user message. Use the most-recent (now-tail) message's `createdAt`
  // as the monotonicity floor — same invariant as the
  // userMessageSubmitted path, just sourced from state rather than the
  // incoming action payload.
  unsubs.push(
    startListening({
      actionCreator: assistantMessageRegenerated,
      effect: async (action, api) => {
        const conversationId = action.payload.conversationId
        const tailMessages = selectMessagesForConversation(
          api.getState() as Parameters<typeof selectMessagesForConversation>[0],
          conversationId,
        )
        const tail = tailMessages[tailMessages.length - 1]
        if (!tail || tail.role !== 'user') {
          // No prior user turn to regenerate against — bail rather than
          // stream a request with an empty conversation tail.
          return
        }
        await initiateAssistantTurnWithAutoMode(api, conversationId, tail.createdAt)
      },
    }),
  )

  // Pre-seat retry flow: the stream errored before any assistant turn
  // was seated, so the conversation tail is still the user message that
  // triggered the failure. The reducer has cleared the lingering error
  // and last-actual token meter; here we stream a fresh assistant reply
  // against the unchanged user tail — same shape as the regenerate
  // listener, minus the truncation step.
  unsubs.push(
    startListening({
      actionCreator: assistantTurnRetried,
      effect: async (action, api) => {
        const conversationId = action.payload.conversationId
        const tailMessages = selectMessagesForConversation(
          api.getState() as Parameters<typeof selectMessagesForConversation>[0],
          conversationId,
        )
        const tail = tailMessages[tailMessages.length - 1]
        if (!tail || tail.role !== 'user') {
          return
        }
        await initiateAssistantTurnWithAutoMode(api, conversationId, tail.createdAt)
      },
    }),
  )

  // Edit flow: the reducer has replaced the target user message's items
  // in place and truncated every downstream message in the same
  // conversation. Stream a fresh assistant reply against the (now-tail)
  // edited user message — same shape as the regenerate listener.
  unsubs.push(
    startListening({
      actionCreator: userMessageEdited,
      effect: async (action, api) => {
        const conversationId = action.payload.conversationId
        const tailMessages = selectMessagesForConversation(
          api.getState() as Parameters<typeof selectMessagesForConversation>[0],
          conversationId,
        )
        const tail = tailMessages[tailMessages.length - 1]
        if (!tail || tail.role !== 'user' || tail.id !== action.payload.messageId) {
          // Defensive bail: the edited message should be the tail after
          // the reducer's downstream truncation. If something else is
          // there, don't fire a stream off a mismatched tail.
          return
        }
        await initiateAssistantTurnWithAutoMode(api, conversationId, tail.createdAt)
      },
    }),
  )

  // Lightbox image-edit flow: the user clicked Edit on an existing
  // generated image and submitted a prompt. The reducer already added
  // the text-only user turn. The binding + seed come from the payload,
  // bypassing both the auto-mode classifier and the persisted
  // (operator, model) pair.
  unsubs.push(
    startListening({
      actionCreator: imageEditFromLightboxRequested,
      effect: async (action, api) => {
        const { conversationId, createdAt, seed, binding } = action.payload
        await startViewerEdit(api, { conversationId, afterCreatedAt: createdAt, seed, binding })
      },
    }),
  )

  // Balance-display suppression timeout backstop. Arm a per-window timer on
  // open and clear it on settle-confirm; if a window never confirms within
  // the bound, drop it from the open-window set so the 30s balance poll
  // resumes (rather than freezing the sidebar on a stale over-debit forever).
  unsubs.push(
    startListening({
      actionCreator: settlementWindowOpened,
      effect: (action, api) =>
        armSettlementWindowTimer(
          action.payload.ticketId,
          api.dispatch,
          SETTLEMENT_WINDOW_UNENDED_ROUND_MS,
        ),
    }),
  )
  unsubs.push(
    startListening({
      actionCreator: ticketSettleConfirmed,
      effect: (action) => {
        clearSettlementWindowTimer(action.payload.ticketId)
      },
    }),
  )
  // Clear every live timer on logout — the slice already resets the
  // open-window set in `sessionCleared`, so the timers would otherwise leak
  // and fire stray `settlementWindowAbandoned` dispatches against a cleared
  // set.
  unsubs.push(
    startListening({
      actionCreator: sessionCleared,
      effect: () => {
        for (const timer of settlementWindowTimers.values()) clearTimeout(timer)
        settlementWindowTimers.clear()
      },
    }),
  )
  // A lock or logout wipes the thread, card included, and the signer a
  // continuation would pay with: an open connector prompt goes unanswered, so
  // its turn ends there instead of waiting on a card nobody can see.
  if (import.meta.env.VITE_ZS_CONNECTORS === '1') {
    unsubs.push(
      startListening({
        actionCreator: sessionCleared,
        effect: () => {
          void import('../../connectors/approvals/turn-store.ts')
            .then((m) => m.turnStore.reset())
            .catch(() => {})
        },
      }),
    )
  }

  return (() => {
    for (const u of unsubs) u()
  }) as UnsubscribeListener
}
