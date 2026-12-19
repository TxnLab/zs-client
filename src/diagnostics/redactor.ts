// Schema-aware redactor for diagnostic bundles.
//
// Two responsibilities:
//
//   1. Per-category content redaction. Each of the four toggles controls
//      one family of paths in the captured record. When the toggle is
//      off, the path's body is replaced with `<redacted: N chars>`. When
//      the toggle is on, the body is preserved verbatim. Structural
//      fields — roles, operator id, ticket envelope, receipt envelope,
//      signatures, timing, terminal reason, error-catalog payloads, the
//      `<current_date>...</current_date>` tag — always survive.
//
//   2. Structural auth-material denylist. Any object key whose name
//      matches the `AUTH_MATERIAL_KEY_REGEX` is removed entirely from
//      the output regardless of toggle state. The wire body today has
//      no such fields by design; the denylist is defensive against
//      future additions. Tests assert the denylist's behaviour
//      independent of toggles.

import type { JournalEvent } from './journal-store'
import type { DiagnosticRecord } from './report-store'

export interface RedactionToggles {
  messageContent: boolean
  summaryBodies: boolean
  toolArgs: boolean
  toolResults: boolean
}

// Default: redact every content-flavoured category. Structural shape is
// always visible because no toggle gates it.
export const DEFAULT_TOGGLES: RedactionToggles = {
  messageContent: false,
  summaryBodies: false,
  toolArgs: false,
  toolResults: false,
}

// Field-name denylist. Any path whose terminal key (string property name
// or array index labelled by the parent key) matches this regex is
// omitted entirely from the redactor output regardless of toggle state.
// Match is case-insensitive. The regex is intentionally broad — every
// alternation guards against a future field shape that today doesn't
// exist.
export const AUTH_MATERIAL_KEY_REGEX =
  /(passkey|credential|private_?key|root_?key|seed|mnemonic|session_?key|secret)/i

const REDACTED_PLACEHOLDER = (n: number): string => `<redacted: ${n} chars>`

// Fixed-width, unlike REDACTED_PLACEHOLDER — see the action.icons arm below
// for why an icon's length must not survive redaction.
const REDACTED_ICON = '<redacted: favicon>'

// `<previous_conversation_summary>` body marker. The opening + closing
// tags survive — the body between them is replaced with a placeholder
// when the `summaryBodies` toggle is off. This is the load-bearing case
// for the "see the XML tag construction with content blanked" use case.
const PREV_SUMMARY_PATTERN =
  /(<previous_conversation_summary>)([\s\S]*?)(<\/previous_conversation_summary>)/g

function redactSummaryBodyInString(text: string): string {
  return text.replace(PREV_SUMMARY_PATTERN, (_match, open, body, close) => {
    const trimmed = String(body).replace(/^\n|\n$/g, '')
    return `${open}\n${REDACTED_PLACEHOLDER(trimmed.length)}\n${close}`
  })
}

// Walks an arbitrary JSON-shaped value and strips any object property
// whose name matches the denylist regex. Returns a deeply-cloned shape
// so later content-redaction passes operate on a fresh tree.
function stripAuthMaterialAndClone(value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (Array.isArray(value)) {
    return value.map((v) => stripAuthMaterialAndClone(v))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (AUTH_MATERIAL_KEY_REGEX.test(k)) continue
      out[k] = stripAuthMaterialAndClone(v)
    }
    return out
  }
  // primitive
  return value
}

// Redact the base64 payload of an `input_image` data URL. The canonical
// wire form is `data:<mime>;base64,<b64>` (response-item.ts). Keep the
// `data:<mime>;base64,` prefix — it's structural (it tells a tester the
// part was e.g. a PNG, mirroring how `<previous_conversation_summary>`
// keeps its tags) — and blank only the base64 bytes. A non-data-URL
// string (e.g. a remote http(s) URL) is replaced whole.
function redactImageUrlValue(url: string): string {
  const prefix = /^data:[^;,]*;base64,/.exec(url)?.[0]
  if (prefix) {
    return `${prefix}${REDACTED_PLACEHOLDER(url.length - prefix.length)}`
  }
  return REDACTED_PLACEHOLDER(url.length)
}

