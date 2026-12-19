import { useEffect, useRef, useSyncExternalStore } from 'react'
import { toast } from 'sonner'

import { markDangerousStaleness } from './staleness-store'
import { isPreviewDeploy, isStaticBuild } from './build-target'
import { getDeployedVersion } from './version-server'

const VERSION_URL = '/version.json'

type VersionPayload = { commitSha?: unknown; compatFingerprint?: unknown }

function normalizeVersion(body: VersionPayload): DeployedVersion {
  return {
    sha: typeof body.commitSha === 'string' && body.commitSha.length > 0 ? body.commitSha : null,
    // A client too old to have shipped this field just sees `null` here and
    // falls through to the SHA/toast path — acceptable, no special handling.
    fingerprint:
      typeof body.compatFingerprint === 'string' && body.compatFingerprint.length > 0
        ? body.compatFingerprint
        : null,
  }
}

/** The commit SHA baked into this bundle — what the check compares against. */
export function bakedSha(): string | null {
  const sha = import.meta.env.VITE_ZS_COMMIT_SHA as string | undefined
  return sha && sha.length > 0 ? sha : null
}

function bakedFingerprint(): string | null {
  const fp = import.meta.env.VITE_ZS_COMPAT_FINGERPRINT as string | undefined
  return fp && fp.length > 0 ? fp : null
}

type DeployedVersion = { sha: string | null; fingerprint: string | null }

async function fetchDeployedVersion(): Promise<DeployedVersion> {
  try {
    // Static / IPFS build: there is no server function to invoke, so poll the
    // emitted static `version.json`. An IPFS gateway serves it per-CID (a new
    // deploy is a new CID), so it isn't subject to the Vercel stale-static edge
    // cache; the `?t=` buster is harmless belt-and-suspenders here.
    if (isStaticBuild()) {
      const res = await fetch(`${VERSION_URL}?t=${Date.now()}`, { cache: 'no-store' })
      if (!res.ok) return { sha: null, fingerprint: null }
      return normalizeVersion((await res.json()) as VersionPayload)
    }
    // Server build (Vercel): fetch via a dynamic server function. Vercel
    // edge-caches the static `version.json` and serves ONE stale copy to every
    // client — ignoring the `?t=` query (dropped from a static asset's cache
    // key) AND `no-store` (static assets aren't governed by it) — which
    // silently disabled staleness detection. A function response is never
    // served from that edge cache, so it always reflects the deployed build.
    // See ./version-server.ts.
    return normalizeVersion(await getDeployedVersion())
  } catch {
    return { sha: null, fingerprint: null }
  }
}

// Latest SHA comparison, exposed for the Settings "Version" row. A tiny
// module-level external store (the staleness-store idiom) rather than state in
// the hook, so the row reads what the ONE running poller last saw instead of
// running a second one. `unknown` until a check gets a definite answer (and
// forever where the check is skipped), so the row never claims "Up to date" it
// can't back. A null deployed SHA ("can't compare") leaves it where it was, so
// a flaky fetch neither adds nor hides the Update button. The dangerous tier is
// not mirrored here — it has its own latch (staleness-store), which the row
// ORs in.
export type VersionStatus = 'unknown' | 'current' | 'newer'

let versionStatus: VersionStatus = 'unknown'
const listeners = new Set<() => void>()

