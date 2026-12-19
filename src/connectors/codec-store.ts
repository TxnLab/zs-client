// The `dek.connectors` codec and the credential it belongs to, for code outside
// React (the chat pipeline, the definitions warm-up). Installed by
// AppStoreProvider when the session is ready, dropped on logout. Same seam as
// the search-index codec (src/rag/index-store.ts).

import type { EncryptionCodec } from '../persistence/codec.ts'

// Its own purpose-bound DEK, a sibling of dek.content / dek.mirror: a sealed
// connector token can never be opened as a chat record, or vice versa. Same
// passkey ⇒ same key on every device, though nothing syncs these records yet.
export const CONNECTORS_DEK_INFO = 'dek.connectors'

export interface ConnectorsKey {
  codec: EncryptionCodec
  credentialId: string
}

let installed: ConnectorsKey | null = null
const listeners = new Set<() => void>()

export function installConnectorsCodec(codec: EncryptionCodec, credentialId: string): void {
  installed = { codec, credentialId }
  for (const l of listeners) l()
}

export function dropConnectorsCodec(): void {
  if (installed === null) return
  installed = null
  for (const l of listeners) l()
}

/** The key arrives after the chat has mounted; whoever read "no key" re-reads. */
export function subscribeConnectorsKey(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function connectorsKey(): ConnectorsKey | null {
  return installed
}
