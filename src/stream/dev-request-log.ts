// Dev-only capture sink for the most recent `/v1/responses` request body.
//
// `runZsStream` records the composed request here behind the
// `import.meta.env.DEV` literal, which lets `pnpm run build` drop this module.
// The devtools panel's `DevRequestInspector` reads it.
// Intentionally *not* Redux/persistence: the payload can carry base64 image
// data URLs, which must never reach the slice or IDB.

export interface OutgoingRequestSnapshot {
  // ms epoch when the request was composed. The rest mirrors the
  // Responses API request body verbatim (model, the `input` message
  // array, max_output_tokens, tools[], reasoning, …) — left loosely
  // typed so any wire-shape field rides through to the display blob.
  capturedAt: number
  model?: unknown
  input?: unknown
  max_output_tokens?: unknown
  stream?: unknown
  tools?: unknown
  reasoning?: unknown
  [key: string]: unknown
}

let current: OutgoingRequestSnapshot | null = null
const listeners = new Set<() => void>()

export function recordOutgoingRequest(snap: OutgoingRequestSnapshot): void {
  current = snap
  for (const cb of listeners) cb()
}

export function subscribeOutgoingRequest(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

export function getOutgoingRequest(): OutgoingRequestSnapshot | null {
  return current
}

// SSR-stable snapshot for `useSyncExternalStore` — the panel is dev-server
// only and renders nothing meaningful during SSR.
export function getServerOutgoingRequest(): null {
  return null
}
