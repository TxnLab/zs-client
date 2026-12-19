// Lexica adapter — image-generation-new, style: 'natural' (EVAL-ONLY).
//
// Lexica (vera365/lexica_dataset) `subject` column is the natural-language
// core of real image requests — used here as a small real-data cross-check
// against the synthetic natural-image set's bias: if the synthetic band and
// the Lexica-subject band diverge sharply, the synthetic set is too clean.
//
// LICENCE: the card self-conflicts (CC-BY-4.0 vs CC-BY-NC). Treated EVAL-ONLY
// until clarified — usable for offline scoring, MUST NOT be promoted into the
// shipped exemplar corpus. Raw rows stay in the
// gitignored data dir.

import type { EvalRecord } from '../types.ts'
import { loadRows, pickString } from './_io.ts'

export async function adaptLexica(
  path: string,
  opts: { limit?: number } = {},
): Promise<EvalRecord[]> {
  const rows = await loadRows(path)
  const out: EvalRecord[] = []
  for (const row of rows) {
    const subject = pickString(row, ['subject', 'prompt'])
    if (!subject) continue
    out.push({
      prompt: subject,
      expectedRoute: 'image-generation-new',
      source: 'lexica',
      style: 'natural',
    })
    if (opts.limit && out.length >= opts.limit) break
  }
  return out
}
