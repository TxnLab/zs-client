// Conversation-state route eligibility.
//
// Returns the subset of routes structurally eligible for this turn given
// the conversation state. The composite router calls this once per
// `route()` invocation, uses the result to veto heuristic decisions that
// land on ineligible routes, and forwards the set to the embedding layer
// so the nearest-neighbour search skips ineligible exemplars.
//
// Initial rule: `image-generation-edit` is excluded when no image exists
// in the conversation (neither attached on this turn nor recently
// generated upstream). Other routes are always eligible — there is no
// analogous structural constraint on text-general / text-code /
// text-reasoning / image-generation-new.

import type { Route } from './config/routes.ts'
import { ROUTES } from './config/routes.ts'
import type { ConversationState } from './types.ts'

/** The text cluster — the only routes the embedding layer may commit to.
 *  Image routes require affirmative evidence (the heuristic + eligibility),
 *  never the embedding's topical nearest-neighbour. */
export const TEXT_ROUTES: readonly Route[] = [
  'text-general',
  'text-code',
  'text-reasoning',
] as const

const TEXT_ROUTE_SET = new Set<Route>(TEXT_ROUTES)

/** Structural eligibility used to *validate a heuristic hit*. The heuristic
 *  is the affirmative-evidence image gate; this only vetoes an edit commit
 *  when no image exists to edit. */
export function candidateRoutesFor(context: ConversationState): Set<Route> {
  const eligible = new Set<Route>(ROUTES)
  if (!context.hasRecentGeneratedImage && !context.hasAttachedImage) {
    eligible.delete('image-generation-edit')
  }
  return eligible
}

/** The embedding layer's candidate set: text routes only.
 *
 *  Speech-act-first cross-cluster routing (step 2) demotes the embedding
 *  from the text-vs-image call entirely — it routes only *within* the text
 *  cluster and can never commit an image route. Image becomes an
 *  affirmative-evidence opt-in owned by the heuristic + eligibility layers.
 * The
 *  deciding offline run (37% embedding image precision, bands overlapping
 *  0.40→0.95) refuted any separable confidence band, so this is structural,
 *  not a tuned floor. Text is the default sink — a weak within-text decision
 *  falls through the embedding's `minSimilarity` floor to `text-general`.
 *
 *  Intersected with structural eligibility for symmetry/future-proofing;
 *  all text routes are always structurally eligible today, so this is
 *  effectively `TEXT_ROUTES`. */
export function embeddingCandidateRoutes(context: ConversationState): Set<Route> {
  const structural = candidateRoutesFor(context)
  return new Set<Route>(TEXT_ROUTES.filter((r) => structural.has(r) && TEXT_ROUTE_SET.has(r)))
}
