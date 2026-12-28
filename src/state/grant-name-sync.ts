/**
 * Has the mirror carry the names of the signed-in user's own spending grants
 * (../connect/agent-names-sync), for as long as the session lasts.
 */
import { useEffect } from 'react'

import type { GrantNameSyncArgs } from '../connect/agent-names-sync.ts'

/** Null while no session is ready. Returns what stops it, at any point of its start. */
export function syncGrantNames(args: GrantNameSyncArgs | null): () => void {
  let stopped = false
  let stop: (() => void) | null = null
  // The literal, so a build without Connect carries none of it.
  if (import.meta.env.VITE_ZS_CONNECT === '1' && args !== null) {
    import('../connect/agent-names-sync.ts').then(
      ({ startGrantNameSync }) => {
        if (!stopped) stop = startGrantNameSync(args)
      },
      () => console.warn('[zs/mirror] grant names will not sync in this tab'),
    )
  }
  return () => {
    stopped = true
    stop?.()
  }
}

/** For the session given, from when it has all of these until one changes. */
export function useGrantNameSync(session: {
  ready: boolean
  client: GrantNameSyncArgs['client'] | null
  /** Null until the session is unlocked. */
  address: string | null
  credentialId: string | null
}): void {
  const { ready, client, address, credentialId } = session
  useEffect(
    () =>
      syncGrantNames(
        ready && client && address && credentialId
          ? { client, mainAddress: address, credentialId }
          : null,
      ),
    [ready, client, address, credentialId],
  )
}