// Redact an `image_url` field, returning the redacted value in the same
// shape. Both the flat Responses-API string form (`'data:...'`) and the
// Chat-Completions nested object form (`{ url: 'data:...' }`) are handled;
// anything else (incl. an array, which `typeof === 'object'` would
// otherwise mangle via spread) passes through untouched. Shared by both
// the request-side part walk and the response-event walk so the two can't
// drift on which forms they cover.
function redactImageUrlField(imageUrl: unknown): unknown {
  if (typeof imageUrl === 'string') return redactImageUrlValue(imageUrl)
  if (imageUrl && typeof imageUrl === 'object' && !Array.isArray(imageUrl)) {
    const iu = { ...(imageUrl as Record<string, unknown>) }
    if (typeof iu.url === 'string') {
      iu.url = redactImageUrlValue(iu.url as string)
    }
    return iu
  }
  return imageUrl
}

// Redact the data-bearing fields on a single content part, returning a
// shallow clone. Covers `text` (input_text / output_text) and the
// `image_url` carried by `input_image` parts — the latter holds the full
// `data:<mime>;base64,<b64>` image payload and previously leaked through
// untouched because only `text` was redacted.
function redactPartMedia(part: unknown): unknown {
  if (!part || typeof part !== 'object') return part
  const p = { ...(part as Record<string, unknown>) }
  if (typeof p.text === 'string') {
    p.text = REDACTED_PLACEHOLDER((p.text as string).length)
  }
  if ('image_url' in p) {
    p.image_url = redactImageUrlField(p.image_url)
  }
  return p
}

// Redact message content (`messageContent` toggle off). The `content`
// field on `request.input[*]` is either a string (cheap-path text
// message) or an array of content parts. String content is replaced
// verbatim with the placeholder; part arrays walk each part via
// `redactPartMedia` so both text and image payloads are blanked.
function redactContent(content: unknown): unknown {
  if (typeof content === 'string') {
    return REDACTED_PLACEHOLDER(content.length)
  }
  if (Array.isArray(content)) {
    return content.map((part) => redactPartMedia(part))
  }
  return content
}

// Walk `request.input[*]` and apply per-category toggles.
function redactRequestInput(input: unknown, toggles: RedactionToggles): unknown {
  if (!Array.isArray(input)) return input
  return input.map((item) => {
    if (!item || typeof item !== 'object') return item
    const it = { ...(item as Record<string, unknown>) }
    const role = it.role
    const type = it.type
    const isMessage = role === 'user' || role === 'assistant' || role === 'system'

    if (isMessage && 'content' in it) {
      let content = it.content
      // `summaryBodies` only meaningfully applies to the composed
      // system message — but a single string-content message is the
      // shape that carries the `<previous_conversation_summary>` tag.
      // Walk the string regardless of role so the tag's body is
      // blanked everywhere it appears.
      if (!toggles.summaryBodies && typeof content === 'string') {
        content = redactSummaryBodyInString(content)
      }
      if (!toggles.messageContent) {
        content = redactContent(content)
      }
      it.content = content
    }

    // Tool-call shape (`type: 'function_call'`) carries `arguments` as a
    // JSON string. Tool-result shape (`type: 'function_call_output'`)
    // carries `output` (string or content parts).
    if (type === 'function_call' && !toggles.toolArgs) {
      const args = it.arguments
      if (typeof args === 'string') {
        it.arguments = REDACTED_PLACEHOLDER(args.length)
      }
    }
    if (type === 'function_call_output' && !toggles.toolResults) {
      const output = it.output
      if (typeof output === 'string') {
        it.output = REDACTED_PLACEHOLDER(output.length)
      } else if (Array.isArray(output)) {
        it.output = output.map((part) => redactPartMedia(part))
      }
    }
    return it
  })
}

// zs image-tool marker item types. The node emits each generated image
// as a `zs_image_generation_call` / `zs_image_edit_call` marker item
// (proto/go/tools/tool_effects.go; consumed by stream/pipeline.ts's
// `IMAGE_MARKER_ITEM_TYPES`) on `response.output_item.done` / the final
// `response.completed`, carrying the image base64 in `results` (all
// images) with a `result` fallback (first image, older nodes) plus an
// `output_format` mime hint. Matched by prefix/suffix so future
// `zs_image_*_call` variants stay covered.
const IMAGE_MARKER_ITEM_TYPE = /^zs_image_[a-z_]+_call$/

