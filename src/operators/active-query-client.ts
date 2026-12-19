/**
 * Process-wide handle to the active QueryClient. Set by
 * <AppQueryClientProvider> on mount and cleared on unmount; read by
 * non-React surfaces (Redux listener middleware) that need to invalidate
 * cache entries when authoritative state changes.
 *
 * Mirrors the side-channel pattern used by `session-tx-context.ts`: the
 * React tree owns the lifecycle, the module slot lets out-of-tree
 * consumers participate without owning a client themselves. The
 * mount/unmount discipline keeps Vitest test isolation intact — the
 * provider clears the slot on teardown, so no cache state leaks across
 * tests.
 */
import type { QueryClient } from '@tanstack/react-query'

let active: QueryClient | null = null

export function setActiveQueryClient(client: QueryClient | null): void {
  active = client
}

export function getActiveQueryClient(): QueryClient | null {
  return active
}
