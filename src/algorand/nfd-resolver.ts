/**
 * Network-aware factory for the slim `NfdResolver` from
 * `@txnlab/nfd-sdk/lookup`. Mirrors `./algod.ts`'s `getAlgorandClient()`
 * shape: lazily constructed, cached for the life of the process, and keyed
 * off the same `Network` discrimination as `resolveAlgodConfig()`.
 *
 * The lookup subpath reads NFD records directly from on-chain state and skips
 * the generated typed clients + OpenAPI HTTP client, so the import cost is a
 * fraction of the full SDK entry point. Forward resolution by `nfdAppId` is a
 * single direct read — no registry reverse-index walk.
 */

import { NfdResolver } from '@txnlab/nfd-sdk/lookup'

import { resolveAlgodConfig } from './algod.ts'

let cached: NfdResolver | null | undefined

/**
 * Returns the process-wide `NfdResolver`, or `null` on networks without an
 * NFD registry (currently `localnet`). Constructed lazily and cached for
 * the life of the process.
 */
export function getNfdResolver(): NfdResolver | null {
  if (cached !== undefined) return cached
  const { network } = resolveAlgodConfig()
  cached =
    network === 'mainnet'
      ? NfdResolver.mainNet()
      : network === 'testnet'
        ? NfdResolver.testNet()
        : null
  return cached
}

/**
 * Build the public NFD profile URL for a name on the active network, or
 * `null` on networks without an NFD app (currently `localnet`). Mirrors the
 * registry discrimination in {@link getNfdResolver}.
 */
export function getNfdProfileUrl(name: string): string | null {
  const { network } = resolveAlgodConfig()
  const host =
    network === 'mainnet'
      ? 'app.nf.domains'
      : network === 'testnet'
        ? 'app.testnet.nf.domains'
        : null
  if (!host) return null
  return `https://${host}/name/${encodeURIComponent(name)}`
}

/** Test-only: drop the cached resolver. */
export function __resetNfdResolverForTests(): void {
  cached = undefined
}
