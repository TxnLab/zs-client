// Auto-mode router types. The shape:
//
//   interface Router {
//     route(prompt, context): Promise<RouteDecision>
//   }
//
// `ConversationState` is deliberately minimal: only the signals the heuristic
// layer reads to tell an image edit from a new image.

import type { Route } from './config/routes.ts'

export type { Route }

export interface ConversationState {
  /** True when the user has attached an image to the current turn (image
   *  input). A strong signal for `image-generation-edit` even without an
   *  edit verb in the prompt. */
  hasAttachedImage?: boolean
  /** True when the conversation already contains a recently-generated
   *  image and the current prompt references it (pronouns, edit verbs). */
  hasRecentGeneratedImage?: boolean
}

export type RoutingPath = 'heuristic' | 'embedding' | 'fallback'

export interface RouteDecision {
  /** The chosen route. */
  route: Route
  /** Confidence in [0, 1]. For heuristic hits, this is a fixed rule
   *  confidence; for embedding decisions, the cosine similarity to the
   *  nearest exemplar (clamped to [0, 1] — cosine on normalised
   *  embeddings is in [-1, 1] but sentence embeddings cluster positive). */
  confidence: number
  /** Which layer produced the decision. `heuristic` means the rule layer
   *  matched; `embedding` means cosine-similarity nearest-exemplar wins;
   *  `fallback` means neither produced a useful signal (e.g. model failed
   *  to load) — the consumer should treat this as "auto mode unavailable,
   *  fall back to manual picker." */
  path: RoutingPath
  /** The matched exemplar prompt (embedding path) or the rule name
   *  (heuristic path). Useful for the /dev/router surface; not load-
   *  bearing for production dispatch. */
  matched: string | null
  /** Wall-clock duration of the routing decision in ms, populated by
   *  the composite router. */
  durationMs?: number
}

export interface Router {
  /** Classify `prompt` into a `RouteDecision`. Async because the
   *  embedding path needs to await model load / inference. */
  route(prompt: string, context: ConversationState): Promise<RouteDecision>
}

/** Heuristic layer extension — returns `null` to defer to the
 *  embedding layer rather than committing a low-confidence guess. */
export interface HeuristicLayer {
  classify(prompt: string, context: ConversationState): RouteDecision | null
}
