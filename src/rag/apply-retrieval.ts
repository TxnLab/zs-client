// The retrieve-then-inject adapter that sits in front of the rung-1 wire mapper.
//
// `messagesToWireInput` (src/state/conversation/response-item.ts) is a sync pure
// function that frames each DocumentItem via `frameDocument`. Retrieval is async
// (it embeds), so it can't run inside that mapper — instead this runs in the
// async request-assembly listener and returns a transient copy of the slice
// messages, which the listener frames, prices through the context-window gate,
// and discards.
//
// History is never rewritten per turn. A document that goes to retrieval is
// replaced, where it was attached, by a fixed stub; each of the latest N user
// turns instead carries its OWN excerpts, appended to that user message and
// rebuilt from that turn's query window. Selection is deterministic, so a
// turn's block is byte-identical on every request that carries it and nothing
// is persisted. Rewriting the attachment in place with the current selection
// (the old shape) put this turn's rows next to an earlier answer written from
// other rows, and models then apologised for rows that "weren't there".
//
// Pool: a turn's newly attached distinct documents go to retrieval when they
// alone exceed `RAG_RETRIEVAL_TRIGGER_TOKENS`, or when a retrieval pool already
// exists; otherwise they go out whole and STAY whole on every later turn (they
// never join the pool, so a later large attachment can't demote them). A
// byte-identical re-attach becomes a pointer to the earlier copy at any size.
//
// This per-turn block is also the seam for the table card: a producer appends
// transient `DocumentItem`s with a `view` to the user message they belong to,
// and the wire mapper and gate need no change.
//
// Tables (CSV/XLSX, by format) never join the prose pool.
// A turn's new distinct tables are
// ROUTED when they alone exceed the same trigger, or when a routed table
// already exists; otherwise they go out whole and stay whole, like prose. A
// routed table becomes a stub where it was attached (or stays whole for a
// no-tool model whose window fits it), and the LATEST user turn carries one
// `view="table-card"` profile per routed file. The card doesn't depend on the
// question, so it isn't rebuilt per turn the way excerpts are.
//
// A table that stays whole is also queryable once it has
// `WHOLE_TABLE_TOOL_MIN_ROWS` data rows: it keeps its rows where it was
// attached, gains a one-line note naming its query_table id, and gets no card
// (the rows are the card). Smaller whole tables are left byte-for-byte alone.

import {
  extractTextContent,
  frameDocument,
  type DocumentItem,
  type ResponseItem,
  type SliceMessageForWire,
} from '../state/conversation/response-item.ts'
import {
  CHARS_PER_TOKEN,
  excerptTurnsForWindow,
  RAG_QUERY_PRIOR_CHARS,
  RAG_QUERY_USER_TURNS,
  RAG_RETRIEVAL_TRIGGER_TOKENS,
  TABLE_WHOLE_WINDOW_SHARE,
  WHOLE_TABLE_TOOL_MIN_ROWS,
} from './config.ts'
import { buildCards, type CardMode } from '../tables/card.ts'
import {
  assignTableIds,
  getDocumentTables,
  isTableMime,
  type ParsedTable,
} from '../tables/table.ts'
import {
  retrieveForTurn,
  type EmbedDtypeFn,
  type EmbedFn,
  type RagDocument,
  type RetrievedDoc,
} from './retrieve.ts'

function isDocument(it: ResponseItem): it is DocumentItem {
  return it.type === 'document'
}

/** Leads a turn's excerpts. The tag attribute is easy for a model to skim past;
 *  the note says in words what the model is missing, and that other messages'
 *  excerpts are separate selections (not a correction of this one). */
export const EXCERPT_NOTE =
  '[Excerpts selected for this message; other messages carry their own selections. The full document is larger and has not been shown.]'

/** Leads BM25-only filler (no query term matched, and no embedder ranked the
 *  chunks — absent, or its query embed failed): the model must not treat
 *  arbitrary opening rows as the answer to the question. */
