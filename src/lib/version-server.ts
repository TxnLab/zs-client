import { createServerFn } from '@tanstack/react-start'
import { setResponseHeader } from '@tanstack/react-start/server'
import { get } from '@vercel/edge-config'

export interface DeployedVersionPayload {
  commitSha: string | null
  compatFingerprint: string | null
}

/**
 * Latest-deployed-version endpoint for the Vercel (server) build.
 *
 * Reads a GLOBAL Edge Config marker — NOT this bundle's baked `import.meta.env`.
 *
 * Why this is required: Vercel Skew Protection pins a browser tab to the exact
 * deployment it loaded on (via a `__vdpl` cookie), so every same-origin request
 * — including this server function — is routed back to that OLD deployment. A
 * per-deployment baked SHA therefore always equals the tab's own baked SHA
 * (`deployed === baked`), and the version check can never fire: neither the
 * re-notify toast nor the dangerous-fingerprint banner ever triggers.
 *
 * Edge Config is read at request time and is identical across every deployment,
 * so even the pinned old deployment's function returns the CURRENTLY-deployed
 * SHA — the one value that lets a stale tab discover a newer build. Skew
 * Protection pins the *code*; it does not pin *data* read from a shared store.
 * The deploy writes this marker via `scripts/publish-edge-config.mjs`.
 *
 * (History: earlier attempts polled the static `/version.json`. Vercel's edge
 * cache serves static assets ignoring the `?t=` query in the cache key, so a
 * cache-buster couldn't defeat it; moving to a server function escaped the edge
 * cache but landed in the Skew-Protection pin above. Edge Config sidesteps
 * both.)
 *
 * NOT used by the static IPFS build — it has no server, no Vercel, and no Skew
 * Protection. That build keeps polling the emitted static `/version.json`,
 * which its DNSLink/IPNS domain resolves to the latest CID. The poll-source
 * split lives in `version-check.ts`; `@vercel/edge-config` is referenced only
 * inside this handler, so the TanStack server-fn compiler strips it (and this
 * whole module's server code) from the client and static bundles.
 */
export const getDeployedVersion = createServerFn({ method: 'GET' }).handler(
  async (): Promise<DeployedVersionPayload> => {
    // Belt-and-suspenders: this response reflects a global store, so no cache
    // layer should ever hold it. `no-store` also makes each poll an unambiguous
    // live request.
    // Singular accessor: `setResponseHeaders` (plural) is declared as taking a
    // `Headers` but is implemented over `Object.entries`, so its own type
    // rejects the object literal it actually wants.
    setResponseHeader('cache-control', 'no-store')
    try {
      const [commitSha, compatFingerprint] = await Promise.all([
        get<string>('deployedSha'),
        get<string>('deployedFingerprint'),
      ])
      return {
        commitSha: commitSha ?? null,
        compatFingerprint: compatFingerprint ?? null,
      }
    } catch {
      // Edge Config unreachable/unconfigured → report "unknown" (null). The
      // client treats null as "can't compare" (no toast, no false banner). We
      // deliberately do NOT fall back to `import.meta.env` here: that baked
      // value is exactly what Skew Protection makes stale, so a fallback would
      // silently reintroduce the bug this module exists to fix.
      return { commitSha: null, compatFingerprint: null }
    }
  },
)
