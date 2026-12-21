// Builds the static IPFS bundle into dist/client so that anyone who builds
// the same commit gets the same files, and so the same CID as the copy
// ipfs.zerosignal.ai serves. `.github/workflows/ipfs.yml` publishes what this
// writes; the README's "Verify the IPFS copy" is the rebuild recipe.
//
// `vite build` alone is reproducible but for one value: TanStack Start's
// SPA-shell prerender writes the wall-clock time into each dehydrated route
// match of `_shell.html` (`u:<ms>`, the match's updatedAt). This pins it to the
// commit's own time. That is in the past, as the prerender time already is by
// the time anyone loads the shell, so it changes nothing the router does on
// hydration. SOURCE_DATE_EPOCH is ignored on purpose: some shells export one
// (Nix does), and the rebuild would then miss the published CID.

import { execFileSync } from 'node:child_process'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'

const SHELL = 'dist/client/_shell.html'

execFileSync('vite', ['build'], {
  stdio: 'inherit',
  env: { ...process.env, VITE_ZS_STATIC_BUILD: '1' },
})

const commitSeconds = execFileSync('git', ['log', '-1', '--format=%ct', 'HEAD'], {
  encoding: 'utf8',
}).trim()
if (!/^\d+$/.test(commitSeconds)) {
  throw new Error(
    `build-static: no commit time to pin the shell to (got ${JSON.stringify(commitSeconds)})`,
  )
}
const pinnedMs = `${commitSeconds}000`

// The serialized match is {i:"<route id>",u:<ms>,s:"<status>",...}. Matching
// the whole prefix keeps the replacement to that one field.
const matchTime = /(\{i:"[^"]*",u:)\d+(,s:")/g
const shell = readFileSync(SHELL, 'utf8')
let pinned = 0
const out = shell.replace(matchTime, (_, head, tail) => {
  pinned++
  return `${head}${pinnedMs}${tail}`
})
// Zero means TanStack changed how it serializes the shell. Fail rather than
// publish a bundle that no longer rebuilds to its CID.
if (pinned === 0) {
  throw new Error(
    `build-static: found no route-match time in ${SHELL}; update this script for the new shell`,
  )
}
writeFileSync(SHELL, out)

// A static host or IPFS gateway serves index.html, not the Start server's
// _shell.html; public/_redirects sends every deep link to it.
copyFileSync(SHELL, 'dist/client/index.html')
console.log(
  `build-static: pinned ${pinned} route-match times to ${pinnedMs}; wrote dist/client/index.html`,
)
