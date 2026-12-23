// Discriminated union mirroring the Responses API's `output_item` vocabulary.
// The slice stores Responses-shape items directly instead of translating at
// the SDK seam.

export type ResponseItem =
  TextItem | ReasoningItem | ToolCallItem | ZsToolCallItem | ImageItem | DocumentItem

// Indices are into the owning TextItem's `text`. `sourceTool` is unread today,
// kept for grouping citations by tool.
export interface Annotation {
  url: string
  title: string
  sourceTool?: string
  startIndex: number
  endIndex: number
}

export interface TextItem {
  type: 'text'
  id: string
  text: string
  annotations: Annotation[]
}

// When a step ran, as ISO stamps the listener supplies (reducers never read the
// clock). Reasoning shows its duration ("Thought for 3s"); tool steps keep
// theirs for run totals. Optional and absent on every row written before they
// existed, so no DB_VERSION bump; a step that never reached its end stamp gets
// the turn's `terminatedAt`. Never sent to the model: replay builds wire items
// field by field.
export interface StepTiming {
  startedAt?: string
  endedAt?: string
}

export interface ReasoningItem extends StepTiming {
  type: 'reasoning'
  id: string
  text: string
}

export interface ToolCallItem extends StepTiming {
  type: 'tool_call'
  id: string
  name: string
  arguments: string
  // A client-executed tool's saved result (stream/client-tools.ts `saveOutput`),
  // set once the app has run the call. Persisted with the message so a
  // follow-up turn still sees where an answer's numbers came from; replayed as
  // a function_call pair, or as an app record when the tool isn't offered
  // (demoteUnofferedToolCalls). Absent on every other tool call and on rows
  // written before it existed, so no DB_VERSION bump.
  callId?: string
  output?: string
  // A connector call that ended without its result reaching the model: the
  // user denied it, didn't send its result, or didn't answer in time; or a
  // limit kept it from running (`limit`: calls, rounds, time, rate limit or
  // balance; `budget`: the turn's reading budget). A word, never content; it
  // keeps a reloaded thread from claiming the lookup ran. Absent on every call
  // that ran (and on all others), so no DB_VERSION bump.
  connectorDecision?: 'denied' | 'not-sent' | 'expired' | 'not-run' | 'limit' | 'budget'
}

// A node-side built-in tool round (e.g. zs_web_search). No streamed arguments,
// only `in_progress` → `completed` status frames.
export interface ZsToolCallItem extends StepTiming {
  type: 'zs_tool_call'
  id: string
  callId: string
  tool: string
  status: 'in_progress' | 'completed'
  // Image rounds only, from `response.zs_image.progress`. `node` is an
  // advisory stage label.
  progress?: { value: number; max: number; node?: string }
  // Latest low-res preview from `response.zs_image.partial`.
  preview?: { dataUrl: string }
  // SPEC §5.3.1, proto 9.4. Must stay optional: older nodes, tools with nothing
  // to show and unparsed arguments all omit it, as do rows stored before it
  // (hence no DB_VERSION bump). `zs_web_read` sends its URL only on
  // `completed`, and only if the provenance gate let the fetch happen, so a URL
  // here means "this page was fetched", never "the model asked for it".
  action?: ZsToolCallAction
}

// Mirrors the wire `action` object (SPEC §5.3.1), which in turn mirrors
// OpenAI's `web_search_call.action`. `sources` carries URLs only — titles
// arrive separately as url_citation annotations, so a renderer wanting a
// labelled source joins the two by URL.
export interface ZsToolCallAction {
  type: 'search' | 'open_page'
  query?: string
  url?: string
  sources?: Array<{ url: string }>
}

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
export type ImageDetail = 'auto' | 'low' | 'high'
export type ImageSource = 'pasted' | 'generated'

export interface ImageItem {
  type: 'image'
  id: string
  mime: ImageMime
  // Also sent as-is as `input_image.image_url`.
  dataUrl: string
  detail?: ImageDetail
  // Absent on rows stored before image generation; read it as 'pasted'.
  source?: ImageSource
}

// An attachment extracted to text in the browser (extract-document.ts). Unlike
// ImageItem it keeps no original bytes: the model only ever gets the text.
// `bytes` is the file's size, for the chip.
export type DocumentMime =
  | 'application/pdf'
  | 'text/markdown'
  | 'text/plain'
  | 'text/html'
  | 'text/csv'
  | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  | 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

export interface DocumentItem {
  type: 'document'
  id: string
  name: string
  mime: DocumentMime
  text: string
  bytes: number
  /** Set only on the transient wire copies rung-2 retrieval builds
   *  (src/rag/apply-retrieval.ts), never stored — the listener frames them and
   *  discards them. Absent means `text` is the whole file. */
  view?: DocumentView
}

