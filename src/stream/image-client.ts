// Image turns: one request to `/v1/images/generations` or `/v1/images/edits`
// through the SDK Client, which reserves, seals, pays for and settles it as it
// does a text round. The image itself is not one of the SDK's events, so it is
// read from the node's sealed frames: the buffered reply's
// `{created, data: [{b64_json}]}`, or a stream's terminal
// `response.zs_image.completed`. Each comes back as a data URL the slice
// renders straight into an `ImageItem` (source: 'generated').

import { ZsError, type Request } from '@txnlab/zerosignal'

import { isPrivacyEnabled } from '../operators/privacy-config.ts'
import type { ImageMime } from '../state/conversation/response-item.ts'
import { fromZsError } from './error-catalog.ts'
import type { VerifiedReceiptValues } from './pipeline.ts'
import { reportSettle, requestClient, turnSession } from './zs-round.ts'

export interface GeneratedImage {
  mime: ImageMime
  // data:<mime>;base64,<b64> — same canonical storage form as user-
  // uploaded images, so the renderer doesn't branch on origin.
  dataUrl: string
}

/** What a generation and an edit share: the turn's model and its callbacks. */
export interface ImageRequestCommon {
  model: string
  // The user's prompt text. Image models are non-conversational (the upstream
  // model can't see prior image bytes), so only the latest user-turn text goes.
  prompt: string
  /** Routes only to attested nodes. */
  requireTee: boolean
  signal: AbortSignal
  /** The node the SDK reserved with, once it has. */
  onReserved?: (target: { operatorId: number; nodeId: number }) => void
  // The escrow open: nothing is resent after it, so the listener's failover
  // tells a failure before payment (safe to retry elsewhere) from one after.
  onPaymentCommitted?: () => void
  onTicketPaid?: (ticketId: string) => void
  // The paid request's events loop has ended, thrown or not; its settle
  // submit follows.
  onRoundEnded?: (ticketId: string) => void
  onReceipt?: (values: VerifiedReceiptValues) => void
  onSettleSubmitted?: (settle: { ticketId: string; txId: string }) => void
  // In-flight signals when the node streams the image (stream:true against a
  // node that supports it): onImageProgress per sampling update,
  // onImagePartial per intermediate preview. The dedicated route has no
  // zs_tool_call item, so the listener keys the loader state by message.
  onImageProgress?: (args: { value: number; max: number; node?: string }) => void
  onImagePartial?: (args: { b64: string; mime?: string }) => void
}

export interface RunImageGenerationOptions extends ImageRequestCommon {
  /** The node the listener chose, as `operatorId:nodeId`; the SDK routes to it alone. */
  node: string
}

export interface RunImageGenerationResult {
  images: GeneratedImage[]
}

export async function runImageGeneration(
  opts: RunImageGenerationOptions,
): Promise<RunImageGenerationResult> {
  const body = JSON.stringify({
    model: opts.model,
    prompt: opts.prompt,
    n: 1,
    // Ask the node to stream progress + preview frames. A node without image
    // streaming ignores it and replies with a buffered body.
    stream: true,
    // The SDK reads `provider` and drops it before sealing.
    provider: { only: [opts.node], allow_fallbacks: false },
  })
  const images = await runImageRequest(opts, {
    endpoint: '/v1/images/generations',
    body,
    label: 'image generation',
  })
  return { images }
}

// What the generation and edit requests differ on. The body is serialized by
// the caller: JSON for generation, multipart bytes (with their media type) for
// an edit.
interface ImageRequestSpec {
  endpoint: '/v1/images/generations' | '/v1/images/edits'
  body: string | Uint8Array
  contentType?: string
  label: string
  /** Asked about each node before anything is sealed to it (Request.admitNode). */
  admitNode?: Request['admitNode']
}

interface ImageFrame {
  type?: string
  node?: unknown
  data?: unknown
  response?: { data?: unknown }
}

const decoder = new TextDecoder()

function parseFrame(data: Uint8Array): ImageFrame | null {
  try {
    const v: unknown = JSON.parse(decoder.decode(data))
    return v !== null && typeof v === 'object' ? (v as ImageFrame) : null
  } catch {
    return null
  }
}

