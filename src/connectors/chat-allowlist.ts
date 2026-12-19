// The connector tools chat may offer, and the names they travel under.
//
// Curated, not the vendor's whole `tools/list`: Notion's full list is ~60k
// tokens re-billed on every paid round and includes 18 write and 6 destructive
// tools its token is allowed to call, and every vendor description is text an
// outside party wrote into our prompt. So each entry is a read-only tool we
// chose, described in our own words. The vendor contributes the input schema
// only (see chat-definitions.ts for the trimming).
//
// Pure and dependency-light on purpose: persistence value-imports the vendor-id
// check, so this module is in every build's graph, including one without the
// connectors flag. What it imports must stay pure too, so the curated table
// tree-shakes out of that build (`pnpm run verify:connectors-dce`).

import { compactLinearIssueList, LINEAR_LIST_DEFAULT_LIMIT } from './linear-output.ts'

export type ChatVendorId = 'linear' | 'notion' | 'drive' | 'folder'

// Neither `drive` nor `folder` is MCP: Google Drive is served by
// connectors/drive/ (Google's REST API over the user's picked files) and the
// local folder by connectors/folder/, each behind the same runtime contract as
// the hosted vendors.
export const CHAT_VENDOR_IDS: readonly ChatVendorId[] = ['linear', 'notion', 'drive', 'folder']

/** How the thread names each connector. */
export const CONNECTOR_LABELS: Readonly<Record<ChatVendorId, string>> = {
  linear: 'Linear',
  notion: 'Notion',
  drive: 'Google Drive',
  folder: 'Local folder',
}

export function isChatVendorId(v: unknown): v is ChatVendorId {
  return typeof v === 'string' && (CHAT_VENDOR_IDS as readonly string[]).includes(v)
}

export interface CuratedChatTool {
  /** Our name for the tool, after the vendor prefix: `linear__<local>`. */
  local: string
  /** The name the vendor's server lists and is called with. */
  vendorTool: string
  /** Ours. Replaces the vendor's, which never reaches the prompt. */
  description: string
  /** Input properties offered to the model; required ones are always kept. */
  keep: readonly string[] | 'all'
  /** Calls per turn, only where a tool needs fewer than its vendor's limit
   *  (CONNECTOR_VENDOR_MAX_CALLS, turn-budget.ts); never more. */
  maxCalls?: number
  /** Arguments sent when the model gives none of its own for that key. Merged
   *  before the request card, so the card shows what the vendor will get. */
  defaultArgs?: Readonly<Record<string, unknown>>
  /** Rewrites the vendor's text before the output cap; must return its input
   *  for anything it doesn't recognise, and never throw. */
  project?: (text: string) => string
}

