// Route taxonomy + optional representative-model overrides.
//
// Five routes, each dispatched against a real catalog row. The resolver's
// order is:
//
//   1. If the route has a `representativeModelId` configured AND that
//      id is in the catalog, dispatch against it.
//   2. Otherwise, filter the catalog by route family (image routes
//      pick an image-output row; text routes pick a non-image row)
//      and select via the centralized model-row comparison in
//      `src/operators/catalog.ts`. Today that's input price → output
//      price → operator id → model id.
//   3. If no row in the family is in the catalog, the listener falls
//      back to the persisted-pair binding and emits a
//      `router:catalog-miss` journal event.
//
// `representativeModelId` is **null by default** and read at build
// time from optional `VITE_ZS_ROUTE_<ROUTE>_MODEL` env vars. The
// route table carries no hardcoded vendor model ids — a deployment can pin a preferred model per route without
// touching code, and the auto-mode dispatch never enumerates a model
// id that the catalog can't actually serve.

export type Route =
  | 'text-general'
  | 'text-code'
  | 'text-reasoning'
  | 'image-generation-new'
  | 'image-generation-edit'

export const ROUTES: readonly Route[] = [
  'text-general',
  'text-code',
  'text-reasoning',
  'image-generation-new',
  'image-generation-edit',
] as const

export interface RouteBinding {
  /** Stable route identifier. */
  route: Route
  /** Optional exact-match preference for the route. When non-null AND
   *  present in the catalog at dispatch time, the resolver dispatches
   *  against this model id. When null (the default), the exact-match
   *  step is skipped entirely and the route falls through to the
   *  centralized price-based comparison over the route's catalog
   *  family. Set per-route via `VITE_ZS_ROUTE_<ROUTE>_MODEL` at
   *  build time. */
  representativeModelId: string | null
  /** Brief human-readable description for /dev/router. */
  description: string
}

function stringOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null
}

export const ROUTE_BINDINGS: Readonly<Record<Route, RouteBinding>> = {
  'text-general': {
    route: 'text-general',
    representativeModelId: stringOrNull(import.meta.env.VITE_ZS_ROUTE_TEXT_GENERAL_MODEL),
    description: 'General-purpose chat, Q&A, summarisation, explanations.',
  },
  'text-code': {
    route: 'text-code',
    representativeModelId: stringOrNull(import.meta.env.VITE_ZS_ROUTE_TEXT_CODE_MODEL),
    description: 'Code generation, refactoring, debugging, code review.',
  },
  'text-reasoning': {
    route: 'text-reasoning',
    representativeModelId: stringOrNull(import.meta.env.VITE_ZS_ROUTE_TEXT_REASONING_MODEL),
    description:
      'Multi-step reasoning, math, logic, planning. Provisional — no distinct reasoning tier in the catalog today.',
  },
  'image-generation-new': {
    route: 'image-generation-new',
    representativeModelId: stringOrNull(import.meta.env.VITE_ZS_ROUTE_IMAGE_GENERATION_NEW_MODEL),
    description: 'Generate a new image from a prompt. Dispatches to /v1/images/generations.',
  },
  'image-generation-edit': {
    route: 'image-generation-edit',
    representativeModelId: stringOrNull(import.meta.env.VITE_ZS_ROUTE_IMAGE_GENERATION_EDIT_MODEL),
    description:
      'Edit an attached or recently-generated image. The listener picks the edit endpoint when conversation state warrants.',
  },
} as const
