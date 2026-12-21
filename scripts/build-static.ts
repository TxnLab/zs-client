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
import { readFileSync, writeFileSync } from 'node:fs'
import { pinShell } from './pin-shell.ts'

execFileSync('vite', ['build'], {
  stdio: 'inherit',
  env: { ...process.env, VITE_ZS_STATIC_BUILD: '1' },
})

const commitSeconds = Number(
  execFileSync('git', ['log', '-1', '--format=%ct', 'HEAD'], { encoding: 'utf8' }).trim(),
)
const shell = pinShell(readFileSync('dist/client/_shell.html', 'utf8'), commitSeconds)

// A static host or IPFS gateway serves index.html, not the Start server's
// _shell.html; public/_redirects sends every deep link to it.
for (const file of ['_shell.html', 'index.html']) writeFileSync(`dist/client/${file}`, shell)
console.log(`build-static: pinned the shell to ${commitSeconds}; wrote dist/client/index.html`)
