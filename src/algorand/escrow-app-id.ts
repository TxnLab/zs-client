/**
 * Shared resolver for the ZeroSignalEscrow app id, read from the
 * `VITE_ZS_ESCROW_APP_ID` build-time env var and cached for the
 * process lifetime.
 *
 * Lifted out of `./operators.ts` so the narrow chat-path adapter and
 * the full-record analytics reader in `./operator-records.ts` both
 * resolve the app id through one source of truth.
 */

let cachedAppId: bigint | null = null

export function resolveEscrowAppId(): bigint {
  if (cachedAppId !== null) return cachedAppId
  const raw = import.meta.env.VITE_ZS_ESCROW_APP_ID
  if (!raw)
    throw new Error(
      'VITE_ZS_ESCROW_APP_ID not set; required to read operator records; copy .env.example to .env.local',
    )
  cachedAppId = BigInt(raw)
  return cachedAppId
}

/** Test-only: clear the cached app id so the next resolve re-reads env. */
export function __resetEscrowAppIdCacheForTests(): void {
  cachedAppId = null
}