function setVersionStatus(next: VersionStatus): void {
  if (versionStatus === next) return
  versionStatus = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Reactively read the last definite SHA comparison. `unknown` on the server. */
export function useVersionStatus(): VersionStatus {
  return useSyncExternalStore(
    subscribe,
    () => versionStatus,
    () => 'unknown',
  )
}

// The mounted poller's check, so a surface can ask for a fresh one (Settings
// does on open). Null while no poller runs — DEV, preview, or no baked SHA — so
// requesting a check there is a no-op rather than a fetch the poller would skip.
let runCheck: (() => void) | null = null

/** Run the mounted version check now. No-op when the check isn't running. */
export function requestVersionCheck(): void {
  runCheck?.()
}

/** Test-only: reset the module-level comparison state. */
export function __resetVersionCheckForTests(): void {
  runCheck = null
  setVersionStatus('unknown')
}

function showNewVersionToast() {
  toast('A new version of ZeroSignal is available', {
    // Stable id so a re-notify (a second, newer deploy) replaces the prior
    // toast in place instead of stacking duplicates on a long-lived tab.
    id: 'new-version',
    description: 'Reload to pick up the latest build.',
    duration: Infinity,
    action: {
      label: 'Reload',
      onClick: () => window.location.reload(),
    },
  })
}

export function useVersionCheck(): void {
  // Remember the last SHA we've already toasted about (not just "have we ever
  // toasted"). This lets us stay quiet while a user sits on a dismissed toast
  // for build B, yet re-notify the moment a genuinely newer build C ships.
  const notifiedShaRef = useRef<string | null>(null)

  useEffect(() => {
    // Only run in built deployments (Vercel production/preview). Local `vite dev`
    // has no /version.json, so polling it just spams the console.
    if (import.meta.env.DEV) return

    // Vercel previews compare their baked SHA against the PRODUCTION Edge Config
    // marker (previews never write their own — see version-server.ts), so the
    // deployed SHA essentially never matches and the toast would fire on every
    // poll. The check is meaningless on a preview, so skip it entirely. Local
    // and static/IPFS builds have an empty VERCEL_ENV and fall through.
    if (isPreviewDeploy()) return

    const baked = bakedSha()
    // No baked SHA means we can't compare (e.g. dev-${ts} fallback won't ever
    // match the emitted version.json either). This is a build misconfig, not a
    // user state, so log loudly (dev-visible) rather than silently disabling —
    // a safety mechanism that can switch itself off with no signal isn't one.
    if (!baked) {
      console.error(
        '[version-check] no baked commit SHA (VITE_ZS_COMMIT_SHA missing) — version/staleness checks DISABLED',
      )
      return
    }

    const bakedFp = bakedFingerprint()
    // A missing baked fingerprint disables only the *dangerous* tier — the
    // cosmetic SHA/toast path below still works. Log it, don't bail.
    if (!bakedFp) {
      console.error(
        '[version-check] no baked compat fingerprint (VITE_ZS_COMPAT_FINGERPRINT missing) — dangerous-staleness checks DISABLED',
      )
    }

    let cancelled = false
    // Checks can overlap (Settings requests one while an interval/visibility
    // check is in flight) and land out of order. Only the newest-issued
    // answer may move the Version row, so an older response can't hide an
    // Update the newer one found. The toast path is deliberately untouched.
    let issued = 0
    let applied = 0
    const POLL_MS = 60_000

    const check = async () => {
      if (cancelled) return
      const seq = ++issued
      const deployed = await fetchDeployedVersion()
      if (cancelled) return

      // Tier order matters: a fingerprint change also changes the SHA, so the
      // dangerous tier must be checked FIRST. When the deploy target's
      // fingerprint is present and differs from ours, raise the app-level
      // banner + soft-block and do NOT toast — the banner supersedes the toast
      // for this state (never both). Comparing against the SAME deploy target's
      // version.json keeps preview-vs-prod env differences from false-tripping.
      if (bakedFp && deployed.fingerprint && deployed.fingerprint !== bakedFp) {
        markDangerousStaleness()
        return
      }

      if (deployed.sha && seq > applied) {
        applied = seq
        setVersionStatus(deployed.sha !== baked ? 'newer' : 'current')
      }

      // Cosmetic tier — SHA-only re-notify toast, unchanged.
      if (deployed.sha && deployed.sha !== baked && deployed.sha !== notifiedShaRef.current) {
        notifiedShaRef.current = deployed.sha
        showNewVersionToast()
      }
    }

    const onVisibility = () => {
      if (document.visibilityState === 'visible') void check()
    }

    const requestCheck = () => void check()
    runCheck = requestCheck
    void check()
    document.addEventListener('visibilitychange', onVisibility)
    const timer = setInterval(() => void check(), POLL_MS)
    return () => {
      cancelled = true
      if (runCheck === requestCheck) runCheck = null
      document.removeEventListener('visibilitychange', onVisibility)
      clearInterval(timer)
    }
  }, [])
}