export const OPENING_NOTE =
  '[No passage matched this message; these are the opening sections of the document, not a selection. The full document is larger and has not been shown.]'

/** Replaces a retrieved document where it was attached. Constant, so the
 *  attachment message is byte-identical on every later request. The last
 *  clause is the honest disclosure for turns beyond the excerpt window: their
 *  answers stay in history, but the rows they were written from don't. */
export const STUB_NOTE =
  '[Attached here. Recent messages each carry the excerpts selected for them. Excerpts selected for older messages are no longer shown, so an earlier answer may cite passages that are not visible now.]'

/** Names the kept copy so the model reads a re-attach as the same file rather
 *  than a second, empty one. A retrieved original is itself only a stub, so
 *  the pointer sends the model to the excerpts under that name instead. */
export function duplicateNote(keptName: string, retrieved = false): string {
  const name = keptName.replace(/"/g, '')
  return retrieved
    ? `[Identical to the earlier attachment "${name}"; its excerpts are shown under that name.]`
    : `[Identical to the earlier attachment "${name}"; see that copy.]`
}

/** Replaces a routed table where it was attached, for a model that can query
 *  it. */
export const TABLE_STUB_NOTE =
  '[Attached here as a table. Its profile (table card) is carried with the latest message; its rows are not shown here. Use query_table to compute over the full table.]'

/** Replaces a routed table where it was attached, for a model with no tool
 *  whose window can't take the whole table. */
export const TABLE_STUB_NOTE_PROFILE =
  '[Attached here as a table. Its profile is carried with the latest message; its rows have not been shown.]'

/** Leads a whole table's text once it is queryable, so the model has the id
 *  to pass. */
export function wholeTableNote(ids: readonly string[]): string {
  const list = ids.map((id) => `"${id}"`).join(', ')
  return `[query_table table ${ids.length === 1 ? 'id' : 'ids'}: ${list}. Use query_table for exact totals, counts and averages over these rows.]`
}

/** Whether a table's text has enough line breaks to hold `rows` data rows (a
 *  headerless table needs one fewer). Lets a small whole table skip the parse,
 *  and so stay out of the small parse cache the routed tables depend on. */
function mayHaveRows(text: string, rows: number): boolean {
  let breaks = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if ((c === 10 || c === 13) && ++breaks >= rows - 1) return true
  }
  return rows <= 1
}

