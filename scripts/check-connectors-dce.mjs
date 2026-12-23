// Guard: a build WITHOUT `VITE_ZS_CONNECTORS=1` carries no connector code.
//
// Connectors live on the `feat/connectors` integration branch and must stay
// inert anywhere the flag is unset. Every chat-path gate leads with the literal
// `import.meta.env.VITE_ZS_CONNECTORS === '1'` and app code reaches connector
// modules only by dynamic import, so Rolldown drops them; a gate written as a
// call to `connectorsEnabled()`, or a static import from the app graph, would
// silently ship them again. Same failure shape as check-dev-closeout-dce.mjs.
//
// Run after a `pnpm build` without the flag (via `pnpm run verify:connectors-dce`).
//
// A build WITH the flag is checked too, for the one thing it must never carry:
// the dev server's fixture-capture path, which keeps a lookup's raw vendor
// result beside the sent text. Behind `import.meta.env.DEV`, which is false in
// every production bundle (previews included), so a preview or production tab
// never holds more of a vendor's output than the model was sent.

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const OUTPUT_DIR_CANDIDATES = ['.output', 'dist']

// Strings that exist only inside the connector modules or the MCP SDK.
const FORBIDDEN = [
  'zs-connectors-refresh', // token-refresh.ts
  'dek.connectors', // codec-store.ts
  'request:connector-call', // chat-connectors.ts
  'connector_unavailable', // client-tools.ts, the unoffered-connector stub
  'connector arguments omitted', // diagnostics-scrub.ts
  'linear__', // chat-allowlist.ts / connector-name.ts
  'mcp-session-id', // @modelcontextprotocol/client
  'hayai:connectorGuard', // guardrails.ts, the dev switches
  'request:connector-guardrails', // guardrails.ts
  'connector_status', // guardrails.ts, the model-side status block
  'hayai:connectorPrivate', // settings.ts, Private connectors
  'hayai:connectorApprovals', // settings.ts, the approval preferences
  'Linear, Notion and Google Drive', // settings/categories.ts, the Connectors entry
  'Only use attested nodes for connectors', // ui/copy.ts ATTESTED_MODE_COPY, Settings
  "aren't available with this model", // guardrails.ts CONNECTOR_STATUS_LINES
  'connectors are read-only: you can look things up', // guardrails.ts CONNECTOR_STATUS_LINES
  'connector_attested_required', // pipeline.ts / listeners.ts / error-catalog.ts refusal
  'connector_attestation_pending', // the same refusal while the node's key is unchecked
  "this node's key hasn't been checked yet", // guardrails.ts TAINTED_PENDING_COPY, ui/copy.ts
  'can only continue on an attested node', // guardrails.ts TAINTED_REFUSAL_COPY, the refusal card
  'through an attested node. The operator', // ui/copy.ts, the review card's passthrough line
  "Couldn't continue: this reply's connector content", // chat/message-view.tsx, the resume refusal
  "Stopped: this node didn't pass the connector check", // chat/message-view.tsx, the resume refusal's cut-off row
  'No answer: the model kept looking things up', // chat/message-view.tsx, connector-unanswered's cut-off row
  'Web search is off from here on', // ui/composer-connectors.tsx, the thread row (5a)
  "Connectors aren't available with this model", // use-composer-notice.ts (5b)
  'Web search is off in chats that use connectors', // ui/composer-connectors.tsx, the + menu
  'Use in this chat', // ui/composer-connectors.tsx, the + menu
  'Continue in a new chat', // ui/composer-connectors.tsx, the refusal card (5d)
  'This chat used connectors', // settings/web-tools-section.tsx, the Tools popover (5a)
  'needs reconnecting', // ui/composer-connectors.tsx chips, chat-connectors.ts toast
  'Stored only on this device.', // ui/connectors-section.tsx
  'folder__', // chat-allowlist.ts / connector-name.ts, the local-folder tools
  'notes__', // connector-name.ts, the local folder's pre-rename prefix (taint only)
  'request:folder-index', // folder/folder.ts
  'zs-folder-index', // folder/store.ts
  'zs-folder-engine', // folder/engine.ts + folder.worker.ts message tag
  'connectors:folder-index', // folder/store.ts AAD
  'node-ignore', // the `ignore` package: folder/walk.ts must keep importing it lazily
  'abandon ability able about above', // folder/bip39-english.ts, the seed-phrase wordlist
  // The folder's document path (folder/extract.ts, folder-index.ts). Not a
  // parse5 string: parse5 ships in the server bundle anyway (rehype-katex's
  // hast-util-from-html), and the attachment path's `extractHtml` never loads it.
  'pdf worker stopped', // folder/extract.ts
  'reading a document needs an extractor', // folder/folder-index.ts
  'Not searchable: ', // folder/folder-index.ts, folder__list's overview
  'The user declined this lookup.', // chat-connectors.ts CONNECTOR_DECLINED_OUTPUT
  'request:connector-approval', // chat-connectors.ts, the approval journal
  'Send this to the model?', // ui/connector-card.tsx, the review card
  'Not answered in time', // ui/connector-activity.tsx, the expired line
  'request:connector-resume', // pipeline.ts, the resume check
  'connector-resume-refused', // pipeline.ts / message-view.tsx footer reason
  'accounts.google.com/gsi/client', // drive/google-loader.ts: no Google script without the flag
  'apis.google.com/js/api.js', // drive/google-loader.ts, the Picker's loader
  'googleapis.com/drive/v3', // drive/api.ts
  'drive__', // chat-allowlist.ts / connector-name.ts, the Google Drive tools
  'connectors:drive', // drive/store.ts AAD
  'Your picked files are kept', // ui/connectors-section.tsx / chat-connectors.ts, Drive reconnect
  'zs-drive-picker-close', // drive/picker.ts, our Close over Google's Picker
  "may be blocking Google's cookies", // drive/session.ts PICKER_CLOSED_HINT
  'Brave Shields may block', // ui/brave-hint.tsx, Google Drive
  'Brave blocks folder access by default', // ui/brave-hint.tsx, Local folder
  // Its values are env-dependent, so the check is on the names: they appear only
  // if some module inlines `import.meta.env` whole, which carries the values too.
  'VITE_ZS_GOOGLE', // drive/config.ts
]

