// CI guard for the local-dev test-account close-out's dead-code elimination.
//
// The close-out (src/chat/dev/close-test-account-dialog.tsx and the
// src/algorand/dev-closeout-* engine it pulls in) sweeps an account's entire
// balance to an address and closes it. It must exist ONLY in local dev builds:
// every call site leads with a literal `import.meta.env.DEV`, which `pnpm build`
// replaces with `false` so Rollup drops the branch and tree-shakes the whole
// module graph away.
//
// That guarantee is invisible when it breaks. Swapping the static import for a
// `React.lazy`, hoisting a helper into a production module, or gating on a
// runtime function instead of the literal all silently ship the tool — and
// nothing else would report it. This is the same failure shape
// check-baked-version.mjs exists for, and an earlier DevRequestInspector leak
// is the precedent: a runtime gate alone does not trigger DCE.
//
// Run after `pnpm build` (via `pnpm run verify:dce`).

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// Same output-shape candidates as check-baked-version.mjs:
//   - Nitro/Vercel build (`pnpm build`)        → .output/public (+ .output/server)
//   - static IPFS build (VITE_ZS_STATIC_BUILD) → dist/client
// Both halves of the Nitro output are scanned: the sidebar is SSR-rendered, so a
// leak could land in the server bundle as easily as the client one.
const OUTPUT_DIR_CANDIDATES = ['.output', 'dist']

// Strings that exist ONLY inside the dev-closeout module graph. The UI copy
// catches a leaked component; the sentinel catches a leaked engine even if the
// copy were reworded. `DEV_CLOSEOUT_SENTINEL` is also logged at runtime, so it
// cannot be minified away independently of the module that would leak.
const FORBIDDEN = [
  'Close test account',
  'zs-dev-closeout',
  'VITE_ZS_DEV_CLOSEOUT_TARGET',
  // Function names survive minification when exported across chunk boundaries;
  // a hit here means the engine is reachable even if the dialog was dropped.
  'preflightCloseout',
  'submitSourceSignedCloseSweep',
]

function fail(message) {
  console.error(`::error::check-dev-closeout-dce: ${message}`)
  process.exit(1)
}

const OUTPUT_DIR = OUTPUT_DIR_CANDIDATES.find((dir) => existsSync(dir))
if (!OUTPUT_DIR) {
  fail(`no build output under any of ${OUTPUT_DIR_CANDIDATES.join(', ')}. Did \`pnpm build\` run?`)
}

function collectFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectFiles(path))
    // .mjs / .cjs as well as .js — the Nitro server output uses .mjs.
    else if (/\.(js|mjs|cjs)$/.test(entry.name)) out.push(path)
  }
  return out
}

const files = collectFiles(OUTPUT_DIR)
if (files.length === 0) fail(`no JS files found under ${OUTPUT_DIR}`)

const leaks = []
for (const file of files) {
  const source = readFileSync(file, 'utf8')
  for (const needle of FORBIDDEN) {
    if (source.includes(needle)) leaks.push(`${file}: "${needle}"`)
  }
}

if (leaks.length > 0) {
  fail(
    `the local-dev close-out leaked into the production bundle:\n  ${leaks.join('\n  ')}\n` +
      'Every call site must lead with the literal `import.meta.env.DEV` (never React.lazy, ' +
      'a top-level dynamic import, or a runtime-only gate).',
  )
}

console.log(
  `check-dev-closeout-dce: OK — none of ${FORBIDDEN.length} dev-closeout markers found in ` +
    `${files.length} emitted JS files under ${OUTPUT_DIR}/.`,
)