/** A byte-identical re-attach of a routed table. */
export function tableDuplicateNote(keptName: string, mode: CardMode): string {
  const name = keptName.replace(/"/g, '')
  if (mode === 'whole') return duplicateNote(keptName)
  return mode === 'tool'
    ? `[Identical to the earlier attachment "${name}"; query it and read its table card under that name.]`
    : `[Identical to the earlier attachment "${name}"; its table card is carried with the latest message under that name.]`
}

/** First `max` chars, backed off to the last whitespace so a query term isn't
 *  cut in half (a half-word BM25 term matches nothing). */
function capAtWord(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  // The cut already ends a word — backing off would drop a whole term.
  if (/\s/.test(text[max])) return cut.trimEnd()
  const sp = cut.search(/\s\S*$/)
  return sp > 0 ? cut.slice(0, sp).trimEnd() : cut
}

/**
 * The retrieval query for this turn: the latest user message whole, then up to
 * `turns - 1` earlier user messages, each capped at `priorChars`. Latest first
 * because the embedder truncates (~256 tokens) — the current message must be
 * the part that survives. Messages with no text (e.g. a bare re-attach) don't
 * count toward the window.
 */
export function buildRetrievalQuery(
  messages: SliceMessageForWire[],
  turns = RAG_QUERY_USER_TURNS,
  priorChars = RAG_QUERY_PRIOR_CHARS,
): string {
  const parts: string[] = []
  for (let i = messages.length - 1; i >= 0 && parts.length < turns; i--) {
    if (messages[i].role !== 'user') continue
    const text = extractTextContent(messages[i].items).trim()
    if (!text) continue
    parts.push(parts.length === 0 ? text : capAtWord(text, priorChars))
  }
  return parts.join('\n')
}

/**
 * In-flight pre-stream work phase surfaced to the pending indicator so the wait
 * can be attributed to the right actor rather than blamed on the operator. The
 * on-device values (`loading-model`, `indexing`) are emitted on a rung-2 RAG turn
 * (see `onPhase` below); `loading-model` is kept distinct from `indexing` even
 * though they currently share one copy — it lets a download-percentage readout
 * attach to the load phase later without reworking this seam. `reserving` is the
 * network-side sibling: it rides the same signal but is emitted from the reserve
 * leg (the SDK's reserve.started) rather than the RAG leg, covering the pre-flight
 * `POST /v1/zs/reserve` ticket-mint. Mirrored by the
 * conversation slice's `onDevicePhase` field.
 */
export type OnDevicePhase = 'loading-model' | 'indexing' | 'reserving'

export interface ApplyRetrievalDeps {
  /** Shared embedding worker hook. Omit (or pass null) to run BM25-only —
   *  the caller (listener) wires the composite router's `embed`. */
  embed?: EmbedFn | null
  /** Resolves the worker's embedding dtype, used to key the persisted index by
   *  precision. Wired by the caller alongside `embed`. */
  embedDtype?: EmbedDtypeFn | null
  /** Upgrades the shared embedder to webgpu+fp32 (RAG's precision requirement).
   *  Awaited once a retrieval pool exists, before retrieval embeds, so the dtype
   *  the index keys on (and the chunk/query vectors) are fp32 on a WebGPU
   *  device. Resolves to a no-op when the device can't upgrade (stays q8). Omit
   *  to skip the upgrade (tests / BM25-only). */
  upgradeEmbedder?: (() => Promise<void>) | null
  /** Override the retrieval trigger (tests / future tuning). */
  triggerTokens?: number
  /** Reports the on-device work phase as retrieval proceeds, so the in-flight
   *  indicator can attribute the wait to the user's device instead of the
   *  operator. Called only once a retrieval pool exists: `loading-model` before
   *  the embedder upgrade/load, then `indexing` before chunks embed. Turns with
   *  no pool return before any call, so the indicator keeps the normal
   *  "Thinking…". Omit (tests / BM25-only) to skip. */
  onPhase?: ((phase: OnDevicePhase) => void) | null
  /** The same conversation INCLUDING compacted-out rows, sharing object
   *  identity with `messages`. Query windows read it, so a turn's window is the
   *  same whether or not a later compaction has since hidden the turns before
   *  it. Omit to window over `messages`. */
  queryMessages?: readonly SliceMessageForWire[] | null
  /** The target's context window; scales the excerpt window
   *  (`excerptTurnsForWindow`). Null/omitted = unknown → the full window. */
  contextWindow?: number | null
  /** Index in `messages` of the assistant turn whose pinned usage the gate uses
   *  as its floor (-1/omitted = none). The request that produced it carried a
   *  different set of blocks; `floorOvercountTokens` prices the difference. */
  floorIndex?: number
  /** The context window pinned on that floor turn — the window ITS request's
   *  excerpt window was sized for. Not `contextWindow`: a model switch or
   *  failover between turns can change N, and reconstructing the floor request
   *  with today's N would miscount what it carried. Null/omitted = unknown,
   *  sized as the request itself sized an unknown window. */
  floorContextWindow?: number | null
  /** Override the excerpt window N (tests). */
  excerptTurns?: number
  /** The target's tool-calling flag (`modelInfo.toolUse`). Only an explicit
   *  `false` means no tools, matching the pipeline's tri-state reading; it
   *  decides whether routed tables get the query tool or the no-tool
   *  fallback, and whether whole tables get their query_table note. */
  toolUse?: boolean | null
}

export interface ApplyRetrievalResult<T extends SliceMessageForWire> {
  messages: T[]
  /** True when a retrieval pool exists (some document went to retrieval). */
  retrieved: boolean
  /** Per-document outcome for the LATEST turn, present only when `retrieved`
   *  is true. One entry per pooled document — a byte-identical re-attach or a
   *  document kept whole is not retrieved, so it doesn't appear. */
  docs: { id: string; name: string; chunkCount: number; usedEmbeddings: boolean }[]
  /** Estimated tokens the pinned floor counts that this request doesn't send:
   *  blocks the floor request carried that have aged out, minus blocks this
   *  request carries on pre-floor turns that the floor request didn't (possible
   *  only when N grew). The gate subtracts it — a negative value adds — so it
   *  prices what is actually sent. */
  floorOvercountTokens: number
  /** Routed tables with their model-facing ids, in attach order. Empty when no
   *  table is routed. */
  tables: ParsedTable[]
  /** How routed tables reach the model this request; null when none is. */
  tableMode: CardMode | null
  /** What `query_table` runs over, in attach order: the routed tables when the
   *  route chose the tool, plus every whole table with at least
   *  `WHOLE_TABLE_TOOL_MIN_ROWS` data rows. Empty for a model without tool
   *  calling. */
  queryTables: ParsedTable[]
}

const docView = (d: DocumentItem, text: string, view?: DocumentItem['view']): DocumentItem =>
  view ? { ...d, text, view } : { ...d, text }

/** The block one turn carries: one item per pooled document, in pool order. */
function blockFor(results: RetrievedDoc[], byId: Map<string, DocumentItem>): DocumentItem[] {
  return results.map((r) => {
    const d = { ...byId.get(r.id)!, id: `${r.id}#excerpts` }
    if (r.chunkCount === 0) return docView(d, r.passages, 'excerpts')
    // Every chunk made the cut: the passages ARE the file, so "the full document
    // is larger" would be false — send it unflagged.
    if (r.chunkCount === r.totalChunks) return docView(d, r.passages)
    return docView(d, `${r.matched ? EXCERPT_NOTE : OPENING_NOTE}\n\n${r.passages}`, 'excerpts')
  })
}

/**
 * Build the transient wire copy of the slice: attachments that went to
 * retrieval become stubs where they were attached, byte-identical re-attaches
 * become pointers, and each of the latest N user turns (N scaled to the
 * context window) gets its own excerpt block appended, rebuilt from that
 * turn's query window over the documents attached up to that turn. Returns
 * the messages plus a summary the caller can journal and the retired-block
 * estimate the gate needs.
 *
 * Generic over the message shape so a caller can run this on the rich slice
 * messages (carrying `usageTokens` etc.) and keep those fields — only `items`
 * of document-bearing and excerpt-carrying messages is replaced.
 */
export async function applyDocumentRetrieval<T extends SliceMessageForWire>(
  messages: T[],
  deps: ApplyRetrievalDeps = {},
): Promise<ApplyRetrievalResult<T>> {
  const trigger = deps.triggerTokens ?? RAG_RETRIEVAL_TRIGGER_TOKENS
  const none: ApplyRetrievalResult<T> = {
    messages,
    retrieved: false,
    docs: [],
    floorOvercountTokens: 0,
    tables: [],
    tableMode: null,
    queryTables: [],
  }

  // Walk history in order, deciding each document's treatment on the turn it
  // was attached — so it never changes later.
  // Exact-text identity, not a hash: a hash collision here would silently
  // drop a different document, where index-cache's FNV key only risks a
  // rebuildable cache miss. The first (earliest) copy is the one kept.
  const keptByText = new Map<string, DocumentItem>()
  const byId = new Map<string, DocumentItem>()
  const pooled = new Set<string>()
  const inPlace = new Map<string, DocumentItem>()
  const poolAt = new Map<number, RagDocument[]>()
  let pool: RagDocument[] = []
  // Every distinct table in attach order, with the message index each arrived
  // at, and the routed subset.
  const tableDocs: { doc: DocumentItem; at: number }[] = []
  const routed: { doc: DocumentItem; at: number }[] = []
  const routedIds = new Set<string>()
  // Re-attaches of a routed table: their pointer wording waits on the mode.
  const tableCopies: [DocumentItem, DocumentItem][] = []
  // Re-attaches of a whole table: their pointer waits on its table id.
  const wholeTableCopies: [DocumentItem, DocumentItem][] = []
  let sawDocument = false
  messages.forEach((m, i) => {
    const fresh: DocumentItem[] = []
    const freshTables: DocumentItem[] = []
    const copies: [DocumentItem, DocumentItem][] = []
    for (const it of m.items) {
      if (!isDocument(it)) continue
      sawDocument = true
      const kept = keptByText.get(it.text)
      if (!kept) {
        keptByText.set(it.text, it)
        byId.set(it.id, it)
        ;(isTableMime(it.mime) ? freshTables : fresh).push(it)
      } else if (kept.id !== it.id) {
        // Same id is the same attachment, not a re-upload — pointing it at
        // itself would leave the model with no copy of the content at all.
        copies.push([it, kept])
      }
    }
    // Sized over the turn's NEW distinct documents: a re-attach must not push a
    // file the model already saw whole into excerpts, and a file already sent
    // whole never joins the pool.
    const freshChars = fresh.reduce((sum, d) => sum + d.text.length, 0)
    if (fresh.length > 0 && (pool.length > 0 || freshChars / CHARS_PER_TOKEN > trigger)) {
      pool = [...pool, ...fresh.map((d) => ({ id: d.id, name: d.name, text: d.text }))]
      for (const d of fresh) {
        pooled.add(d.id)
        inPlace.set(d.id, docView(d, STUB_NOTE, 'reference'))
      }
    }
    // Tables follow the same rule on their own tally, and never pool: excerpts
    // of rows can't answer an aggregate question however well they're chosen.
    for (const d of freshTables) tableDocs.push({ doc: d, at: i })
    const tableChars = freshTables.reduce((sum, d) => sum + d.text.length, 0)
    if (freshTables.length > 0 && (routed.length > 0 || tableChars / CHARS_PER_TOKEN > trigger)) {
      for (const d of freshTables) {
        routed.push({ doc: d, at: i })
        routedIds.add(d.id)
      }
    }
    // After the pool decision: a copy attached alongside its original must
    // point at the excerpts if the original just went to retrieval.
    for (const [copy, kept] of copies) {
      if (routedIds.has(kept.id)) {
        tableCopies.push([copy, kept])
        continue
      }
      if (isTableMime(kept.mime)) wholeTableCopies.push([copy, kept])
      inPlace.set(
        copy.id,
        docView(copy, duplicateNote(kept.name, pooled.has(kept.id)), 'reference'),
      )
    }
    if (m.role === 'user') poolAt.set(i, pool)
  })
  if (!sawDocument) return none

  const userTurns = messages.flatMap((m, i) => (m.role === 'user' ? [i] : []))
  const latestTurn = userTurns.at(-1) ?? -1
  // The floor request's latest user turn: the gate's pinned floor counts what
  // that request carried there, which this request may carry elsewhere.
  const floorIndex = deps.floorIndex ?? -1
  let floorTurnPos = -1
  userTurns.forEach((i, pos) => {
    if (i < floorIndex) floorTurnPos = pos
  })

  // The tables query_table can name: every routed table, and every whole table
  // big enough to be worth the tool. Qualifying is by row count alone, never by
  // the model's tool support, so a model switch can't renumber the ids.
  const parsedDocs = tableDocs.flatMap(({ doc, at }) => {
    const isRouted = routedIds.has(doc.id)
    if (!isRouted && !mayHaveRows(doc.text, WHOLE_TABLE_TOOL_MIN_ROWS)) return []
    const ts = getDocumentTables(doc)
    if (!isRouted && !ts.some((t) => t.rowCount >= WHOLE_TABLE_TOOL_MIN_ROWS)) return []
    return [{ doc, at, isRouted, tables: ts }]
  })
  // Ids are assigned across all of them in attach order, so an earlier table
  // keeps its id when a later one repeats its name: saved query results cite
  // ids, and a later attachment must never rename a table they named.
  const named = assignTableIds(parsedDocs.flatMap((g) => g.tables))
  let k = 0
  const idGroups = parsedDocs.map((g) => {
    const ts = named.slice(k, k + g.tables.length)
    k += g.tables.length
    return { ...g, tables: ts }
  })
  const offersTool = deps.toolUse !== false
  if (offersTool) {
    for (const g of idGroups) {
      if (g.isRouted) continue
      const note = wholeTableNote(g.tables.map((t) => t.id))
      inPlace.set(g.doc.id, docView(g.doc, `${note}\n\n${g.doc.text}`))
    }
    // As for a routed table's re-attach: point at the kept copy's id, since a
    // second, different `data.csv` is `data.csv (2)` and the file name would
    // send the model to the first.
    for (const [copy, kept] of wholeTableCopies) {
      const ids = idGroups.find((g) => g.doc.id === kept.id)?.tables ?? []
      if (ids.length !== 1 || ids[0].id === kept.name) continue
      inPlace.set(copy.id, docView(copy, duplicateNote(ids[0].id), 'reference'))
    }
  }

  // Table route: cards on the latest turn, stubs (or the whole table) where
  // each was attached.
  const groups = idGroups
    .filter((g) => g.isRouted)
    .map((g) => ({ docId: g.doc.id, at: g.at, tables: g.tables }))
  const tables = groups.flatMap((g) => g.tables)
  let tableMode: CardMode | null = null
  let cards: DocumentItem[] = []
  let cardOvercountChars = 0
  if (routed.length > 0) {
    const wholeTokens = routed.reduce((sum, r) => sum + r.doc.text.length, 0) / CHARS_PER_TOKEN
    const window = deps.contextWindow
    const fits =
      typeof window === 'number' && window > 0 && wholeTokens <= window * TABLE_WHOLE_WINDOW_SHARE
    const mode: CardMode = offersTool ? 'tool' : fits ? 'whole' : 'profile'
    tableMode = mode
    if (mode !== 'whole') {
      const stub = mode === 'tool' ? TABLE_STUB_NOTE : TABLE_STUB_NOTE_PROFILE
      for (const { doc } of routed) inPlace.set(doc.id, docView(doc, stub, 'reference'))
    }
    // Point at the kept copy's table id, not its file name: a second, different
    // `sales.csv` is `sales.csv (2)`, and the file name would send the model to
    // the first one. A workbook's sheets share the file name as their prefix.
    for (const [copy, kept] of tableCopies) {
      const ids = groups.find((g) => g.docId === kept.id)?.tables ?? []
      const label = ids.length === 1 ? ids[0].id : kept.name
      inPlace.set(copy.id, docView(copy, tableDuplicateNote(label, mode), 'reference'))
    }
    const cardItems = (gs: typeof groups): DocumentItem[] =>
      buildCards(
        gs.filter((g) => g.tables.length > 0),
        mode,
      ).map((c) => {
        const doc = byId.get(c.docId)!
        return docView({ ...doc, id: `${doc.id}#table-card` }, c.text, 'table-card')
      })
    cards = cardItems(groups)
    // The floor request carried a card on its own latest turn, rebuilt here
    // from the tables routed by then. It sits inside the pinned floor but is no
    // longer on the wire, so the gate would count it twice.
    if (floorTurnPos >= 0 && userTurns[floorTurnPos] !== latestTurn) {
      const floorTurn = userTurns[floorTurnPos]
      cardOvercountChars = cardItems(groups.filter((g) => g.at <= floorTurn)).reduce(
        (sum, d) => sum + frameDocument(d).length,
        0,
      )
    }
  }

  const blocks = new Map<number, DocumentItem[]>()
  const assemble = (): T[] =>
    messages.map((m, i) => {
      const extra = [...(blocks.get(i) ?? []), ...(i === latestTurn ? cards : [])]
      if (extra.length === 0 && !m.items.some((it) => isDocument(it) && inPlace.has(it.id))) {
        return m
      }
      const items = m.items.map((it) => (isDocument(it) && inPlace.get(it.id)) || it)
      return { ...m, items: [...items, ...extra] } as T
    })
  // A tool-capable model gets every named table: its routed ones are in tool
  // mode. One without tools gets none, whole or routed.
  const tableFields = { tables, tableMode, queryTables: offersTool ? named : [] }

  // No pool: prose documents go out whole (rung-1); only a re-attach is a
  // pointer, and with no duplicates and no routed table the input passes
  // through untouched.
  if (pool.length === 0) {
    return {
      ...none,
      ...tableFields,
      messages: inPlace.size > 0 || cards.length > 0 ? assemble() : messages,
      floorOvercountTokens: Math.round(cardOvercountChars / CHARS_PER_TOKEN),
    }
  }

  // A pool exists: move the shared embedder to webgpu+fp32 (RAG's precision
  // requirement) before embedding. Awaited so the dtype `retrieveForTurn` keys
  // the index on, plus the chunk and query vectors, are all fp32. Best-effort:
  // a failed/degraded upgrade leaves the embedder on q8 and retrieval proceeds
  // keyed `…:q8`.
  if (deps.embed && deps.upgradeEmbedder) {
    deps.onPhase?.('loading-model')
    await deps.upgradeEmbedder().catch(() => {})
  }
  deps.onPhase?.('indexing')

  const n = excerptTurnsForWindow(deps.contextWindow, deps.excerptTurns)
  const carried = userTurns.slice(-n)
  // The floor request's latest user turn, and the window it carried then,
  // sized by the window pinned on the floor turn. Its blocks outside this
  // request's window are inside the pinned floor but not on the wire; this
  // request's blocks on pre-floor turns outside its window are the reverse.
  // Later turns are after the floor and priced from the wire directly.
  const floorN = excerptTurnsForWindow(deps.floorContextWindow, deps.excerptTurns)
  const floorCarried =
    floorTurnPos < 0
      ? []
      : userTurns.slice(Math.max(0, floorTurnPos - floorN + 1), floorTurnPos + 1)
  const retired = floorCarried.filter((i) => !carried.includes(i))
  const added = new Set(carried.filter((i) => i < floorIndex && !floorCarried.includes(i)))

  const queryMessages = deps.queryMessages ?? messages
  const queryFor = (turn: number): string => {
    const at = queryMessages.indexOf(messages[turn])
    return buildRetrievalQuery(
      (at >= 0
        ? queryMessages.slice(0, at + 1)
        : messages.slice(0, turn + 1)) as SliceMessageForWire[],
    )
  }
  const retrieveTurn = async (turn: number): Promise<RetrievedDoc[]> => {
    const docs = poolAt.get(turn) ?? []
    if (docs.length === 0) return []
    return retrieveForTurn(docs, queryFor(turn), { embed: deps.embed, embedDtype: deps.embedDtype })
  }

  const framedChars = (block: DocumentItem[]) =>
    block.reduce((sum, d) => sum + frameDocument(d).length, 0)
  let overcountChars = cardOvercountChars
  for (const turn of retired)
    overcountChars += framedChars(blockFor(await retrieveTurn(turn), byId))
  let latest: RetrievedDoc[] = []
  for (const turn of carried) {
    const results = await retrieveTurn(turn)
    if (results.length > 0) blocks.set(turn, blockFor(results, byId))
    if (added.has(turn)) overcountChars -= framedChars(blocks.get(turn) ?? [])
    latest = results
  }

  return {
    ...tableFields,
    messages: assemble(),
    retrieved: true,
    docs: latest.map((r) => ({
      id: r.id,
      name: r.name,
      chunkCount: r.chunkCount,
      usedEmbeddings: r.usedEmbeddings,
    })),
    floorOvercountTokens: Math.round(overcountChars / CHARS_PER_TOKEN),
  }
}
