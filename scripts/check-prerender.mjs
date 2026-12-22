// CI guard: `vite build` exits 0 even when the SPA-shell prerender fails. The
// prerender boots the built server and requests `/`, so a failure usually means
// that server can't start (a module Nitro left out of `.output/server`, say),
// and without this the first sign is a failed deploy after the merge.
//
// `pnpm build:static` needs no such check: scripts/build-static.ts reads the
// shell and throws when it is missing.

import { existsSync, readFileSync } from 'node:fs'

const SHELL = '.output/public/_shell.html'

function fail(message) {
  console.error(`::error::check-prerender: ${message}`)
  process.exit(1)
}

if (!existsSync(SHELL)) {
  fail(
    `no ${SHELL}, so the prerender failed or \`pnpm build\` didn't run. ` +
      'Look for the error after "[prerender]" in the build log.',
  )
}

// An error page or an empty body would load none of the app.
if (!readFileSync(SHELL, 'utf8').includes('/assets/')) {
  fail(`${SHELL} loads nothing from /assets/, so it isn't the app shell.`)
}

console.log(`check-prerender: OK — ${SHELL} loads the app.`)
