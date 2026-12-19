// DiffusionDB adapter — image-generation-new, style: 'engineered'.
//
// DiffusionDB (poloclub/diffusiondb, CC0) is ~1.8M unique Stable-Diffusion
// prompts, text-only loadable. These are ENGINEERED SD strings ("…, 8k,
// trending on artstation, by greg rutkowski"), NOT natural language — so they
// characterise the *engineered*-prompt confidence band, which the histogram
// keeps separate from the synthetic natural-language band (analysis
// §engineered-vs-natural caveat). Tagged style:'engineered' accordingly.
//
// Second-pass / scale source: use stratified sampling (the `limit`), not full
// ingestion.

import type { EvalRecord } from '../types.ts'
import { loadRows, pickString } from './_io.ts'

export async function adaptDiffusionDb(
  path: string,
  opts: { limit?: number } = {},
): Promise<EvalRecord[]> {
  const rows = await loadRows(path)
  const out: EvalRecord[] = []
  for (const row of rows) {
    const prompt = pickString(row, ['prompt', 'text'])
    if (!prompt) continue
    out.push({
      prompt,
      expectedRoute: 'image-generation-new',
      source: 'diffusiondb',
      style: 'engineered',
    })
    if (opts.limit && out.length >= opts.limit) break
  }
  return out
}
