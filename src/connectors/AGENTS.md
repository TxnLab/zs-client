# Connectors

Rules for `src/connectors/`, kept out of the root `AGENTS.md`.

- `VITE_ZS_CONNECTORS=1` — turns on connectors (`src/connectors/`): the
  production UI (Settings → Connectors, and "Use in this chat" in the
  composer's + menu), connector tools in the chat loop, and browser-direct
  OAuth against vendors' hosted MCP servers, whose popup lands on
  `/connectors/callback` (no app shell; needs no session). Also the dev
  probe at `/dev/connectors`. Both routes are `notFound()` without it. Chat-path
  gates use the literal `import.meta.env.VITE_ZS_CONNECTORS === '1'` so the
  code drops out of a build without it (`pnpm run verify:connectors-dce`);
  routes read it via `connectorsEnabled()` in `src/lib/build-target.ts`.
  Deliberately a build flag rather than `import.meta.env.DEV`, which is false
  in every production bundle, previews included. Production sets it, along with the three `VITE_ZS_GOOGLE_*` values below;
  those are Production-only on Vercel, so a preview can't exercise Google
  Drive. The IPFS build never sets it: `.github/workflows/ipfs.yml` passes an
  explicit env list. It also gates the
  local-folder connector (`src/connectors/folder/`: an Obsidian vault or
  project folder picked read-only, indexed in a worker, sealed under
  `dek.connectors` in `zs-folder-index-<cred>`).
- `VITE_ZS_GOOGLE_CLIENT_ID`, `VITE_ZS_GOOGLE_API_KEY`,
  `VITE_ZS_GOOGLE_PROJECT_NUMBER` — the Google Drive connector
  (`src/connectors/drive/`, needs `VITE_ZS_CONNECTORS=1`): the web OAuth
  client, the Picker's API key and the Cloud project number (the Picker's
  `appId`, under which `drive.file` records each picked file's grant; without
  it every picked file later reads as 404). Browser-public by design, read only
  behind the literal flag. Any one blank → Settings shows Google Drive as "Not
  configured" and it is never offered. Google's scripts load only on a Drive
  user action (Connect, Pick files, switching Drive on, a Send that renews the
  token), never at boot; `verify:connectors-dce` checks a flag-off build
  carries neither URL.
