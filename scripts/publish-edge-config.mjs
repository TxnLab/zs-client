// Publishes THIS production build's version marker to Vercel Edge Config — the
// GLOBAL, deployment-independent source of truth the version check reads (see
// src/lib/version-server.ts). Vercel Skew Protection pins a tab to its
// load-time deployment, so a per-deployment baked SHA can never tell an old tab
// that a newer build shipped; a shared store read at request time can.
//
// Reads the just-emitted `version.json` (the exact values
// `scripts/check-baked-version.mjs` validates) and upserts them into Edge
// Config. Runs after `pnpm build` via `vercel.json`'s buildCommand; self-skips
// on preview/dev so those never clobber the production marker.
//
// The build output dir depends on the Nitro preset: `.vercel/output/static` on
// Vercel (vercel preset, auto-detected), `.output/public` locally / in CI
// (node-server preset). We search both, then fall back to a recursive scan.
//
// Required env (set in the Vercel project, Production scope):
//   EDGE_CONFIG_ID   the store id (`ecfg_…`)
//   VERCEL_API_TOKEN an account/team token with Edge Config write access
//   VERCEL_TEAM_ID   only for team-scoped projects (optional otherwise)
// Vercel provides VERCEL_ENV and VERCEL_GIT_COMMIT_SHA automatically.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const { VERCEL_ENV, EDGE_CONFIG_ID, VERCEL_API_TOKEN, VERCEL_TEAM_ID } = process.env

// Preset-specific locations first (fast, unambiguous), newest-preset first.
const VERSION_JSON_CANDIDATES = [
  '.vercel/output/static/version.json', // Vercel build (Nitro vercel preset)
  '.output/public/version.json', // local / GitHub CI (node-server preset)
  'dist/client/version.json', // static SPA build (belt; this script skips non-prod)
]

// Fallback: shallow recursive scan of the build roots, in case a future preset
// changes the exact subpath. Returns the first `version.json` found.
function scanForVersionJson(dir, depth = 5) {
  if (depth < 0 || !existsSync(dir)) return null
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      const found = scanForVersionJson(full, depth - 1)
      if (found) return found
    } else if (entry === 'version.json') {
      return full
    }
  }
  return null
}

function findVersionJson() {
  for (const p of VERSION_JSON_CANDIDATES) if (existsSync(p)) return p
  for (const root of ['.vercel/output', '.output', 'dist']) {
    const found = scanForVersionJson(root)
    if (found) return found
  }
  return null
}

// Only the production deployment is the "latest" users poll against. Previews
// build too, and must not overwrite the shared marker.
if (VERCEL_ENV !== 'production') {
  console.log(`[edge-config] VERCEL_ENV=${VERCEL_ENV ?? 'unset'} — skipping version publish`)
  process.exit(0)
}

// Fail loudly, not silently: a safety mechanism that quietly stops updating is
// not a safety mechanism (mirrors scripts/check-baked-version.mjs).
if (!EDGE_CONFIG_ID || !VERCEL_API_TOKEN) {
  console.error(
    '[edge-config] EDGE_CONFIG_ID and/or VERCEL_API_TOKEN missing — cannot publish version marker. ' +
      'Set both in the Vercel project (Production scope).',
  )
  process.exit(1)
}

const versionJsonPath = findVersionJson()
if (!versionJsonPath) {
  console.error(
    `[edge-config] no version.json found under ${VERSION_JSON_CANDIDATES.join(', ')} ` +
      '(or a recursive scan of .vercel/output, .output, dist). Did `pnpm build` run first?',
  )
  process.exit(1)
}

let commitSha
let compatFingerprint
try {
  ;({ commitSha, compatFingerprint } = JSON.parse(readFileSync(versionJsonPath, 'utf8')))
} catch (err) {
  console.error(`[edge-config] could not read ${versionJsonPath} (${err.message}).`)
  process.exit(1)
}

if (!commitSha || !compatFingerprint) {
  console.error(
    `[edge-config] version.json is missing commitSha/compatFingerprint ` +
      `(got ${JSON.stringify({ commitSha, compatFingerprint })})`,
  )
  process.exit(1)
}

const url = new URL(`https://api.vercel.com/v1/edge-config/${EDGE_CONFIG_ID}/items`)
if (VERCEL_TEAM_ID) url.searchParams.set('teamId', VERCEL_TEAM_ID)

const res = await fetch(url, {
  method: 'PATCH',
  headers: {
    Authorization: `Bearer ${VERCEL_API_TOKEN}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    items: [
      { operation: 'upsert', key: 'deployedSha', value: commitSha },
      { operation: 'upsert', key: 'deployedFingerprint', value: compatFingerprint },
    ],
  }),
})

if (!res.ok) {
  console.error(`[edge-config] publish failed: ${res.status} ${await res.text()}`)
  process.exit(1)
}

console.log(
  `[edge-config] published deployedSha=${commitSha} deployedFingerprint=${compatFingerprint} ` +
    `(from ${versionJsonPath})`,
)