/** What a transient DocumentItem shows instead of the whole file.
 *  `reference`: an attachment stub or duplicate pointer, left where the file
 *  was attached. `excerpts`: the passages selected for one user turn, carried
 *  with that turn's message (see `applyDocumentRetrieval`). `table-card`: the
 *  profile of a routed CSV/XLSX table, carried with the latest turn only. */
export type DocumentView = 'reference' | 'excerpts' | 'table-card'

// Shared by the wire mapper and the token estimator, which must agree
// byte-for-byte. Dropping `"` from the name is cosmetic, not a security
// boundary. `view` stops the model reading an excerpt as a short or broken file.
export function frameDocument(item: DocumentItem): string {
  const name = item.name.replace(/"/g, '')
  const view = item.view ? ` view="${item.view}"` : ''
  return `<document name="${name}"${view}>\n${item.text}\n</document>`
}

// Kept out of extractTextContent so `<document>` blocks never reach titles,
// summaries or the composer draft.
export function documentsWireText(items: ResponseItem[]): string {
  return items
    .filter((it): it is DocumentItem => it.type === 'document')
    .map(frameDocument)
    .join('\n\n')
}

// A saved client-tool result the model can't be shown as a real call this
// request — the tool isn't in tools[] (summariser, a no-tool model, the table
// gone), and strict upstreams reject call history for a tool they weren't
// given. demoteUnofferedToolCalls carries it in a user-role message instead.
// Never in assistant text: a model that sees result blocks in its own earlier
// messages writes new ones with invented numbers instead of calling the tool
// (seen with Gemma-4-26B). The tag is deliberately not `tool_result`, the
// shape those old replays taught.
const TOOL_RECORD_NOTE =
  'The app ran this call and recorded its result; it was not written by the user.'
function toolRecordHead(name: string, args: string): string {
  return `<app_record tool="${name.replace(/"/g, '')}">\n${TOOL_RECORD_NOTE}\ncall: ${args}\nresult:\n`
}
const TOOL_RECORD_TAIL = '\n</app_record>'

export function frameToolRecord(call: { name: string; arguments: string; output: string }): string {
  return toolRecordHead(call.name, call.arguments) + call.output + TOOL_RECORD_TAIL
}

/** Characters a replayed function_call adds when priced as its record; the
 *  output contributes its own length. Together they are the record's length, so
 *  the estimator prices a pair the same whichever shape the pipeline sends. */
export function toolRecordFramingLength(name: string, args: string): number {
  return toolRecordHead(name, args).length + TOOL_RECORD_TAIL.length
}

type SavedToolCall = ToolCallItem & { callId: string; output: string }
function isSavedToolCall(it: ResponseItem): it is SavedToolCall {
  return it.type === 'tool_call' && it.output !== undefined && it.callId !== undefined
}

// Replayed in place of a turn whose saved results have no answer after them
// (the model kept querying): a tool result followed straight by the next user
// message breaks strict chat templates.
export const NO_ANSWER_MARKER = '[No answer was given.]'

// Replayed after an answer cut at an imitated result, so a follow-up ("are you
// sure?") doesn't read the invented numbers as its own earlier finding.
export const IMITATED_ANSWER_NOTE =
  '[Rest of this answer removed by the app: it contained a tool result the model wrote itself, so its numbers were not computed.]'

// A result block the model wrote into its answer instead of calling the tool —
// either shape the app has ever replayed. The text item is cut from there to its
// end, not just the block: the prose after it is built from the invented numbers. Code spans
// are not exempt; a hidden legitimate example is cheaper than a shown fake.
const IMITATED_RESULT_OPEN_RE = /<(?:tool_result|app_record)\b/
const IMITATED_RESULT_OPENERS = ['<tool_result', '<app_record']

// What the user sees where an answer is cut (message view, Markdown export).
export const IMITATED_RESULT_NOTICE =
  "The model wrote a query result itself instead of running the query, so these numbers weren't computed. Regenerate to try again."

export function truncateAtImitatedToolResult(
  text: string,
  opts: { partialTail?: boolean } = {},
): { text: string; imitated: boolean } {
  const open = text.search(IMITATED_RESULT_OPEN_RE)
  if (open !== -1) return { text: text.slice(0, open), imitated: true }
  // Streaming: hide a trailing prefix of an opener (`<tool_r`) until the next
  // delta shows whether it is one. From 3 chars, as stripTitleSentinel does, so
  // prose ending in `<` is never clipped.
  if (opts.partialTail) {
    const lt = text.lastIndexOf('<')
    if (lt !== -1 && text.length - lt >= 3) {
      const tail = text.slice(lt)
      if (IMITATED_RESULT_OPENERS.some((o) => o.startsWith(tail))) {
        return { text: text.slice(0, lt), imitated: false }
      }
    }
  }
  return { text, imitated: false }
}

// Extra text the token estimator prices for an assistant turn beyond its
// display text: each saved result as its record, and the no-answer marker the
// replay adds when nothing else survives. Mirrors assistantReplay.
export function toolResultsWireText(items: ResponseItem[]): string {
  const saved = items.filter(isSavedToolCall)
  if (saved.length === 0) return ''
  const records = saved.map(frameToolRecord).join('')
  const answered = replayedAnswerParts(items).length > 0 || items.some((it) => it.type === 'image')
  return answered ? records : records + NO_ANSWER_MARKER
}

// Some models leak their scratchpad into the text channel as inline tags
// (`<thought>`, `<think>`, `<thinking>`), and at least one
// (`belt/gemma-4-26b-a4b-uncensored`) does so even while filling the reasoning
// channel correctly. Stripped where text leaves the slice (render, clipboard,
// replay); stored items stay verbatim. An unclosed open tag hides everything
// after it so a half-streamed thought never flashes. Code spans are skipped so
// a documentation example of the tag survives.
const INLINE_REASONING_TAGS = ['thought', 'think', 'thinking'] as const
const CLOSED_REASONING_BLOCK_RE = new RegExp(
  `<(${INLINE_REASONING_TAGS.join('|')})>[\\s\\S]*?<\\/\\1>\\s*`,
  'gi',
)
const OPEN_REASONING_TAG_RE = new RegExp(`<(${INLINE_REASONING_TAGS.join('|')})>`, 'i')
// Same shape as `CODE_SPLIT_RE` in citation-render.ts: odd slots are code,
// even slots prose. Keep the two in sync.
const REASONING_STRIP_CODE_SPLIT_RE = /(```[\s\S]*?```|`[^`\n]*`)/g

function stripFromProseSegment(seg: string): string {
  let out = seg.replace(CLOSED_REASONING_BLOCK_RE, '')
  const open = out.match(OPEN_REASONING_TAG_RE)
  if (open && open.index !== undefined) out = out.slice(0, open.index)
  return out
}

export function stripInlineReasoningTags(text: string): string {
  if (text.length === 0) return text
  const segments = text.split(REASONING_STRIP_CODE_SPLIT_RE)
  return segments.map((seg, i) => (i % 2 === 1 ? seg : stripFromProseSegment(seg))).join('')
}

// DeepSeek-R1's chat template leaks its tool-call control tokens into the text
// channel even though the operator also parses them into a ZsToolCallItem. The
// delimiters are U+FF5C and U+2581, not ASCII `|` and `_`. Presentation-only,
// like stripInlineReasoningTags, but this one does NOT skip code fences: the
// leaked span wraps its JSON args in a fence, which would shield them. An
// unclosed opener hides the rest so a half-streamed span never flashes.
const TOOL_CALLS_OPENER = '<｜tool▁calls▁begin｜>'
const CLOSED_TOOL_CALLS_BLOCK_RE = /<｜tool▁calls▁begin｜>[\s\S]*?<｜tool▁calls▁end｜>\s*/g

export function stripToolCallDelimiters(text: string): string {
  if (text.length === 0) return text
  let out = text.replace(CLOSED_TOOL_CALLS_BLOCK_RE, '')
  const open = out.indexOf(TOOL_CALLS_OPENER)
  if (open !== -1) out = out.slice(0, open)
  return out
}

// What stripInlineReasoningTags removes. A render fallback for a model whose
// whole reply is an inline scratchpad, classically GLM's `<think>` running out
// of output tokens before it closes: the strip leaves `''`, and without this
// the user sees a blank bubble for thinking they paid for.
const CLOSED_REASONING_CAPTURE_RE = new RegExp(
  `<(${INLINE_REASONING_TAGS.join('|')})>([\\s\\S]*?)<\\/\\1>`,
  'gi',
)
const OPEN_REASONING_TAIL_RE = new RegExp(
  `<(?:${INLINE_REASONING_TAGS.join('|')})>([\\s\\S]*)$`,
  'i',
)

function reasoningFromProseSegment(seg: string): string {
  const parts: string[] = []
  CLOSED_REASONING_CAPTURE_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = CLOSED_REASONING_CAPTURE_RE.exec(seg)) !== null) {
    if (m[2].trim().length > 0) parts.push(m[2].trim())
  }
  const withoutClosed = seg.replace(CLOSED_REASONING_BLOCK_RE, '')
  const tail = withoutClosed.match(OPEN_REASONING_TAIL_RE)
  if (tail && tail[1].trim().length > 0) parts.push(tail[1].trim())
  return parts.join('\n\n')
}

export function extractInlineReasoning(text: string): string {
  if (text.length === 0) return ''
  const segments = text.split(REASONING_STRIP_CODE_SPLIT_RE)
  return segments
    .map((seg, i) => (i % 2 === 1 ? '' : reasoningFromProseSegment(seg)))
    .filter((s) => s.length > 0)
    .join('\n\n')
}

/** The picture with this id anywhere in a chat. Pass every message, compacted
 *  ones included: folding a turn into a summary keeps its pictures. */
export function findImageItem(
  messages: readonly { items: readonly ResponseItem[] }[],
  id: string,
): ImageItem | null {
  for (const m of messages) {
    for (const it of m.items) {
      if (it.type === 'image' && it.id === id) return it
    }
  }
  return null
}

// Joined with a paragraph break, not `''`: a tool round splits one reply into
// TextItems before and after the call, and a bare join glues the words at the
// seam together.
export function extractTextContent(items: ResponseItem[]): string {
  const parts: string[] = []
  for (const it of items) {
    if (it.type === 'text') parts.push(stripToolCallDelimiters(stripInlineReasoningTags(it.text)))
  }
  return parts.join('\n\n')
}

// Shared so the submit-time placeholder (slice.userMessageSubmitted) and the
// model-title guard (listeners.startAssistantTurn) derive the same value.
export function deriveHeuristicTitle(items: ResponseItem[]): string | null {
  const derived = extractTextContent(items).slice(0, 40).trim()
  return derived.length > 0 ? derived : null
}

// On a conversation's first turn the model is asked to end its reply with
// `<<<ZS_TITLE: title>>>`, stripped before the message is persisted. This
// STRICT matcher backs the always-on display strip, so it stays anchored at
// end-of-string and must never cut prose that merely quotes the token. The
// closer is optional (`>*`) because models drop it.
const TITLE_SENTINEL_RE = /\s*<<<ZS_TITLE:\s*([^\n>]*?)\s*>*\s*$/
const TITLE_SENTINEL_OPENER = '<<<ZS_TITLE:'

// Some models drop the label (`<<<Generate calico cat image>>>`, seen on a Qwen
// fine-tune). Bare brackets can be real content, so this is narrow: exactly
// three brackets each side (git conflict markers have seven), one short line,
// end-anchored, first-turn lenient pass only.
const BARE_TITLE_SENTINEL_RE = /\s*(?<!<)<<<(?!<)\s*([^\n<>]{1,80}?)\s*>>>\s*$/

// The label is our own reserved token, so on the first turn everything from
// its last occurrence onward can go, which also clears trailing junk after the
// sentinel (`…>>>\n<function_results>…`, seen on glm-5.2).
function extractLabeledTitleToEof(text: string): { title: string; rest: string } | null {
  const idx = text.lastIndexOf(TITLE_SENTINEL_OPENER)
  if (idx === -1) return null
  const after = text.slice(idx + TITLE_SENTINEL_OPENER.length)
  const title = after.split('\n', 1)[0].split('>', 1)[0].trim()
  if (title.length === 0) return null
  return { title, rest: text.slice(0, idx).replace(/\s+$/, '') }
}

// `lenient` only on the first-turn terminal path, where a title was asked for
// and aggressive recovery can't eat prose from a later turn.
export function extractTitleSentinel(
  text: string,
  opts: { lenient?: boolean } = {},
): { title: string; rest: string } | null {
  const match = text.match(TITLE_SENTINEL_RE)
  if (match && match.index !== undefined) {
    const title = match[1].trim()
    if (title.length > 0) return { title, rest: text.slice(0, match.index) }
  }
  if (!opts.lenient) return null
  const labeled = extractLabeledTitleToEof(text)
  if (labeled) return labeled
  // Else an empty `<<<ZS_TITLE: >>>` would read as a bare title "ZS_TITLE:".
  if (!text.includes('ZS_TITLE')) {
    const bare = text.match(BARE_TITLE_SENTINEL_RE)
    if (bare && bare.index !== undefined) {
      const title = bare[1].trim()
      if (title.length > 0) return { title, rest: text.slice(0, bare.index) }
    }
  }
  return null
}

export function normalizeGeneratedTitle(raw: string): string | null {
  let t = raw.trim()
  // Period before and after unquoting: models write both `"Title".` and `"Title."`.
  t = t.replace(/\.$/, '').trim()
  const quoted = t.match(/^(['"“”‘’])([\s\S]*)\1$/) ?? t.match(/^["'“‘]([\s\S]*)["'”’]$/)
  if (quoted) t = (quoted[2] ?? quoted[1]).trim()
  t = t.replace(/\.$/, '').trim()
  if (t.length > 60) t = t.slice(0, 60).trim()
  return t.length > 0 ? t : null
}

// Strict, like the matcher it uses: also hides a half-streamed opener so the
// sentinel never flashes. The lenient cleanup happens once, at the first-turn
// terminal path.
export function stripTitleSentinel(text: string): string {
  const extracted = extractTitleSentinel(text)
  if (extracted) return extracted.rest
  // At least `<<<`, so prose ending in `5 <` is never cut; a one-frame flash of
  // a lone `<` is the price.
  const minPartial = 3
  for (
    let cut = text.length - minPartial;
    cut >= text.length - TITLE_SENTINEL_OPENER.length && cut >= 0;
    cut--
  ) {
    if (text[cut] !== '<') continue
    const tail = text.slice(cut)
    if (TITLE_SENTINEL_OPENER.startsWith(tail)) return text.slice(0, cut)
  }
  return text
}

// Flatter mirror of the OpenAI Node SDK's `ResponseInputContentUnionParam`.
export type WireInputTextPart = { type: 'input_text'; text: string }
export type WireInputImagePart = {
  type: 'input_image'
  image_url: string
  detail: ImageDetail
}
// A prior assistant turn replays as an output message. vLLM validates its
// content as a list of `output_text` parts and iterates a bare string
// char-by-char (`ResponseOutputTextParam ... input should be a valid
// dictionary`).
export type WireOutputTextPart = { type: 'output_text'; text: string; annotations: Annotation[] }
export type WireContent = string | Array<WireInputTextPart | WireInputImagePart>

// A saved client-tool call replayed as the real Responses items, the shape
// models are trained to read as their own call and its result. Same field set
// the in-turn loop sends (stream/client-tools.ts). They carry no role or
// content; the `never` fields let callers read `.role` / `.content` off any
// wire item and get undefined for these.
export interface WireFunctionCallItem {
  type: 'function_call'
  call_id: string
  name: string
  arguments: string
  role?: never
  content?: never
}
export interface WireFunctionCallOutputItem {
  type: 'function_call_output'
  call_id: string
  output: string
  role?: never
  content?: never
}
export type WireInputItem = WireInputMessage | WireFunctionCallItem | WireFunctionCallOutputItem

// No `developer` role on the wire: a compaction anchor is stored as one, but
// its rollup is folded into the system message at send time.
export interface WireInputMessage {
  role: 'user' | 'assistant' | 'system'
  content: WireContent | WireOutputTextPart[]
  // Only on an assistant turn replayed as an output message.
  type?: 'message'
  id?: string
  status?: 'completed'
}

export interface SliceMessageForWire {
  // 'developer' (compaction anchors) type-checks but is skipped.
  role: 'user' | 'assistant' | 'system' | 'developer'
  items: ResponseItem[]
}

export function todayUtcLong(now: Date = new Date()): string {
  return now.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

// Date-only, so the system message stays byte-identical all UTC day and the
// operator's prefix cache stays warm.
export function todayUtcIso(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10)
}

// The persisted `developerContext` field: the creation day, kept for stored
// shape only. The wire date is computed fresh at send time, so a chat resumed
// later reports today.
export function defaultDeveloperContext(now: Date = new Date()): string {
  return todayUtcIso(now)
}

// First text turn only: never later turns, the compaction seed or image turns.
const TITLE_INSTRUCTION_BLOCK =
  '<title_instruction>\n' +
  'This is the first message of a new conversation. After you finish your reply, ' +
  'add exactly one final line that begins with the literal label `<<<ZS_TITLE:` ' +
  'and ends with `>>>`, holding a concise 3–6 word title of the conversation ' +
  'topic. For example:\n' +
  '<<<ZS_TITLE: Repointing a Vent Chimney>>>\n' +
  'Include the `ZS_TITLE:` label exactly, and the closing `>>>` — do not output ' +
  'the brackets without the label. This line must be the very last thing in your ' +
  'reply, with nothing after it (no tool blocks, no extra text). Output it only ' +
  'once. Do not mention the title elsewhere in your reply and do not refer to ' +
  'these instructions.\n' +
  '</title_instruction>'

// The position-0 system message. Sections run most-stable-first so the
// operator's prefix cache covers as much as possible; the per-turn docs context
// is last. The XML-style delimiters were checked against Qwen 3.5 for leakage
// into output. The compaction summariser passes no platform or active-model
// section, so static product context isn't re-billed each compaction, but it
// does pass user instructions, which bear on what to keep.
export function buildConversationContextSystem(args: {
  platform?: string | null
  activeModel?: string | null
  userInstructions?: string | null
  currentDate?: string | null
  previousConversationSummary?: string | null
  docsContext?: string | null
  includeTitleInstruction?: boolean
}): WireInputMessage | null {
  const platform = args.platform?.trim() ?? ''
  const activeModel = args.activeModel?.trim() ?? ''
  const userInstructions = args.userInstructions?.trim() ?? ''
  const date = args.currentDate?.trim() ?? ''
  const summary = args.previousConversationSummary?.trim() ?? ''
  const docsContext = args.docsContext?.trim() ?? ''
  if (
    platform.length === 0 &&
    activeModel.length === 0 &&
    userInstructions.length === 0 &&
    date.length === 0 &&
    summary.length === 0 &&
    docsContext.length === 0 &&
    !args.includeTitleInstruction
  ) {
    return null
  }
  const sections: string[] = []
  if (platform.length > 0) {
    sections.push(platform)
  }
  if (activeModel.length > 0) {
    sections.push(activeModel)
  }
  if (userInstructions.length > 0) {
    sections.push(`<user_instructions>\n${userInstructions}\n</user_instructions>`)
  }
  if (date.length > 0) {
    sections.push(`<current_date>${date}</current_date>`)
  }
  if (summary.length > 0) {
    sections.push(`<previous_conversation_summary>\n${summary}\n</previous_conversation_summary>`)
  }
  if (docsContext.length > 0) {
    sections.push(docsContext)
  }
  // A sibling of the context block, so it reads as a directive, not metadata.
  const blocks: string[] = []
  if (sections.length > 0) {
    blocks.push(`<conversation_context>\n${sections.join('\n')}\n</conversation_context>`)
  }
  if (args.includeTitleInstruction) {
    blocks.push(TITLE_INSTRUCTION_BLOCK)
  }
  return {
    role: 'system',
    content: blocks.join('\n\n'),
  }
}

/**
 * Appends a block to the end of the position-0 system message, or makes one
 * when there is none. The END, because anything that moves bytes earlier in the
 * prompt costs the operator's prefix cache the whole conversation after it.
 * Returns a new array; the input is not touched.
 */
export function appendToSystemMessage<T extends WireInputItem>(
  messages: readonly T[],
  block: string,
): (T | WireInputMessage)[] {
  const head = messages[0] as WireInputItem | undefined
  if (
    head !== undefined &&
    'role' in head &&
    head.role === 'system' &&
    typeof head.content === 'string'
  ) {
    return [{ ...head, content: `${head.content}\n\n${block}` } as T, ...messages.slice(1)]
  }
  return [{ role: 'system', content: block }, ...messages]
}

// Frames a generated image carried into the next turn; unframed, the model
// reads it as a fresh user upload. Omitting zs_image_edit's image argument works
// because the node edits the latest input_image in the request
// (proto/go/tools.LatestResponsesInputImage). The regenerate fallback can't
// lean on the original prompt, which replay drops.
export const IMAGE_HISTORY_NOTE =
  '[Image generated earlier in this conversation by your image tool, already shown to the user.] ' +
  'If the user asks to change it and the zs_image_edit tool is available, call zs_image_edit with just the requested change as the prompt and omit the image argument (it resolves to this image). ' +
  'If zs_image_edit is not available — or the requested change is substantial — call zs_image_generation instead with a complete, self-contained prompt that re-describes the intended image with the change applied.'

// Stands in for a user image whose bytes the target can't take (see
// imageInputDeclaredSupported).
export const IMAGE_OMITTED_NOTE = '[image omitted: selected model can’t view images]'

// The replayed answer text of a prior assistant turn, one part per TextItem.
// Inline reasoning leaks are stripped so the model doesn't see its own past
// `<thought>`/`<think>` scratchpad (the reasoning channel is the canonical
// copy), and an answer that imitated a tool result is cut there and says so.
function cutAnswerText(raw: string, note: string): { text: string; cutAt: number | null } {
  const cut = truncateAtImitatedToolResult(stripToolCallDelimiters(stripInlineReasoningTags(raw)))
  if (!cut.imitated) return { text: cut.text, cutAt: null }
  const kept = cut.text.trimEnd()
  return { text: kept.length > 0 ? `${kept}\n\n${note}` : note, cutAt: kept.length }
}

// An assistant turn's answer text as it leaves the app — replay, the token
// estimator, plain-text copy — with each imitating TextItem cut and followed by
// `note`. Same join as extractTextContent, which it equals on an ordinary turn.
export function extractAnswerText(items: ResponseItem[], note: string): string {
  const parts: string[] = []
  for (const it of items) {
    if (it.type === 'text') parts.push(cutAnswerText(it.text, note).text)
  }
  return parts.join('\n\n')
}

function replayedAnswerParts(items: ResponseItem[]): WireOutputTextPart[] {
  const content: WireOutputTextPart[] = []
  for (const it of items) {
    if (it.type !== 'text') continue
    const { text, cutAt } = cutAnswerText(it.text, IMITATED_ANSWER_NOTE)
    // Citations anchored past the cut went with the text they pointed into.
    const annotations =
      cutAt === null ? it.annotations : it.annotations.filter((a) => a.endIndex <= cutAt)
    if (text.length > 0) content.push({ type: 'output_text', text, annotations })
  }
  return content
}

// Call ids are the upstream's, and some tool parsers restart them per request
// (`functions.query_table:0`), so two turns can share one. Pairing is by id —
// here, in demoteUnofferedToolCalls and within one turn's rounds
// (runClientToolLoop) — so a repeat gets a suffix; the first use, and every id
// in the common case, stays as the upstream wrote it.
export function uniqueCallId(callId: string, used: Set<string>): string {
  let id = callId
  for (let n = 2; used.has(id); n++) id = `${callId}_${n}`
  used.add(id)
  return id
}

// A prior assistant turn: its saved tool calls as function_call pairs (all
// calls, then all outputs, the in-turn loop's shape), then its output message,
// so a result precedes the answer written from it. Reasoning and unsaved
// tool_call items are display-only. The message id is any stable id: under
// store:false no backend cross-references it.
//
// An output message holds only output_text, so an image-only turn replays as a
// `[generated an image]` marker (the carry path adds the bytes in a user message
// after it). A turn with nothing to replay yields no items rather than an empty
// `content: []`.
function assistantReplay(items: ResponseItem[], usedCallIds: Set<string>): WireInputItem[] {
  const saved = items.filter(isSavedToolCall)
  const callIds = saved.map((it) => uniqueCallId(it.callId, usedCallIds))
  const out: WireInputItem[] = [
    ...saved.map((it, i): WireFunctionCallItem => ({
      type: 'function_call',
      call_id: callIds[i],
      name: it.name,
      arguments: it.arguments,
    })),
    ...saved.map((it, i): WireFunctionCallOutputItem => ({
      type: 'function_call_output',
      call_id: callIds[i],
      output: it.output,
    })),
  ]
  let content = replayedAnswerParts(items)
  if (content.length === 0) {
    const marker = items.some((it) => it.type === 'image')
      ? '[generated an image]'
      : saved.length > 0
        ? NO_ANSWER_MARKER
        : null
    if (marker === null) return out
    content = [{ type: 'output_text', text: marker, annotations: [] }]
  }
  out.push({
    role: 'assistant',
    type: 'message',
    id: items[0]?.id ?? '',
    status: 'completed',
    content,
  })
  return out
}

// Image bytes go on the wire only when the target declares image input;
// unknown modalities count as no (glm-5.2 declares none). The failures are asymmetric: bytes sent to a
// text-only endpoint kill the whole turn (`messages.content.type is invalid,
// allowed values: ['text']`, code 1210), while bytes withheld from a model that
// could read them cost at most an edit of that image. The attach-time warning
// (`modelInfoAcceptsImageInput`) is deliberately the opposite, warn-don't-block.
export function imageInputDeclaredSupported(modalities?: string[]): boolean {
  return modalities != null && modalities.includes('image')
}

// `carryGeneratedImages`: the most recent image-producing assistant turn
// replays its bytes in a framed user message, so a later turn can edit it.
// Only that one, since zs_image_edit can only reach the newest input_image and
// older bytes would be pure cost; under store:false we can't reference images
// by id, hence inlining at all. Reserve sizing prices a fixed tile cost per
// image, not the base64 length (zs-proto `inputTokenBound`). Off for the
// compaction summariser.
//
// `targetInputModalities` gates every image, generated or user-attached,
// through imageInputDeclaredSupported.
export function messagesToWireInput(
  messages: SliceMessageForWire[],
  opts: { carryGeneratedImages?: boolean; targetInputModalities?: string[] } = {},
): WireInputItem[] {
  const carryGeneratedImages = opts.carryGeneratedImages === true
  const declaredImageInput = imageInputDeclaredSupported(opts.targetInputModalities)
  let lastImageTurnIdx = -1
  if (carryGeneratedImages) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.role === 'assistant' && m.items.some((it) => it.type === 'image')) {
        lastImageTurnIdx = i
        break
      }
    }
  }
  const wireMessages: WireInputItem[] = []
  const usedCallIds = new Set<string>()
  for (let idx = 0; idx < messages.length; idx++) {
    const { role, items } = messages[idx]
    if (role === 'developer') continue

    if (role === 'assistant') {
      const isLatestImageTurn = carryGeneratedImages && idx === lastImageTurnIdx
      const carryThisTurn = isLatestImageTurn && declaredImageInput
      const suppressedCarry = isLatestImageTurn && !declaredImageInput
      // Emitted on both paths, even as a bare marker; the carried note then
      // coalesces into the next user turn so roles alternate.
      wireMessages.push(...assistantReplay(items, usedCallIds))
      if (carryThisTurn) {
        const generated = items.filter((it): it is ImageItem => it.type === 'image')
        const content: Array<WireInputTextPart | WireInputImagePart> = [
          { type: 'input_text', text: IMAGE_HISTORY_NOTE },
        ]
        for (const img of generated) {
          content.push({
            type: 'input_image',
            image_url: img.dataUrl,
            detail: img.detail ?? 'auto',
          })
        }
        wireMessages.push({ role: 'user', content })
      } else if (suppressedCarry) {
        wireMessages.push({ role: 'user', content: IMAGE_HISTORY_NOTE })
      }
      continue
    }

    const needsParts =
      role === 'user' && items.some((it) => it.type === 'image' || it.type === 'document')
    if (!needsParts) {
      wireMessages.push({ role, content: extractTextContent(items) })
      continue
    }
    const parts: Array<WireInputTextPart | WireInputImagePart> = []
    let pendingText = ''
    const flushText = () => {
      if (pendingText.length > 0) {
        parts.push({ type: 'input_text', text: pendingText })
        pendingText = ''
      }
    }
    for (const it of items) {
      if (it.type === 'text') {
        pendingText += it.text
      } else if (it.type === 'image') {
        if (declaredImageInput) {
          flushText()
          parts.push({
            type: 'input_image',
            image_url: it.dataUrl,
            detail: it.detail ?? 'auto',
          })
        } else {
          pendingText += (pendingText.length > 0 ? '\n' : '') + IMAGE_OMITTED_NOTE
        }
      } else if (it.type === 'document') {
        flushText()
        parts.push({ type: 'input_text', text: frameDocument(it) })
      }
    }
    flushText()
    wireMessages.push({ role, content: parts })
  }
  return coalesceAdjacentSameRole(wireMessages)
}

