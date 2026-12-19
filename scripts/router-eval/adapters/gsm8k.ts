// GSM8K adapter — text-reasoning.
//
// GSM8K (openai/gsm8k, MIT) is human-written grade-school math word problems
// in chat-realistic phrasing — the best free-labelled reasoning source.
// We take ONLY the `question` field (the user-authored
// problem statement); the `answer` field is the worked solution (model-style
// output) and is discarded per the user-prompts-only discipline.

import type { EvalRecord } from '../types.ts'
import { loadRows, pickString } from './_io.ts'

export async function adaptGsm8k(
  path: string,
  opts: { limit?: number } = {},
): Promise<EvalRecord[]> {
  const rows = await loadRows(path)
  const out: EvalRecord[] = []
  for (const row of rows) {
    const question = pickString(row, ['question'])
    if (!question) continue
    out.push({
      prompt: question,
      expectedRoute: 'text-reasoning',
      source: 'gsm8k',
    })
    if (opts.limit && out.length >= opts.limit) break
  }
  return out
}
