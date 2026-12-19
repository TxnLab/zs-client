// AURORA adapter — image-generation-edit (scale partner for MagicBrush).
//
// AURORA (McGill-NLP/AURORA, MIT) is ~169k edit instructions; skews
// action/reasoning edits over appearance edits. We take
// ONLY the edit `instruction` text. Like MagicBrush, image-generation-edit is
// conversation-state-gated, so we set hasAttachedImage to model "editing an
// attached image" — otherwise eligibility forces every record off-route.
//
// Second-pass / scale source: use stratified sampling (the `limit`).

import type { EvalRecord } from '../types.ts'
import { loadRows, pickString } from './_io.ts'

export async function adaptAurora(
  path: string,
  opts: { limit?: number } = {},
): Promise<EvalRecord[]> {
  const rows = await loadRows(path)
  const out: EvalRecord[] = []
  for (const row of rows) {
    const instruction = pickString(row, ['instruction', 'edit_instruction', 'edit'])
    if (!instruction) continue
    out.push({
      prompt: instruction,
      expectedRoute: 'image-generation-edit',
      source: 'aurora',
      style: 'natural',
      conversationState: { hasAttachedImage: true },
    })
    if (opts.limit && out.length >= opts.limit) break
  }
  return out
}