// Dev-server-only fixture capture: absent from EVERY production build.
const DEV_ONLY = [
  'Copy raw + sent (dev)', // ui/connector-card.tsx DevCaptureButton
  'devRawResult', // chat-connectors.ts / turn-store.ts, the raw result kept for it
]

function fail(message) {
  console.error(`::error::check-connectors-dce: ${message}`)
  process.exit(1)
}

const flagOn = process.env.VITE_ZS_CONNECTORS === '1'
const needles = flagOn ? DEV_ONLY : [...FORBIDDEN, ...DEV_ONLY]

const OUTPUT_DIR = OUTPUT_DIR_CANDIDATES.find((dir) => existsSync(dir))
if (!OUTPUT_DIR) {
  fail(`no build output under any of ${OUTPUT_DIR_CANDIDATES.join(', ')}. Did \`pnpm build\` run?`)
}

function collectFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectFiles(path))
    else if (/\.(js|mjs|cjs)$/.test(entry.name)) out.push(path)
  }
  return out
}

const files = collectFiles(OUTPUT_DIR)
if (files.length === 0) fail(`no JS files found under ${OUTPUT_DIR}`)

const leaks = []
for (const file of files) {
  const source = readFileSync(file, 'utf8')
  for (const needle of needles) {
    if (source.includes(needle)) leaks.push(`${file}: "${needle}"`)
  }
}

if (leaks.length > 0 && flagOn) {
  fail(
    `dev-only fixture capture leaked into a production build:\n  ${leaks.join('\n  ')}\n` +
      'Keep it behind the literal `import.meta.env.DEV`, which the bundler folds to false.',
  )
}
if (leaks.length > 0) {
  fail(
    `connector code leaked into a build without VITE_ZS_CONNECTORS=1:\n  ${leaks.join('\n  ')}\n` +
      "Gate with the literal `import.meta.env.VITE_ZS_CONNECTORS === '1'` and reach connector " +
      'modules by dynamic import only.',
  )
}

console.log(
  `check-connectors-dce: OK — none of ${needles.length} ${flagOn ? 'dev-only capture' : 'connector'} ` +
    `markers found in ${files.length} emitted JS files under ${OUTPUT_DIR}/.`,
)
