// WildChat adapter — text-general (and other routes by intent).
//
// WildChat-1M (allenai/WildChat-1M, ODC-BY) is organic, de-identified real
// user chat — the best realism source for text-general.
// We take USER TURNS ONLY (never assistant turns).
//
// text-general is the one route with no free-labelled clean source, so labels
// come from a separate LLM labelling pass (`label-wildchat.ts`), which writes
// `{ prompt, expectedRoute, conversationState? }` rows. This adapter simply
// validates and passes those through, tagging source='wildchat'. The
// labelling keeps the diagnostic "visually-concrete subject, text intent"
// turns (incidental-visual shapes that drift to image) and labels them by
// INTENT — it does NOT drop image-request-looking turns.

import type { EvalRecord, Route } from '../types.ts'
import { ROUTES } from '../types.ts'
import { loadRows } from './_io.ts'

const ROUTE_SET = new Set<string>(ROUTES)

export async function adaptWildChat(
  path: string,
  opts: { limit?: number } = {},
): Promise<EvalRecord[]> {
  const rows = await loadRows(path)
  const out: EvalRecord[] = []
  for (const row of rows) {
    const prompt = typeof row.prompt === 'string' ? row.prompt : null
    const expectedRoute = typeof row.expectedRoute === 'string' ? row.expectedRoute : null
    if (!prompt || !expectedRoute || !ROUTE_SET.has(expectedRoute)) continue
    const rec: EvalRecord = {
      prompt,
      expectedRoute: expectedRoute as Route,
      source: 'wildchat',
    }
    if (row.conversationState && typeof row.conversationState === 'object') {
      rec.conversationState = row.conversationState as EvalRecord['conversationState']
    }
    out.push(rec)
    if (opts.limit && out.length >= opts.limit) break
  }
  return out
}
