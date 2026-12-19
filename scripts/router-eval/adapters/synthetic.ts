// Synthetic adapter — image-generation-new, style: 'natural'.
//
// Reads the LLM-generated natural-language image-request set produced by
// `generate-synthetic.ts` (output under the gitignored data dir). This is the
// main source for the confidence floor: public image corpora
// (DiffusionDB) are *engineered* SD prompts that embed differently from how
// users actually phrase image requests, so the natural-language correct-image
// band — the one that decides the floor — has no clean public source and
// must come from synthesis.
//
// Disjointness from exemplars is enforced downstream by the leakage guard
// (exact + near-dup cosine), not here — the generator already drops
// near-identical exemplar matches; the leakage guard is the hard backstop.

import type { EvalRecord } from '../types.ts'
import { loadRows, pickString } from './_io.ts'

export async function adaptSynthetic(
  path: string,
  opts: { limit?: number } = {},
): Promise<EvalRecord[]> {
  const rows = await loadRows(path)
  const out: EvalRecord[] = []
  for (const row of rows) {
    // Accept both `["a request", …]` and `[{ prompt: "…" }, …]`.
    const prompt =
      typeof (row as unknown) === 'string'
        ? (row as unknown as string)
        : pickString(row, ['prompt', 'request', 'text'])
    if (!prompt) continue
    out.push({
      prompt,
      expectedRoute: 'image-generation-new',
      source: 'synthetic',
      style: 'natural',
    })
    if (opts.limit && out.length >= opts.limit) break
  }
  return out
}
