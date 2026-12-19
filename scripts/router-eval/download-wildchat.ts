// WildChat-1M slice downloader (second pass).
//
// WildChat-1M (allenai/WildChat-1M, ODC-BY) is public data, and the HuggingFace
// datasets-server serves its rows unauthenticated — so no HF token or manual
// parquet download is needed. This paginates the `/rows` endpoint, extracts the
// FIRST USER TURN only (never assistant turns — licence + provenance
// discipline), keeps English non-toxic turns, dedups, and writes a local JSON
// array of `{ prompt }` rows the wildchat labeller/adapter consume.
//
// We pre-filter on WildChat's own `language` and `toxic` fields at fetch time so
// we don't store assistant content or non-English/toxic turns at all; the
// labeller re-applies isEnglish + NSFW/PII hygiene as defence-in-depth.
//
// This off-device fetch is fine because WildChat is PUBLIC data — do NOT carry
// this approach to any real-user prompt source.
//
// Run via `pnpm router-eval:download-wildchat [targetRows]`.
// Output: scripts/router-eval/data/raw/wildchat.json (gitignored).

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

import { normalise } from './filters.ts'
import { DATA_DIR, REPO_ROOT } from './paths.ts'

const DATASET = process.env.ROUTER_EVAL_WILDCHAT_DATASET ?? 'allenai/WildChat-1M'
const CONFIG = process.env.ROUTER_EVAL_WILDCHAT_CONFIG ?? 'default'
const SPLIT = process.env.ROUTER_EVAL_WILDCHAT_SPLIT ?? 'train'
const PAGE = 100 // datasets-server max length per request
// How many clean English non-toxic user-turn rows to collect. Default leaves
// generous headroom above the labelling target so the labeller's own hygiene
// drops still clear 3000.
const TARGET = Number(process.env.ROUTER_EVAL_WILDCHAT_TARGET ?? process.argv[2] ?? '4500')
// Cap on rows scanned so a low English ratio can't run unbounded.
const MAX_SCAN = Number(process.env.ROUTER_EVAL_WILDCHAT_MAX_SCAN ?? '40000')
const BASE = 'https://datasets-server.huggingface.co/rows'

interface ServerRow {
  row: {
    conversation?: { role?: string; content?: string }[]
    language?: string
    toxic?: boolean
  }
}

/** Optional HF token (only needed if the dataset's viewer ever requires auth;
 *  WildChat-1M currently serves unauthenticated). */
function authHeaders(): Record<string, string> {
  const token = process.env.HF_TOKEN ?? process.env.HUGGING_FACE_HUB_TOKEN
  return token ? { Authorization: `Bearer ${token}` } : {}
}

