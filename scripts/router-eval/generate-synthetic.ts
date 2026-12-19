// Synthetic natural-language image-request generator (image-generation-new,
// style: 'natural').
//
// Where to set the confidence floor depends on the *natural-language* correct-image confidence
// band, and no clean public corpus fills that gap (DiffusionDB is engineered SD
// strings). This generates how real users actually phrase image requests —
// terse ("make a sunset") through verbose/polite/imperative registers, plus
// deliberate boundary cases — and writes them to the gitignored data dir.
//
//   - Generate GENUINELY VARIED requests, NOT paraphrases of the existing
//     image-generation-new exemplars (paraphrasing would just measure the
//     router matching its own training). Exemplars are passed only as an
//     avoid-list.
//   - Dedup LIGHT: exact-match + cosine > 0.9 (near-identical only). Real
//     natural requests are supposed to have nearby exemplars; over-dropping
//     would bias the set toward hard cases and understate the band.
//
// Run via `pnpm router-eval:gen-synthetic`. Requires ANTHROPIC_API_KEY.
// Output: scripts/router-eval/data/synthetic/image-new-natural.json (gitignored).

import Anthropic from '@anthropic-ai/sdk'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { createEmbedder, maxCosine } from './embed.ts'
import { normalise } from './filters.ts'
import { REPO_ROOT, SYNTHETIC_PATH } from './paths.ts'

// A strong model by default, for varied phrasing; override for cost via env.
const MODEL = process.env.ROUTER_EVAL_SYNTH_MODEL ?? 'claude-opus-4-8'
const TARGET = Number(process.env.ROUTER_EVAL_SYNTH_TARGET ?? '160')
const NEAR_DUP_COSINE = 0.9

// Register/framing seeds — each batch is asked for a different mix so the set
// spans how people actually ask, not one house style. Index-based (no RNG) so
// runs are reproducible.
const BATCH_BRIEFS: string[] = [
  'Terse, lowercase, no punctuation — how someone types fast on mobile. e.g. "make a sunset over mountains".',
  'Polite, full-sentence requests with "please" / "could you" / "I\'d love".',
  'Imperative one-liners — "Draw…", "Generate…", "Paint…", "Sketch…".',
  'Verbose, detailed scene descriptions a non-expert would write (no SD jargon, no "8k/artstation/trending").',
  'Casual conversational asks — "can you whip up a quick logo for…", "i want a pic of…".',
  'Boundary cases: visually-concrete SUBJECTS phrased as genuine image requests (a portrait of a named profession, a scene from a place) — still clearly "make me an image", not a question about the topic.',
  'Code-switched / mild-ESL phrasings and varied English registers, still natural image requests.',
  'Requests naming a medium or style in plain words (watercolour, pixel art, oil painting, comic) without engineered-prompt tokens.',
]

interface SyntheticBatch {
  prompts: string[]
}

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    prompts: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: ['prompts'],
} as const

async function loadAvoidList(): Promise<string[]> {
  const path = join(REPO_ROOT, 'src/router/exemplars/image-generation-new.json')
  const parsed = JSON.parse(await readFile(path, 'utf8')) as { prompts: string[] }
  return parsed.prompts
}

async function generateBatch(
  client: Anthropic,
  brief: string,
  count: number,
  avoid: string[],
): Promise<string[]> {
  const system =
    'You generate evaluation data: natural-language image-generation requests as ordinary users would phrase them to an AI assistant. ' +
    'These are REQUESTS TO MAKE A NEW IMAGE (not edits of an existing image, not questions about a topic). ' +
    'Do NOT write engineered Stable-Diffusion prompts (no "8k, trending on artstation, by <artist>, highly detailed, octane render" tokens). ' +
    'Write how a real person casually asks. Vary subjects widely (animals, places, food, people, objects, abstract, sci-fi, everyday scenes). ' +
    'Do NOT reuse or lightly paraphrase any prompt in the avoid-list; invent fresh subjects and phrasings.'

  const message = await client.messages.create({
    model: MODEL,
    max_tokens: 4096,
    system,
    output_config: { format: { type: 'json_schema', schema: SCHEMA } },
    messages: [
      {
        role: 'user',
        content:
          `Generate ${count} distinct natural-language new-image requests.\n\n` +
          `Style brief for this batch: ${brief}\n\n` +
          `Avoid-list (do not reproduce or paraphrase these):\n` +
          avoid.map((p) => `- ${p}`).join('\n'),
      },
    ],
  })

  const text = message.content.find((b) => b.type === 'text')
  if (!text || text.type !== 'text') return []
  try {
    const parsed = JSON.parse(text.text) as SyntheticBatch
    return Array.isArray(parsed.prompts) ? parsed.prompts : []
  } catch {
    return []
  }
}

async function main(): Promise<void> {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error('ANTHROPIC_API_KEY is required to generate the synthetic set.')
  }
  const client = new Anthropic()
  const avoid = await loadAvoidList()
  const perBatch = Math.ceil(TARGET / BATCH_BRIEFS.length)

  console.log(`[synthetic] model=${MODEL} target=${TARGET} (~${perBatch}/batch)`)

  const collected: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < BATCH_BRIEFS.length && collected.length < TARGET; i++) {
    const batch = await generateBatch(client, BATCH_BRIEFS[i], perBatch, avoid)
    for (const p of batch) {
      const key = normalise(p)
      if (key.length < 3 || seen.has(key)) continue
      seen.add(key)
      collected.push(p.trim())
    }
    console.log(`[synthetic]   batch ${i + 1}/${BATCH_BRIEFS.length}: ${collected.length} total`)
  }

  // Light dedup against exemplars + curated: exact + cosine > 0.9.
  const curated = JSON.parse(
    await readFile(join(REPO_ROOT, 'src/router/test-set/curated.json'), 'utf8'),
  ) as { cases: { prompt: string }[] }
  const refPrompts = [...avoid, ...curated.cases.map((c) => c.prompt)]
  const refExact = new Set(refPrompts.map(normalise))

  const embedder = await createEmbedder()
  const refVecs = await embedder.embed(refPrompts)
  const candVecs = await embedder.embed(collected)

  const kept: string[] = []
  let droppedExact = 0
  let droppedNear = 0
  for (let i = 0; i < collected.length; i++) {
    if (refExact.has(normalise(collected[i]))) {
      droppedExact += 1
      continue
    }
    if (maxCosine(candVecs[i], refVecs) > NEAR_DUP_COSINE) {
      droppedNear += 1
      continue
    }
    kept.push(collected[i])
  }

  await mkdir(dirname(SYNTHETIC_PATH), { recursive: true })
  await writeFile(SYNTHETIC_PATH, JSON.stringify(kept, null, 2) + '\n', 'utf8')

  console.log(
    `[synthetic] generated ${collected.length}, dropped ${droppedExact} exact + ` +
      `${droppedNear} near-dup (cosine > ${NEAR_DUP_COSINE}); wrote ${kept.length}`,
  )
  console.log(`[synthetic] -> ${SYNTHETIC_PATH} (gitignored)`)
}

main().catch((err: unknown) => {
  console.error('[synthetic] FAILED:', err instanceof Error ? err.message : err)
  process.exit(1)
})
