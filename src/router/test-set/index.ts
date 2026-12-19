// Loader + helpers for the curated test set. Used by /dev/router's
// "Run accuracy sweep" affordance.

import { SURPRISE_PROMPTS } from '../../chat/quick-actions.ts'
import type { Route } from '../config/routes.ts'
import type { ConversationState } from '../types.ts'
import curated from './curated.json' with { type: 'json' }

export interface TestCase {
  prompt: string
  expectedRoute: Route
  /** Conversation state to pass when classifying this case. Defaults
   *  to `{}` (empty). Cases whose `expectedRoute` is structurally
   *  conversation-state-dependent (e.g. `image-generation-edit`
   *  requires an image to edit) should set this explicitly so the
   *  sweep continues to measure accuracy under the route-eligibility
   *  filter. */
  conversationState?: ConversationState
  /** Cluster-granularity scoring. When set, any route in this list counts
   *  as a correct match; `expectedRoute` remains the canonical label for
   *  bucketing/display. Used for the structured-diagram class, where the
   *  within-text sub-route is non-load-bearing (no within-text floor; ties
   *  default to text-general per the speech-act-first decision) — any text
   *  route serves the user, only an image route is a cross-cluster miss.
   *  Exact sub-route matching would inject false misses that muddy the
   *  cross-cluster numbers. */
  acceptRoutes?: Route[]
  notes?: string
}

export interface TestSetFile {
  description: string
  cases: TestCase[]
}

/** Score a routing decision against a test case. Honours cluster-granularity
 *  `acceptRoutes` when present; otherwise exact-match on `expectedRoute`. */
export function isCaseCorrect(tc: TestCase, route: Route): boolean {
  if (tc.acceptRoutes && tc.acceptRoutes.length > 0) {
    return tc.acceptRoutes.includes(route)
  }
  return route === tc.expectedRoute
}

// The canned "Surprise me" prompts are app-authored with known intended
// modality — every one is a text prompt by construction — and they flow
// through the live router on a one-press surface, so they double as
// standing fixtures. Imported from the source of truth (rather than
// mirrored into curated.json) so the sweep tracks future edits to the
// list automatically. Motivating regression: SURPRISE_PROMPTS' deep-ocean
// prompt routed image-generation-new at 0.4248 (2026-06-09).
const surpriseCases: TestCase[] = SURPRISE_PROMPTS.map((prompt) => ({
  prompt,
  expectedRoute: 'text-general',
  notes: 'Canned "Surprise me" quick-action prompt (src/chat/quick-actions.ts).',
}))

export function getCuratedTestSet(): TestSetFile {
  const base = curated as TestSetFile
  return { ...base, cases: [...base.cases, ...surpriseCases] }
}
