// MagicBrush adapter — image-generation-edit.
//
// MagicBrush (osunlp/MagicBrush, CC-BY-4.0) is human-written image-edit
// instructions — the top clean edit-instruction source.
// We take ONLY the `instruction` field (the user's edit request); source/
// target images are discarded.
//
// CRITICAL: image-generation-edit is structurally conversation-state-gated —
// `candidateRoutesFor` (src/router/eligibility.ts) removes the edit route
// unless an image is present. An edit instruction with no image context can
// never route to edit, so we set `hasAttachedImage: true` to model "user is
// editing an attached image", which is exactly the MagicBrush setting. Without
// this the entire edit corpus would be forced off-route by eligibility.

import type { EvalRecord } from '../types.ts'
import { loadRows, pickString } from './_io.ts'

export async function adaptMagicBrush(
  path: string,
  opts: { limit?: number } = {},
): Promise<EvalRecord[]> {
  const rows = await loadRows(path)
  const out: EvalRecord[] = []
  for (const row of rows) {
    const instruction = pickString(row, ['instruction', 'edit_instruction'])
    if (!instruction) continue
    out.push({
      prompt: instruction,
      expectedRoute: 'image-generation-edit',
      source: 'magicbrush',
      style: 'natural', // human-written, not engineered SD strings
      conversationState: { hasAttachedImage: true },
    })
    if (opts.limit && out.length >= opts.limit) break
  }
  return out
}