// Recursively redact data-bearing fields on shape-tagged content parts:
// `text` (`type: 'output_text' | 'input_text'`), the `image_url` data URL
// on `input_image` parts, and the generated-image base64 (`result` /
// `results`) on image-tool marker items. Both `response.output_item.*` and
// `response.completed` carry the assistant's reply inside nested
// `content` / `output` arrays whose entries have these shapes — without
// this walk, the final assembled text (and any image payload) leaks
// through every time even though the streamed `delta`s were redacted.
// Unlike `input_image`'s data URL, marker `result`/`results` are bare
// base64 with no structural prefix, so the whole value is replaced; the
// `output_format` mime hint is structural and survives.
//
// MAINTENANCE: this walk is keyed on known field names (`text`,
// `image_url`, `result`, `results`) — there's no name-based base64
// backstop like `AUTH_MATERIAL_KEY_REGEX`. If proto adds a new
// image/binary-bearing event or field (e.g. a `partial_image_b64`
// streaming event), extend this walk or it leaks silently.
function redactTextPartsInPlace(value: unknown): void {
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const v of value) redactTextPartsInPlace(v)
    return
  }
  const obj = value as Record<string, unknown>
  if (
    (obj.type === 'output_text' ||
      obj.type === 'input_text' ||
      obj.type === 'reasoning_text' ||
      obj.type === 'summary_text') &&
    typeof obj.text === 'string'
  ) {
    obj.text = REDACTED_PLACEHOLDER((obj.text as string).length)
  }
  if (obj.type === 'input_image' && 'image_url' in obj) {
    obj.image_url = redactImageUrlField(obj.image_url)
  }
  if (typeof obj.type === 'string' && IMAGE_MARKER_ITEM_TYPE.test(obj.type)) {
    if (typeof obj.result === 'string') {
      obj.result = REDACTED_PLACEHOLDER((obj.result as string).length)
    }
    if (Array.isArray(obj.results)) {
      obj.results = obj.results.map((r) =>
        typeof r === 'string' ? REDACTED_PLACEHOLDER(r.length) : r,
      )
    }
  }
  for (const v of Object.values(obj)) redactTextPartsInPlace(v)
}