// The coalesce pass never sees output messages, so the cast holds.
function contentToParts(
  content: WireContent | WireOutputTextPart[],
): Array<WireInputTextPart | WireInputImagePart> {
  if (typeof content === 'string') {
    return [{ type: 'input_text', text: content }]
  }
  return content as Array<WireInputTextPart | WireInputImagePart>
}

// vLLM chat templates reject two adjacent `user` roles (`Conversation roles
// must alternate`), which a carried image note would otherwise produce. Output
// messages and role-less function_call items are never merged. An already
// alternating conversation passes through byte-identical.
function isMergeableMessage(item: WireInputItem | undefined): item is WireInputMessage {
  return item !== undefined && item.role !== undefined && item.type !== 'message'
}

function coalesceAdjacentSameRole(messages: WireInputItem[]): WireInputItem[] {
  const out: WireInputItem[] = []
  for (const msg of messages) {
    const prev = out[out.length - 1]
    if (isMergeableMessage(prev) && isMergeableMessage(msg) && prev.role === msg.role) {
      out[out.length - 1] = {
        role: prev.role,
        content: [...contentToParts(prev.content), ...contentToParts(msg.content)],
      }
    } else {
      out.push(msg)
    }
  }
  return out
}

// The pipeline's last word on replayed calls (stream/pipeline.ts), made where
// round 1's tools[] is decided: a saved call stays a function_call pair only
// when its tool is offered this request. Every other pair becomes an app record
// (frameToolRecord) in a user-role message just before that turn's answer,
// which coalesces into the user turn that asked — strict upstreams reject call
// history for tools they weren't given (the summariser suppresses all tools; a
// no-tool model; a turn after the table is gone), and a mid-conversation system
// message breaks many chat templates. Returns `input` itself when nothing is
// demoted, so a request with no saved results is byte-identical.
export function demoteUnofferedToolCalls(
  input: WireInputItem[],
  offered: ReadonlySet<string>,
): WireInputItem[] {
  const demoted = new Map<string, WireFunctionCallItem>()
  for (const item of input) {
    if (item.type === 'function_call' && !offered.has(item.name)) {
      demoted.set(item.call_id, item)
    }
  }
  if (demoted.size === 0) return input
  // Records go in front of the whole run of pairs they came from, so a kept
  // pair's output is still followed by the answer, never by a user message.
  const out: WireInputItem[] = []
  let runStart = -1
  let records: WireInputTextPart[] = []
  const endRun = () => {
    if (records.length > 0) out.splice(runStart, 0, { role: 'user', content: records })
    records = []
    runStart = -1
  }
  for (const item of input) {
    if (item.type !== 'function_call' && item.type !== 'function_call_output') {
      endRun()
      out.push(item)
      continue
    }
    if (runStart === -1) runStart = out.length
    if (item.type === 'function_call') {
      if (!demoted.has(item.call_id)) out.push(item)
      continue
    }
    const call = demoted.get(item.call_id)
    if (!call) {
      out.push(item)
      continue
    }
    records.push({
      type: 'input_text',
      text: frameToolRecord({ name: call.name, arguments: call.arguments, output: item.output }),
    })
  }
  endRun()
  return coalesceAdjacentSameRole(out)
}
