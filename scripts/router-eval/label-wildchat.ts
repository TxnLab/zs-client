// WildChat text-general labeller (second pass).
//
// text-general is the one route with no free-labelled clean source, so we
// label sampled WildChat USER TURNS by intent:
//   - WildChat is public ODC-BY data — labelling via an LLM API is fine
//     (decide on label quality, not privacy). This off-device approach is for
//     PUBLIC datasets ONLY — never for the voluntary-local-router-decision-log.
//   - Do NOT drop "image-request-looking" turns with a heuristic. The most
//     diagnostic text-general examples are incidental-visual shapes (text
//     intent, visually-concrete subject) that drift to image — keep them and
//     label by INTENT / speech-act.
//   - Hybrid for cost: a cheap heuristic pre-buckets only the unmistakable
//     cases (fenced code), the LLM labels the rest; a human then spot-checks a
//     sample of the LLM's boundary labels (manual follow-up — see below).
//
// Run via `pnpm router-eval:label-wildchat`. Requires ANTHROPIC_API_KEY.
// Input:  a WildChat export (JSONL/JSON) with a `conversation` array.
// Output: scripts/router-eval/data/labelled/wildchat.json (gitignored), rows
//         of { prompt, expectedRoute } consumed by the wildchat adapter.

import Anthropic from '@anthropic-ai/sdk'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import type { Route } from './types.ts'
import { loadRows } from './adapters/_io.ts'
import { isWellFormed, isNSFW, containsPII, isEnglish, normalise } from './filters.ts'
import { DATA_DIR, REPO_ROOT } from './paths.ts'

// Labeller model — a cheap tier is enough. Override via env.
const MODEL = process.env.ROUTER_EVAL_LABEL_MODEL ?? 'claude-haiku-4-5'
// WildChat user turns carry no image context, so image intent maps to
// image-generation-new (edit needs an attached image, which these lack).
const LABEL_ROUTES: Route[] = [
  'text-general',
  'text-code',
  'text-reasoning',
  'image-generation-new',
]