// Linear's own property descriptions carry hints the model needs ("me" for the
// current user, the priority scale, duration syntax); they are stripped with
// the rest of the vendor text, so the tool descriptions restate them.
export const CURATED_CHAT_TOOLS: Readonly<Record<ChatVendorId, readonly CuratedChatTool[]>> = {
  linear: [
    {
      local: 'list_issues',
      vendorTool: 'list_issues',
      description:
        "Search and list issues in the user's connected Linear workspace (read-only). Filters " +
        'combine. `assignee` and `creator` take a user name, email, or "me" for the user ' +
        'themself. `state` takes a status name or type (e.g. "started", "completed"). `team`, ' +
        '`project` and `label` take names. `query` matches issue titles and descriptions. ' +
        '`updatedAt` / `createdAt` mean "after" and take an ISO-8601 date or a duration such as ' +
        '"-P7D". `priority`: 0 none, 1 urgent, 2 high, 3 medium, 4 low. `limit` defaults to ' +
        `${LINEAR_LIST_DEFAULT_LIMIT}. Results are paged: pass the returned cursor to continue. ` +
        'Each issue carries a short excerpt of its description; use linear__get_issue for one ' +
        'issue in full.',
      keep: [
        'query',
        'assignee',
        'creator',
        'state',
        'team',
        'project',
        'label',
        'priority',
        'orderBy',
        'limit',
        'updatedAt',
        'createdAt',
        'cursor',
      ],
      defaultArgs: { limit: LINEAR_LIST_DEFAULT_LIMIT },
      project: compactLinearIssueList,
    },
    {
      local: 'get_issue',
      vendorTool: 'get_issue',
      description:
        "Get one issue from the user's connected Linear workspace in full (read-only), by its " +
        'identifier (e.g. "ENG-123") or an id from linear__list_issues. Set includeRelations to ' +
        'also list blocking, related and duplicate issues. To read several issues, call this ' +
        'for each of them at once, in parallel.',
      keep: ['id', 'includeRelations'],
    },
    {
      local: 'list_projects',
      vendorTool: 'list_projects',
      description:
        "List projects in the user's connected Linear workspace (read-only). `query` matches " +
        'project names; `team` and `state` filter; `member` takes a user name, email, or "me". ' +
        'Results are paged: pass the returned cursor to continue.',
      keep: ['query', 'team', 'state', 'member', 'limit', 'cursor'],
    },
  ],
  notion: [
    {
      local: 'search',
      vendorTool: 'notion-search',
      description:
        "Search the user's connected Notion workspace (read-only) for pages and databases " +
        'matching a query. Returns titles, URLs and short highlights, not full content: use ' +
        "notion__fetch with a result's URL or id to read a page. To list the entries of a " +
        'database, pass the data source URL that notion__fetch shows for it as ' +
        '`data_source_url`; each entry is a page you can fetch. `page_url` limits the search ' +
        'to one page and its children.',
      // `filters` alone is most of the vendor schema (four date-regex patterns);
      // teamspace, sort and highlight-length options earn nothing for a read.
      keep: ['query', 'query_type', 'data_source_url', 'page_url', 'page_size'],
    },
    {
      local: 'fetch',
      vendorTool: 'notion-fetch',
      description:
        "Read one page or database from the user's connected Notion workspace in full " +
        '(read-only), by the URL or id that notion__search returned. A database comes back as ' +
        'its schema and data source, not its entries: to list them, search it with ' +
        "notion__search's `data_source_url`. To read several pages, call this for each of " +
        'them at once, in parallel.',
      keep: ['id'],
    },
  ],
  // Not MCP: Google Drive's runtime lists these itself with our schemas. The
  // user's picked files are the whole readable set (design 1d), so there is
  // no search: list them, then read one.
  drive: [
    {
      local: 'list',
      vendorTool: 'list',
      description:
        'List the files the user picked from their Google Drive (read-only). These are the only ' +
        'Google Drive files that can be read; there is no search of the rest of their Drive. ' +
        'Each has an id, name, type, modified date and link. `query` keeps files whose name ' +
        'contains it (case-insensitive). Pass an id from here to drive__read.',
      keep: 'all',
    },
    {
      local: 'read',
      vendorTool: 'read',
      description:
        "Read one of the user's picked Google Drive files as text (read-only), by the id " +
        'drive__list gave: Google Docs, Sheets (first sheet, as CSV), Slides, PDF, Word, Excel, ' +
        'HTML, CSV, Markdown and plain text. A long file is shown in part, with a note naming ' +
        'the next line: pass `startLine` / `endLine` (1-based, inclusive) to read a range or ' +
        'read on. To read several files, call this for each of them at once, in parallel.',
      keep: 'all',
    },
  ],
  // Not MCP: the local folder's runtime lists these itself with our schemas,
  // so there is no vendor text to strip and nothing to trim.
  folder: [
    {
      local: 'list',
      vendorTool: 'list',
      description:
        "List the files in the user's local folder (read-only). With no `path`: an overview " +
        'of the whole folder, with its kind, how many files of each type it holds in all, ' +
        "and what couldn't be searched; then every file, when they all fit in one list, or " +
        'else its top-level folders with their file counts and the files at the top. With ' +
        "`path` (a folder path exactly as a list gave it): that folder's " +
        'subfolders and files. Each file comes with its exact path, title, type, size, ' +
        'modified date and the start of its text. Use this first for an overview ("summarize ' +
        'my folder", "what\'s in here?") and to find paths, then read the files that matter ' +
        'with folder__read, several at once. `limit`: entries shown (default 40, at most 60).',
      keep: 'all',
    },
    {
      local: 'search',
      vendorTool: 'search',
      description:
        "Search the files in the user's local folder (read-only) by keyword: an Obsidian " +
        "vault, or a project's docs. Markdown, text, PDF, Word and HTML files are searched; " +
        'code and spreadsheets are not searched yet. `query` is matched by words, not meaning, ' +
        'so use distinctive terms from the question. Returns up to `limit` passages (default ' +
        "8, at most 12), each with the file's path, its nearest heading and a short snippet. " +
        'Use folder__read with a returned path to read a file. For an overview of the whole ' +
        'folder, use folder__list instead.',
      keep: 'all',
    },
    {
      local: 'read',
      vendorTool: 'read',
      description:
        "Read one file from the user's local folder (read-only), in full or, with " +
        '`startLine` / `endLine` (1-based, inclusive), just those lines: for a PDF, Word or ' +
        'HTML file, lines of its extracted text, and the result says its type. A long file is ' +
        'shown in part, with a note naming the line to read on from. `path` must be a ' +
        "file's exact path: one folder__list or folder__search gave, one listed under a " +
        "read's links, or one the user gave. For a note, the result lists the paths of the " +
        'outgoing [[wikilinks]] in what was read, so linked notes can be read next, several at ' +
        'once, without searching. Secrets in a file are withheld, and the result says how many.',
      keep: 'all',
    },
  ],
}

const SEPARATOR = '__'
// The strictest common function-name rule across the providers operators
// front: letters, digits and underscores, at most 64. Hyphens are legal for
// some and rejected by others, which is why `notion-search` is renamed.
const FUNCTION_NAME = /^[a-zA-Z0-9_]{1,64}$/

export function connectorToolName(vendorId: ChatVendorId, local: string): string {
  const name = `${vendorId}${SEPARATOR}${local}`
  if (!FUNCTION_NAME.test(name)) throw new Error(`invalid connector tool name: ${name}`)
  return name
}

export interface ParsedConnectorToolName {
  vendorId: ChatVendorId
  tool: CuratedChatTool
}

/** The curated entry a wire name refers to, or null for anything not on the allowlist. */
export function parseConnectorToolName(name: string): ParsedConnectorToolName | null {
  for (const vendorId of CHAT_VENDOR_IDS) {
    const prefix = `${vendorId}${SEPARATOR}`
    if (!name.startsWith(prefix)) continue
    const local = name.slice(prefix.length)
    const tool = CURATED_CHAT_TOOLS[vendorId].find((t) => t.local === local)
    return tool ? { vendorId, tool } : null
  }
  return null
}
