// CI guard for the version-check safety mechanism (both tiers). Both the
// cosmetic re-notify toast and the dangerous-staleness banner depend on values
// baked into the bundle via a fragile config-time `process.env` mutation that
// Vite/Rolldown must inline (see vite.config.ts). If inlining ever fails,
// `useVersionCheck` finds no baked value and the whole system silently
// disables — no toast, no banner, ever, with nothing reporting it. A safety
// mechanism that can switch itself off with no signal is not a safety
// mechanism, so this guard refuses to ship such a build.
//
// ("Reliability prerequisite — dev-visible baked-value hardening").
//
// Run after `pnpm build` (wired into .github/workflows/ci.yml + ipfs.yml).
// Two assertions:
//   1. dist/client/version.json carries non-empty `commitSha` +
//      `compatFingerprint`.
//   2. Both literal values actually appear inside the emitted client JS —
//      proof the `import.meta.env.*` reads were replaced with real strings and
//      not left as `undefined`.

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// The client output dir differs by build shape:
//   - Nitro/Vercel build (`pnpm build`)          → .output/public
//   - static IPFS build (VITE_ZS_STATIC_BUILD) → dist/client
// Use whichever carries the emitted version.json. (We scan only the CLIENT
// output for the inline check, never .output/server.)
const CLIENT_DIR_CANDIDATES = ['.output/public', 'dist/client']

function fail(message) {
  console.error(`::error::check-baked-version: ${message}`)
  process.exit(1)
}

const CLIENT_DIR = CLIENT_DIR_CANDIDATES.find((dir) => existsSync(join(dir, 'version.json')))
if (!CLIENT_DIR) {
  fail(`no version.json under any of ${CLIENT_DIR_CANDIDATES.join(', ')}. Did \`pnpm build\` run?`)
}

// 1. version.json has real, non-empty baked values.
let version
try {
  version = JSON.parse(readFileSync(join(CLIENT_DIR, 'version.json'), 'utf8'))
} catch (err) {
  fail(`could not read ${CLIENT_DIR}/version.json (${err.message}).`)
}

const required = ['commitSha', 'compatFingerprint']
for (const key of required) {
  const value = version[key]
  if (typeof value !== 'string' || value.length === 0) {
    fail(`version.json is missing a non-empty \`${key}\` (got ${JSON.stringify(value)})`)
  }
}

// 2. Both literals are inlined into the client bundle. Recursively gather every
// emitted .js file and assert each baked string is present as a literal.
function collectJs(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectJs(path))
    else if (/\.m?js$/.test(entry.name)) out.push(path)
  }
  return out
}

const jsFiles = collectJs(CLIENT_DIR)
if (jsFiles.length === 0) fail(`no .js files found under ${CLIENT_DIR}`)
const bundle = jsFiles.map((file) => readFileSync(file, 'utf8')).join('\n')

for (const key of required) {
  if (!bundle.includes(version[key])) {
    fail(
      `\`${key}\` (${version[key]}) is NOT inlined into the client bundle — ` +
        `the import.meta.env read was not replaced. version/staleness checks would be DISABLED at runtime.`,
    )
  }
}

// THE INVERSE ASSERTION, and it belongs here rather than beside the others in
// vite.config.ts because it inspects the ARTIFACT instead of the intent.
//
// `VITE_ZS_DEV_TEE_UNPUBLISHED` widens the bundled TEE allowlist so a local
// client can verify an unpublished node build. vite.config.ts refuses it for a
// static or MainNet build — but that guard reads `VITE_ALGOD_NETWORK`, so it
// does not fire for a `pnpm build` with the network set to testnet, which a
// developer runs and could deploy by hand. Such a build baked a
// personal-registry image reference into `.output/public/assets/` and threw
// nothing.
//
// Checking the emitted bytes is immune to which variables happened to be set,
// to which dashboard configured them, and to any future build mode. This runs
// as `pnpm verify:build` in both ci.yml and ipfs.yml.
//
// It keys on the SWITCH, because the four value lists are inert without it and
// their digests are legitimate strings a bundle could carry for other reasons.
const devTeeSwitch = /VITE_ZS_DEV_TEE_UNPUBLISHED\s*:\s*(["'`])(?!\1)([^"'`]*)\1/g
for (const m of bundle.matchAll(devTeeSwitch)) {
  const value = m[2]
  // Mirrors parseDevOverrides' reading of "on": exactly "1" or "true".
  if (value === '1' || value === 'true') {
    fail(
      `VITE_ZS_DEV_TEE_UNPUBLISHED is inlined as ${JSON.stringify(value)} in the client bundle. ` +
        `That widens the TEE allowlist so this build vouches for node images and compose ` +
        `skeletons that were never published — the single guarantee confidential mode is sold ` +
        `on. Unset it (and the VITE_ZS_DEV_TEE_* lists), delete .output/ and dist/, and rebuild.`,
    )
  }
}

// A package imported by its bare name can't load in a browser: the page has no
// import map. The bundler resolves such imports unless the package marks one
// `@vite-ignore`, and then only the built app breaks, when a user reaches that
// code; the dev server resolves it. Unifold's Solana wallet payment shipped
// that way (patches/).
//
// `@stripe/crypto` is the one we leave: its screen is off
// (src/funding/onramp/unifold-config.ts).
const UNREACHED_IMPORTS = new Set(['@stripe/crypto'])
for (const [, , name] of bundle.matchAll(/\bimport\(\s*(["'`])([@a-z][^"'`:]*)\1\s*\)/g)) {
  if (!UNREACHED_IMPORTS.has(name)) {
    fail(
      `the client bundle has \`import('${name}')\`, which no browser can resolve. ` +
        'Find the package that hides it from the bundler (`@vite-ignore`), then update or patch it.',
    )
  }
}

console.log(
  `check-baked-version: OK — commitSha (${version.commitSha}) and compatFingerprint (${version.compatFingerprint}) inlined into ${jsFiles.length} JS file(s); no dev TEE override baked in.`,
)