function firstUserTurn(row: ServerRow['row']): string | null {
  const convo = row.conversation
  if (!Array.isArray(convo)) return null
  for (const turn of convo) {
    if (turn && turn.role === 'user' && typeof turn.content === 'string') return turn.content
  }
  return null
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
// The datasets-server throttles sustained pagination hard, so be gentle.
const REQUEST_DELAY_MS = Number(process.env.ROUTER_EVAL_WILDCHAT_DELAY_MS ?? '1000')
const MAX_RETRIES = 8

async function fetchPage(offset: number): Promise<ServerRow[]> {
  const url = `${BASE}?dataset=${encodeURIComponent(DATASET)}&config=${encodeURIComponent(
    CONFIG,
  )}&split=${encodeURIComponent(SPLIT)}&offset=${offset}&length=${PAGE}`

  for (let attempt = 0; ; attempt++) {
    const resp = await fetch(url, { headers: authHeaders() })
    if (resp.ok) {
      const json = (await resp.json()) as { rows?: ServerRow[]; error?: string }
      if (json.error) throw new Error(`datasets-server error: ${json.error}`)
      return json.rows ?? []
    }
    // 429 / 5xx are transient — back off (honouring Retry-After) and retry.
    if ((resp.status === 429 || resp.status >= 500) && attempt < MAX_RETRIES) {
      const retryAfter = Number(resp.headers.get('retry-after'))
      const waitMs =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : Math.min(30000, 1000 * 2 ** attempt) // 1s,2s,4s,…capped 30s
      console.log(
        `[download-wildchat]   ${resp.status} at offset ${offset}; backing off ${Math.round(
          waitMs / 1000,
        )}s (attempt ${attempt + 1}/${MAX_RETRIES})`,
      )
      await sleep(waitMs)
      continue
    }
    // Rate-limit / server-error budget exhausted — signal so main() can save
    // progress and exit gracefully (resumable) rather than discarding it.
    throw new FetchExhausted(
      `datasets-server ${resp.status} ${resp.statusText} at offset ${offset}` +
        (resp.status === 401 || resp.status === 403
          ? ' — gated; set HF_TOKEN (and accept the dataset terms on HuggingFace).'
          : ''),
    )
  }
}

class FetchExhausted extends Error {}

const OUT_PATH = join(DATA_DIR, 'raw/wildchat.json')
const PROGRESS_PATH = join(DATA_DIR, 'raw/wildchat.progress.json')

interface Collected {
  prompt: string
  language: string
}

async function save(collected: Collected[], nextOffset: number): Promise<void> {
  await mkdir(dirname(OUT_PATH), { recursive: true })
  await writeFile(OUT_PATH, JSON.stringify(collected, null, 2) + '\n', 'utf8')
  await writeFile(PROGRESS_PATH, JSON.stringify({ nextOffset }) + '\n', 'utf8')
}

/** Resume from a prior partial run if both files exist, so repeated invocations
 *  accumulate toward TARGET without re-fetching (the datasets-server throttles
 *  sustained pagination, so a big pull often needs a couple of passes). */
async function loadResume(): Promise<{ collected: Collected[]; offset: number }> {
  if (!existsSync(OUT_PATH) || !existsSync(PROGRESS_PATH)) {
    return { collected: [], offset: 0 }
  }
  try {
    const collected = JSON.parse(await readFile(OUT_PATH, 'utf8')) as Collected[]
    const { nextOffset } = JSON.parse(await readFile(PROGRESS_PATH, 'utf8')) as {
      nextOffset: number
    }
    if (Array.isArray(collected) && Number.isFinite(nextOffset)) {
      console.log(
        `[download-wildchat] resuming: ${collected.length} rows already collected, offset ${nextOffset}`,
      )
      return { collected, offset: nextOffset }
    }
  } catch {
    /* corrupt partial — start fresh */
  }
  return { collected: [], offset: 0 }
}

async function main(): Promise<void> {
  console.log(
    `[download-wildchat] ${DATASET} (${CONFIG}/${SPLIT}) — target ${TARGET} English non-toxic user turns`,
  )
  const resume = await loadResume()
  const collected = resume.collected
  const seen = new Set<string>(collected.map((c) => normalise(c.prompt)))
  let offset = resume.offset
  let scanned = 0
  let droppedLang = 0
  let droppedToxic = 0

  try {
    while (collected.length < TARGET && scanned < MAX_SCAN) {
      const rows = await fetchPage(offset)
      if (rows.length === 0) break // exhausted split
      for (const r of rows) {
        scanned += 1
        const row = r.row
        if (row.language !== 'English') {
          droppedLang += 1
          continue
        }
        if (row.toxic === true) {
          droppedToxic += 1
          continue
        }
        const prompt = firstUserTurn(row)?.trim()
        if (!prompt) continue
        const key = normalise(prompt)
        if (key.length < 3 || seen.has(key)) continue
        seen.add(key)
        collected.push({ prompt, language: row.language ?? 'English' })
        if (collected.length >= TARGET) break
      }
      offset += PAGE
      await save(collected, offset) // incremental — never lose progress
      if (offset % 2000 === 0) {
        console.log(`[download-wildchat]   scanned ${scanned}, kept ${collected.length}/${TARGET}…`)
      }
      if (collected.length < TARGET && scanned < MAX_SCAN) await sleep(REQUEST_DELAY_MS)
    }
  } catch (err) {
    if (err instanceof FetchExhausted) {
      await save(collected, offset)
      console.log(
        `[download-wildchat] rate-limit budget exhausted (${err.message}). ` +
          `Saved ${collected.length} rows; re-run \`pnpm router-eval:download-wildchat ${TARGET}\` to resume.`,
      )
      return
    }
    throw err
  }

  await save(collected, offset)
  console.log(
    `[download-wildchat] scanned ${scanned} this pass; dropped ${droppedLang} non-English, ` +
      `${droppedToxic} toxic; total kept ${collected.length} user turns`,
  )
  console.log(`[download-wildchat] -> ${relative(REPO_ROOT, OUT_PATH)} (gitignored)`)
  if (collected.length < TARGET) {
    console.log(
      `[download-wildchat] NOTE: below target — re-run to resume, or raise ROUTER_EVAL_WILDCHAT_MAX_SCAN.`,
    )
  }
}

main().catch((err: unknown) => {
  console.error('[download-wildchat] FAILED:', err instanceof Error ? err.message : err)
  process.exit(1)
})