// Walk a single decoded SSE event and apply per-category toggles. We
// preserve the event's `type` and any envelope fields (timing, op id,
// signatures, error catalogue payloads) — only content-flavoured
// payloads redact.
function redactResponseEvent(event: unknown, toggles: RedactionToggles): unknown {
  if (!event || typeof event !== 'object') return event
  // Deep-clone so we can mutate without disturbing the caller's input
  // (the auth-material strip cloned the top level, but nested
  // `item.content[*]` objects are still shared references).
  const ev = JSON.parse(JSON.stringify(event)) as Record<string, unknown>
  const type = ev.type

  if (!toggles.messageContent) {
    // Streaming text deltas.
    if (
      type === 'response.output_text.delta' ||
      type === 'response.reasoning_text.delta' ||
      type === 'response.reasoning_summary_text.delta'
    ) {
      if (typeof ev.delta === 'string') {
        ev.delta = REDACTED_PLACEHOLDER((ev.delta as string).length)
      }
    }

    // Stream-finalised text — `response.output_text.done` carries the
    // accumulated string as a top-level `text` field. Same shape for
    // `response.reasoning_text.done` and the reasoning-summary variant
    // if they ride here.
    if (
      type === 'response.output_text.done' ||
      type === 'response.reasoning_text.done' ||
      type === 'response.reasoning_summary_text.done'
    ) {
      if (typeof ev.text === 'string') {
        ev.text = REDACTED_PLACEHOLDER((ev.text as string).length)
      }
    }

    // Intermediate image preview frames (`response.zs_image.partial`) carry
    // base64 image bytes at the top level — image CONTENT, redact like the
    // final marker's `result`. The `mime` hint is structural and survives.
    if (type === 'response.zs_image.partial' && typeof ev.partial_image_b64 === 'string') {
      ev.partial_image_b64 = REDACTED_PLACEHOLDER((ev.partial_image_b64 as string).length)
    }

    // Message-envelope events. `response.output_item.added` /
    // `.done` carry `item.content[*]`; `response.completed` carries
    // `response.output[*].content[*]`. Both have the same `output_text`
    // shape — walk and redact in place.
    if (
      type === 'response.output_item.added' ||
      type === 'response.output_item.done' ||
      type === 'response.completed' ||
      type === 'response.created' ||
      type === 'response.in_progress' ||
      type === 'response.failed'
    ) {
      redactTextPartsInPlace(ev.item)
      redactTextPartsInPlace(ev.response)
    }

    // Part-scoped events carry the completed content block in `ev.part`
    // (e.g. `{ type: 'output_text', text, annotations }` for content_part,
    // `{ type: 'reasoning_text', text }` for reasoning_part). Nothing
    // else walks `ev.part`, so without this the part-event text — which
    // restates the same content the deltas and `*.done` events already
    // redact — ships unredacted in content-excluded bundles.
    if (
      type === 'response.content_part.added' ||
      type === 'response.content_part.done' ||
      type === 'response.reasoning_part.added' ||
      type === 'response.reasoning_part.done'
    ) {
      redactTextPartsInPlace(ev.part)
    }
  }

  // Tool-call argument streaming.
  if (!toggles.toolArgs) {
    if (type === 'response.function_call_arguments.delta') {
      if (typeof ev.delta === 'string') {
        ev.delta = REDACTED_PLACEHOLDER((ev.delta as string).length)
      }
    }
    if (type === 'response.function_call_arguments.done') {
      if (typeof ev.arguments === 'string') {
        ev.arguments = REDACTED_PLACEHOLDER((ev.arguments as string).length)
      }
    }
  }

  // Built-in tool round `action` (proto 9.4+, SPEC §5.3.1). These frames
  // are the one place a server-side round's inputs and outputs surface
  // client-side, and they are NOT covered by the function_call_* arms above
  // — those match different type strings. Without this, a shared bundle
  // leaks the search query and every URL consulted even with both toggles
  // off. `action.query` is the round's argument (toolArgs); `action.sources`
  // is what it found (toolResults); `action.type` is structural and stays.
  // `action.icons` is both at once — image bytes keyed by hostname — and is
  // handled under toolResults alongside sources.
  if (type === 'response.zs_tool_call.in_progress' || type === 'response.zs_tool_call.completed') {
    const action = ev.action as Record<string, unknown> | undefined
    if (action && typeof action === 'object') {
      if (!toggles.toolArgs) {
        if (typeof action.query === 'string') {
          action.query = REDACTED_PLACEHOLDER((action.query as string).length)
        }
        // A web_read's URL is the round's argument, not a result.
        if (typeof action.url === 'string') {
          action.url = REDACTED_PLACEHOLDER((action.url as string).length)
        }
      }
      // Redact each entry's url in place rather than replacing the array:
      // same shape in, same shape out (matching how image `results` is
      // handled above), the source COUNT stays visible — which is the part
      // that's useful when reading a bundle — and each placeholder's char
      // count describes the string it replaced instead of the array length.
      if (!toggles.toolResults && Array.isArray(action.sources)) {
        action.sources = (action.sources as unknown[]).map((s) => {
          if (!s || typeof s !== 'object') return s
          const src = s as Record<string, unknown>
          if (typeof src.url !== 'string') return s
          return { ...src, url: REDACTED_PLACEHOLDER(src.url.length) }
        })
      }
      // `action.icons` (SPEC §5.3.1) is base64 image CONTENT — the same class
      // as `partial_image_b64` above — but its KEYS are the hostnames the
      // round consulted, so leaving them while redacting sources[].url would
      // reopen exactly the hole this arm closes. Re-key by index and blank
      // each payload: the shape and icon count survive, the hosts and bytes
      // do not, and `mime` stays because it is structural like `action.type`.
      //
      // This is the ONE place that does not use the file's length-preserving
      // REDACTED_PLACEHOLDER, and the deviation is the point. A favicon is a
      // fixed, public, per-site blob, so its exact byte length is a selector:
      // `(mime, length)` against a precomputed table of site favicons
      // re-identifies the very hosts this arm just removed, and the ordered
      // icon count narrows it further. Elsewhere a length describes a string
      // nobody can look up; here it describes a file anyone can download.
      if (!toggles.toolResults && action.icons && typeof action.icons === 'object') {
        const icons = action.icons as Record<string, unknown>
        const out: Record<string, unknown> = {}
        Object.values(icons).forEach((v, i) => {
          if (!v || typeof v !== 'object') {
            out[String(i)] = v
            return
          }
          const ic = v as Record<string, unknown>
          out[String(i)] = typeof ic.data_b64 === 'string' ? { ...ic, data_b64: REDACTED_ICON } : ic
        })
        action.icons = out
      }
    }
  }

  // Tool result frames: opaque enough that we redact under toolResults.
  if (
    !toggles.toolResults &&
    (type === 'response.tool_result' || type === 'response.function_call_output')
  ) {
    if (typeof ev.output === 'string') {
      ev.output = REDACTED_PLACEHOLDER((ev.output as string).length)
    }
  }

  return ev
}

