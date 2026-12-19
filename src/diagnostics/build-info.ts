// Shared build info shape consumed by the About tab and the inline
// "Help us debug" bundle. Reads `import.meta.env` lazily so SSR /
// node-side calls (tests) don't crash on `navigator` / `window`
// access. The values are best-effort — Vite injects `MODE` / `DEV` /
// `PROD` at build time, and `__BUILD_COMMIT_SHA__` is wired through
// `vite.config.ts`'s define block if available.

export interface BuildInfo {
  commitSha: string
  compatFingerprint: string
  deployEnv: string
  mode: string
  dev: boolean
  prod: boolean
  timestamp: string
  viewport: string
  userAgent: string
  diagnostics: string
  /** True when a baked value is absent, so the version-check (and thus the
   * cosmetic re-notify toast and/or the dangerous-staleness banner) silently
   * can't run. Surfaced in the diagnostics About tab as a dev-visible signal
   * that a build misconfig has disabled staleness checks. */
  stalenessChecksDisabled: boolean
}

export function getBuildInfo(): BuildInfo {
  // Key by key, never `import.meta.env` whole: a whole-object read makes Vite
  // inline EVERY `VITE_` value into this chunk, including ones only
  // flag-gated code may carry (the Google Drive connector's), which
  // `verify:connectors-dce` then finds in a build without the flag.
  const env = {
    VITE_ZS_COMMIT_SHA: import.meta.env.VITE_ZS_COMMIT_SHA,
    VITE_COMMIT_SHA: import.meta.env.VITE_COMMIT_SHA,
    VITE_ZS_COMPAT_FINGERPRINT: import.meta.env.VITE_ZS_COMPAT_FINGERPRINT,
    VITE_ZS_DEPLOY_ENV: import.meta.env.VITE_ZS_DEPLOY_ENV,
    VITE_ZS_DIAGNOSTICS: import.meta.env.VITE_ZS_DIAGNOSTICS,
    MODE: import.meta.env.MODE,
    DEV: import.meta.env.DEV,
    PROD: import.meta.env.PROD,
  }
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '—'
  const viewport =
    typeof window !== 'undefined' ? `${window.innerWidth} × ${window.innerHeight}` : '—'
  const commitSha =
    (env.VITE_ZS_COMMIT_SHA as string | undefined) ??
    (env.VITE_COMMIT_SHA as string | undefined) ??
    'unknown'
  const compatFingerprint = (env.VITE_ZS_COMPAT_FINGERPRINT as string | undefined) ?? 'unknown'
  return {
    commitSha,
    compatFingerprint,
    deployEnv:
      (env.VITE_ZS_DEPLOY_ENV as string | undefined) ??
      (env.MODE as string | undefined) ??
      'unknown',
    mode: env.MODE ?? '—',
    dev: Boolean(env.DEV),
    prod: Boolean(env.PROD),
    timestamp: new Date().toISOString(),
    viewport,
    userAgent: ua,
    diagnostics: String(env.VITE_ZS_DIAGNOSTICS ?? ''),
    // A missing commit SHA disables both tiers; a missing fingerprint disables
    // the dangerous tier. Either is a build misconfig worth surfacing. (In a
    // real `vite dev` run both are absent by design — the tab reads DISABLED,
    // which is accurate: version.json polling doesn't run in dev.)
    stalenessChecksDisabled: commitSha === 'unknown' || compatFingerprint === 'unknown',
  }
}