// Known image mimes we render; anything else falls back to png, as the
// buffered reply, which names none, does. The completed frame's entries may
// carry an `output_format` (e.g. "image/webp") sniffed by the node.
function normalizeImageMime(v: unknown): ImageMime {
  switch (v) {
    case 'image/png':
    case 'image/jpeg':
    case 'image/webp':
    case 'image/gif':
      return v
    default:
      return 'image/png'
  }
}

function imagesOf(entries: unknown): GeneratedImage[] {
  const images: GeneratedImage[] = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const e = entry as { b64_json?: unknown; output_format?: unknown } | null
    if (!e || typeof e.b64_json !== 'string' || e.b64_json.length === 0) continue
    const mime = normalizeImageMime(e.output_format)
    images.push({ mime, dataUrl: `data:${mime};base64,${e.b64_json}` })
  }
  return images
}

/**
 * Runs one image request through the SDK and returns its images. A failure
 * the SDK reports surfaces as the ZsServerError fromZsError makes of it,
 * which the listener's failover classifies.
 */
export async function runImageRequest(
  common: ImageRequestCommon,
  spec: ImageRequestSpec,
): Promise<GeneratedImage[]> {
  const session = turnSession()
  const zs = await requestClient(session, common.signal)
  // The balance the SDK's spend checks decide on.
  await zs.spendGuard.refresh()
  const request: Request = {
    endpoint: spec.endpoint,
    body: spec.body,
    ...(spec.contentType !== undefined ? { contentType: spec.contentType } : {}),
    requireTee: common.requireTee,
    relay: isPrivacyEnabled() ? 'required' : 'off',
    ...(spec.admitNode !== undefined ? { admitNode: spec.admitNode } : {}),
  }
  const stream = zs.client.stream(request, common.signal)
  let streaming = false
  let images: GeneratedImage[] = []
  // The last sealed frame, read again for a progress event's stage label.
  let lastFrame: ImageFrame | null = null
  let paidTicketId: string | null = null
  try {
    for await (const e of stream.events()) {
      switch (e.type) {
        case 'reserve.succeeded':
          common.onReserved?.({ operatorId: e.target.op, nodeId: e.target.node })
          break
        case 'payment.committed':
          paidTicketId = e.ticketId
          common.onPaymentCommitted?.()
          common.onTicketPaid?.(e.ticketId)
          break
        case 'receipt.violated':
          // The SDK has filed the protest; nothing is charged.
          console.warn('[zs/receipt] receipt failed its checks', {
            violation: e.violation,
            protestTxId: e.protestTxId,
          })
          break
        case 'receipt.verified': {
          const r = e.receipt
          common.onReceipt?.({
            ticketId: r.ticket_id,
            actualInputTokens: r.actual_input_count,
            actualOutputTokens: r.actual_output_count,
            cachedInputTokens: r.cached_input_count,
            microUsdcCharged: r.amount_charged,
          })
          break
        }
        case 'response.started':
          streaming = e.streaming
          break
        case 'frame': {
          if (!e.sealed) break
          const frame = parseFrame(e.data)
          if (frame === null) break
          lastFrame = frame
          if (!streaming) images = imagesOf(frame.data)
          else if (frame.type === 'response.zs_image.completed') {
            images = imagesOf(frame.response?.data)
          }
          break
        }
        case 'image.progress':
          if (e.max <= 0) break
          common.onImageProgress?.({
            value: e.value,
            max: e.max,
            node: typeof lastFrame?.node === 'string' ? lastFrame.node : undefined,
          })
          break
        case 'image.partial':
          common.onImagePartial?.({ b64: e.b64, mime: e.mime === '' ? undefined : e.mime })
          break
      }
    }
  } catch (err) {
    // The image arrived and was paid for; only the tail behind it (the
    // receipt) was lost, so the image is still the answer.
    const tailLost = err instanceof ZsError && err.kind === 'interrupted' && !common.signal.aborted
    if (!(tailLost && images.length > 0)) {
      throw err instanceof ZsError ? fromZsError(err) : err
    }
    console.warn('[zs/image] stream broke after the image arrived', { code: err.code })
  } finally {
    if (paidTicketId !== null) common.onRoundEnded?.(paidTicketId)
    if (common.onSettleSubmitted) reportSettle(stream, common.onSettleSubmitted)
  }
  if (images.length === 0) {
    throw new Error(`${spec.label} response: no images returned`)
  }
  return images
}
