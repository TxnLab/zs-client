// Guard: a build WITHOUT `VITE_ZS_CONNECT=1` carries no ZeroSignal Connect code.
//
// Connect (`src/connect/`, the `/connect` route, the worker's connect handlers
// and the Settings "App accounts" entry) is behind that build flag. Every gate
// is the literal `import.meta.env.VITE_ZS_CONNECT === '1'`, which the bundler
// folds away; a gate written another way, a static import from the app graph,
// or a string constant built at module scope would silently ship the card-key
// salts, lock names and AADs to every user. The session worker is a separate
// chunk, so it is scanned like everything else. Same failure shape as
// check-connectors-dce.mjs.
//
// Run after a `pnpm build` WITHOUT the flag (via `pnpm run verify:connect-dce`).
// A build made with `VITE_ZS_CONNECT=1` in this script's environment is not
// checked: the code is meant to be there.

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const OUTPUT_DIR_CANDIDATES = ['.output', 'dist']

// Plain substrings that exist only inside Connect code.
const FORBIDDEN = [
  'zerosignal/connect-grant/v1', // connect/grant-key.ts, the salt of a site's key on a grant
  'zerosignal/connect-grant-lease/v1', // connect/grant-key.ts, the lease's salt
  'zerosignal/connect/v1', // connect/seed.ts, the card key's salt
  'zerosignal/connect-tombstone/v1', // connect/tombstone.ts, the tombstone key's salt
  // Not the bare `zs-connect-` prefix of the IndexedDB name: the connectors
  // popup is named `zs-connect-<vendor>` (connectors/ui/use-connector-connect.ts),
  // so production carries that prefix anyway. The store is covered by its AAD.
  'zs-connect:', // connect/op-lock.ts, the Web Lock name
  'connect:note:', // connect/fund-note.ts, the funding note's AAD
  'connect:app:', // connect/app-store.ts, the store's AAD
  'this origin may not connect', // auth/worker-protocol.ts, the connectGrantSeed refusal
  'not the tombstone call for this key', // auth/worker-protocol.ts, the tombstone-key refusal
  'could not tell whether the group landed', // connect/send-group.ts, the undecided send
  'zs-connect-revoke-floor', // connect/revoke-floor.ts, the floor's storage key
  'zs-connect-off-empty-cards', // connect/off-empty-cards.ts, the storage key of the cards read as off and empty
  'the revoke confirmed, but the chain does not show it', // connect/revoke.ts
  'Could not get a price for converting USDC to ALGO', // connect/approve.ts, a failed quote
  'nothing was set aside for the app', // connect/approve.ts, a group that cannot land
  'Before you move, switch off', // connect/move-gate.ts, a move held back
  'Recording this costs', // connect/app-row-copy.ts, the switch-off dialog
  'is now under your key', // connect/app-row-copy.ts, a held row's line
  'Waiting for a request the app started', // connect/app-row-copy.ts, a row's line
  'Getting your money back', // connect/app-row-copy.ts, a run's stage
  'can no longer connect to ZeroSignal', // connect/top-up-copy.ts, a delisted row's line
  'before topping up an app', // connect/top-up-copy.ts, the top-up dialog's no-USDC note
  'setup deposit is short of what it needs', // connect/top-up-copy.ts, the top-up cost card
  'Its key no longer works. Switch it off', // connect/grant-row-copy.ts, a stopped row's line
  'Pick at least one operator', // connect/operator-choice.ts, an empty pick
  'App accounts', // chat/settings/categories.ts, the Settings label
  'Apps and agents you have set money aside for', // its description
  'zerosignal/agent-grant/v1', // connect/agent-key.ts, the salt of a secret's key on the user's own grant
  'connect:name:', // connect/agent-names.ts, the names' AAD
  'ZS_GRANT_TOKEN', // connect/agent-row-copy.ts, what to save a secret as
  'None of its secrets work', // connect/agent-row-copy.ts, a stopped grant's line
]

// `dek.connect` and `dek.connect.note` (the HKDF infos) are matched only as a
// whole quoted string. As substrings they would hit `dek.connectors`, the
// different, always-shipped connectors feature, and `dek.connect` is a prefix
// of `dek.connect.note`. The quote on both sides is what tells them apart.
const FORBIDDEN_QUOTED = [/["'`]dek\.connect["'`]/, /["'`]dek\.connect\.note["'`]/]

function fail(message) {
  console.error(`::error::check-connect-dce: ${message}`)
  process.exit(1)
}

if (process.env.VITE_ZS_CONNECT === '1') {
  console.log(
    'check-connect-dce: does not apply: VITE_ZS_CONNECT=1 is set, so this build is meant to carry Connect.',
  )
  process.exit(0)
}

const OUTPUT_DIR = OUTPUT_DIR_CANDIDATES.find((dir) => existsSync(dir))
if (!OUTPUT_DIR) {
  fail(`no build output under any of ${OUTPUT_DIR_CANDIDATES.join(', ')}. Did \`pnpm build\` run?`)
}

// The docs corpus (src/docs-corpus/corpus.json, emitted as its own asset) is
// the text of docs.zerosignal.ai, in every build on purpose. The docs describe
// Connect in the app's own words ("App accounts", "Waiting for a request the
// app started"), so the corpus carries marker strings without carrying any
// Connect code. Only that one data file is passed over; the same words in a
// script chunk still fail.
const DOCS_CORPUS_ASSET = /^corpus-[\w-]+\.json$/

// Every text asset, in any subdirectory (client chunks, the server bundle and
// worker chunks alike). Source maps are skipped: they embed source text.
function collectFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectFiles(path))
    else if (DOCS_CORPUS_ASSET.test(entry.name)) continue
    else if (/\.(js|mjs|cjs|html|json|css|txt)$/.test(entry.name)) out.push(path)
  }
  return out
}

const files = collectFiles(OUTPUT_DIR)
if (!files.some((file) => /\.(js|mjs|cjs)$/.test(file))) {
  fail(`no JS files found under ${OUTPUT_DIR}`)
}

const found = new Map()
function note(label, file) {
  if (!found.has(label)) found.set(label, [])
  found.get(label).push(file)
}
for (const file of files) {
  const source = readFileSync(file, 'utf8')
  for (const needle of FORBIDDEN) {
    if (source.includes(needle)) note(`"${needle}"`, file)
  }
  for (const pattern of FORBIDDEN_QUOTED) {
    if (pattern.test(source)) note(`${pattern}`, file)
  }
}

if (found.size > 0) {
  const lines = [...found].map(([label, where]) => `${label}\n    ${where.join('\n    ')}`)
  fail(
    `Connect code leaked into a build without VITE_ZS_CONNECT=1:\n  ${lines.join('\n  ')}\n` +
      "Gate with the literal `import.meta.env.VITE_ZS_CONNECT === '1'` and reach Connect " +
      'modules by dynamic import only.',
  )
}

console.log(
  `check-connect-dce: OK — none of ${FORBIDDEN.length + FORBIDDEN_QUOTED.length} Connect markers ` +
    `found in ${files.length} emitted files under ${OUTPUT_DIR}/.`,
)