const CODE_FENCE = /```|\bdef \w+\(|\bfunction \w+\(|\bclass \w+[:{]/

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    route: { type: 'string', enum: LABEL_ROUTES },
  },
  required: ['route'],
} as const

/** Extract the first English user turn from a WildChat-style row. */
function firstUserTurn(row: Record<string, unknown>): string | null {
  const convo = row.conversation
  if (!Array.isArray(convo)) {
    // Some exports flatten to { prompt } / { content }.
    const p = row.prompt ?? row.content
    return typeof p === 'string' ? p : null
  }
  for (const turn of convo) {
    if (turn && typeof turn === 'object') {
      const t = turn as { role?: unknown; content?: unknown }
      if (t.role === 'user' && typeof t.content === 'string') return t.content
    }
  }
  return null
}

async function labelByIntent(client: Anthropic, prompt: string): Promise<Route> {
  const message = await client.messages.create({
    model: MODEL,
    max_tokens: 256,
    output_config: { format: { type: 'json_schema', schema: SCHEMA } },
    messages: [
      {
        role: 'user',
        content:
          'Classify this user message by its INTENT / speech-act — what the user is asking the ' +
          'assistant to DO — not by surface topic. A message about a visually-concrete subject ' +
          '(a place, a painting, a person) is still text-general if the user wants information, ' +
          'discussion, or writing; it is image-generation-new ONLY if the user is asking the ' +
          'assistant to CREATE a new image. Routes: text-general (chat, Q&A, summarise, write, ' +
          'explain), text-code (write/debug/review code), text-reasoning (math, logic, multi-step ' +
          'reasoning, planning), image-generation-new (make a new image).\n\n' +
          `Message:\n${prompt}`,
      },
    ],
  })
  const text = message.content.find((b) => b.type === 'text')
  if (text && text.type === 'text') {
    try {
      const parsed = JSON.parse(text.text) as { route: Route }
      if (LABEL_ROUTES.includes(parsed.route)) return parsed.route
    } catch {
      /* fall through */
    }
  }
  return 'text-general'
}

async function main(): Promise<void> {
  const rawArg = process.argv[2]
  if (!rawArg) {
    throw new Error(
      'Usage: pnpm router-eval:label-wildchat <path-to-wildchat-export> [limit]\n' +
        '(path relative to repo root or absolute; JSONL or JSON with a `conversation` array)',
    )
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error('ANTHROPIC_API_KEY is required to label WildChat turns.')
  }
  const limit = Number(process.argv[3] ?? '300')
  const rows = await loadRows(resolve(REPO_ROOT, rawArg))
  const client = new Anthropic()

  const outPath = join(DATA_DIR, 'labelled/wildchat.json')
  await mkdir(dirname(outPath), { recursive: true })

  // Resume from a prior partial run if present. Haiku labelling is hundreds of
  // sequential calls, so a crash/power-loss must not discard completed work:
  // we save every SAVE_EVERY labels and, on restart, skip prompts already
  // labelled (keyed by normalised form — the same dedup key used everywhere).
  type Labelled = { prompt: string; expectedRoute: Route; labelledBy: string }
  const labelled: Labelled[] = []
  const alreadyLabelled = new Set<string>()
  if (existsSync(outPath)) {
    try {
      const prior = JSON.parse(await readFile(outPath, 'utf8')) as Labelled[]
      if (Array.isArray(prior)) {
        for (const r of prior) {
          if (r && typeof r.prompt === 'string' && r.expectedRoute) {
            labelled.push(r)
            alreadyLabelled.add(normalise(r.prompt))
          }
        }
        if (labelled.length > 0) {
          console.log(`[label-wildchat] resuming: ${labelled.length} already labelled`)
        }
      }
    } catch {
      console.log('[label-wildchat] existing output unreadable — starting fresh')
    }
  }

  const SAVE_EVERY = 25
  const save = async () => {
    await writeFile(outPath, JSON.stringify(labelled, null, 2) + '\n', 'utf8')
  }

  let heuristicCount = 0
  let llmCount = 0
  let droppedNonEnglish = 0
  let droppedHygiene = 0
  let sinceSave = 0

  for (const row of rows) {
    if (labelled.length >= limit) break
    const prompt = firstUserTurn(row)
    if (!prompt) continue
    if (!isWellFormed(prompt) || isNSFW(prompt) || containsPII(prompt)) {
      droppedHygiene += 1
      continue
    }
    // English-only prefilter — the router is English-only by construction, so
    // don't spend Haiku budget labelling multilingual turns.
    if (!isEnglish(prompt)) {
      droppedNonEnglish += 1
      continue
    }
    // Skip prompts a prior run already labelled (resume) or in-run duplicates.
    const key = normalise(prompt)
    if (alreadyLabelled.has(key)) continue
    alreadyLabelled.add(key)

    // Cheap pre-bucket: unmistakable fenced code -> text-code. Everything else
    // (including visually-concrete turns) goes to the LLM, labelled by intent.
    let route: Route
    let by: string
    if (CODE_FENCE.test(prompt)) {
      route = 'text-code'
      by = 'heuristic'
      heuristicCount += 1
    } else {
      route = await labelByIntent(client, prompt)
      by = 'llm'
      llmCount += 1
    }
    labelled.push({ prompt, expectedRoute: route, labelledBy: by })

    if (++sinceSave >= SAVE_EVERY) {
      await save()
      sinceSave = 0
      console.log(`[label-wildchat]   ${labelled.length}/${limit} labelled…`)
    }
  }

  await save()

  const byRoute: Record<string, number> = {}
  for (const r of labelled) byRoute[r.expectedRoute] = (byRoute[r.expectedRoute] ?? 0) + 1

  console.log(
    `[label-wildchat] labelled ${labelled.length} (${heuristicCount} heuristic, ${llmCount} llm); ` +
      `dropped ${droppedNonEnglish} non-English, ${droppedHygiene} hygiene`,
  )
  console.log(`[label-wildchat] per route: ${JSON.stringify(byRoute)}`)
  console.log(`[label-wildchat] -> ${outPath} (gitignored)`)
  console.log(
    `[label-wildchat] NEXT: human spot-check a sample of the LLM's boundary labels ` +
      `(especially image-generation-new vs text-general) before trusting the band.`,
  )
}

main().catch((err: unknown) => {
  console.error('[label-wildchat] FAILED:', err instanceof Error ? err.message : err)
  process.exit(1)
})