export function redact(record: DiagnosticRecord, toggles: RedactionToggles): DiagnosticRecord {
  // Pass 1: strip auth-material keys structurally from every nested
  // object across both `request` and `responseEvents`. The clone also
  // detaches the working tree from the live buffer so per-category
  // mutations don't bleed back.
  const safeRequest = stripAuthMaterialAndClone(record.request) as Record<string, unknown> | unknown
  const safeEvents = (stripAuthMaterialAndClone(record.responseEvents) ?? []) as unknown[]

  // Pass 2: per-category content redaction.
  let request: unknown = safeRequest
  if (request && typeof request === 'object') {
    const req = request as Record<string, unknown>
    if ('input' in req) {
      req.input = redactRequestInput(req.input, toggles)
    }
    // Image-generation request shape (`{model, prompt, n}`). The user's prompt is the
    // content-flavoured field on this surface — same class as
    // `request.input[*].content` on the text path, gated by the same
    // toggle. Other top-level fields (`model`, `n`) are structural and
    // always survive.
    if (!toggles.messageContent && typeof req.prompt === 'string' && !('input' in req)) {
      req.prompt = REDACTED_PLACEHOLDER((req.prompt as string).length)
    }
    request = req
  }
  const responseEvents = Array.isArray(safeEvents)
    ? safeEvents.map((ev) => redactResponseEvent(ev, toggles))
    : []

  return {
    id: record.id,
    capturedAt: record.capturedAt,
    conversationId: record.conversationId,
    request,
    responseEvents,
    terminalState: record.terminalState,
  }
}

// Payload keys that carry an error's own text.
const JOURNAL_FREE_TEXT_KEYS = ['message', 'cause'] as const

// Journal events are shape-only by contract, but an error's text is whatever a
// thrown value says, and can quote the input that broke it. With content off,
// that text goes, and so does its copy in the stack's header (V8 prints
// `Name: message` above the first frame). Frames, names and codes survive.
export function redactJournalEvent(event: JournalEvent, includeContent: boolean): JournalEvent {
  if (includeContent) return event
  const payload = event.payload ? { ...event.payload } : undefined
  const texts: string[] = []
  for (const key of JOURNAL_FREE_TEXT_KEYS) {
    const value = payload?.[key]
    if (payload && typeof value === 'string') {
      texts.push(value)
      payload[key] = REDACTED_PLACEHOLDER(value.length)
    }
  }
  let stack = event.stack
  if (stack) {
    const firstFrame = stack.search(/\n\s+at /)
    let head = firstFrame === -1 ? stack : stack.slice(0, firstFrame)
    const frames = firstFrame === -1 ? '' : stack.slice(firstFrame)
    for (const t of texts) {
      if (t) head = head.split(t).join('<redacted>')
    }
    stack = head + frames
  }
  return { ...event, payload, stack }
}
