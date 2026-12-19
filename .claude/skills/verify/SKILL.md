---
name: verify
description: Build, launch, and drive zs-client in a real browser to verify changes end-to-end. Use when verifying UI/behavior changes in the running app (not via tests).
---

# Verifying zs-client changes at runtime

## Launch

Discovery needs `VITE_ZS_ESCROW_APP_ID`, so copy the example env first; the
build defaults to testnet.

```bash
pnpm install
cp .env.example .env.local   # skip if it exists
pnpm run dev          # vite dev on http://localhost:3000 (background it)
curl -s -o /dev/null -w "%{http_code}" http://localhost:3000/login   # 200 = up
```

The first page load after an install makes Vite optimize dependencies: the
browser gets `504 (Outdated Optimize Dep)` and reloads itself. Wait for that
before judging the page, or delete `node_modules/.vite` and load once to warm
it.

## Stop

Kill **only the process listening on the port**:

```bash
lsof -ti tcp:3000 | xargs kill
```

Never `pkill -f vite` (or any name pattern). It matches every process whose
command line contains the substring, and on a dev machine that includes
Chromium/Electron helpers, so it kills the editor, browser and desktop apps
too.

## Drive with Playwright (already in node_modules)

On a fresh machine, run `pnpm exec playwright install chromium` once. If a
Chromium is installed elsewhere, pass its path as `executablePath`.

Write an `.mjs` script importing from the repo's own install:

```js
import { chromium, devices } from '<repo>/node_modules/playwright/index.mjs'
const browser = await chromium.launch({ headless: true, args: ['--enable-unsafe-swiftshader'] })
```

If the launch says the browser executable doesn't exist, the repo's Playwright
is a different version from the one whose browser is installed. Point
`executablePath` at an installed Chromium (in Claude Code cloud sessions,
`/opt/pw-browsers/chromium`, with `--no-sandbox`) rather than downloading one.

## Sign in headless

A passkey account needs the PRF extension. Chromium's virtual authenticator has
it, so a script can create an account with no person present:

```js
const context = await browser.newContext()
const page = await context.newPage()
const cdp = await context.newCDPSession(page)
await cdp.send('WebAuthn.enable')
await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
  protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
  hasUserVerification: true, isUserVerified: true,
  automaticPresenceSimulation: true, hasPrf: true } })
await page.goto('http://localhost:3000/login', { waitUntil: 'load' })
await page.getByRole('button', { name: 'Create new account' }).click()
// lands on /chat/new, signed in, with a new testnet account
```

- **Make a new account each run.** A credential exported with
  `WebAuthn.getCredentials` and added to another context signs in without its
  PRF secret, so the app refuses it ("This passkey manager isn't supported").
  Reloads and lock/unlock work inside the context that made it.
- **"No operators are available right now"** has three causes. Check the
  console before blaming your change. `VITE_ZS_ESCROW_APP_ID not set` means
  there's no `.env.local`. `[zs/funding] session funding failed` means algod
  (Nodely by default) is unreachable. With neither, the network has no
  operator online, which is the usual state of testnet.
- **A paid turn needs funds.** A new account holds nothing, and nothing here
  funds it. Check UI and flows up to the send, and say so when a check stopped
  there.

Gotchas learned the hard way:

- **Never `waitUntil: 'networkidle'`** — the dev server's HMR websocket keeps
  the network busy forever. Use `'load'` + explicit `waitForTimeout`.
- **WebGL2 works headless** with `--enable-unsafe-swiftshader` (SwiftShader,
  `EXT_color_buffer_float` available). But **pixel readback via
  `drawImage(webglCanvas)` reads blank** (no `preserveDrawingBuffer`) — use
  `page.screenshot()` (compositor output) as evidence instead.
- **Dev mode double-invokes effects** (StrictMode-style mount→cleanup→mount)
  even though `src` has no `<StrictMode>`. Any effect whose cleanup destroys
  a resource cached on a DOM node (e.g. `WEBGL_lose_context`) must survive
  re-running on the same node — create the element per effect run rather
  than reusing one.
- Touch emulation: `browser.newContext({ ...devices['iPhone 13'] })` makes
  `(hover: none), (pointer: coarse)` match. `reducedMotion: 'reduce'` and
  `colorScheme: 'light'` are context options too.
- Theme state: localStorage key `hayai:theme` (`system`/`light`/`dark`;
  unset = dark default). Seed via `page.addInitScript()` before `goto`.
- Measure animation activity by wrapping `window.requestAnimationFrame` in an
  `addInitScript` and sampling a counter — good for "loop stopped" claims.

## Useful flows

- `/`, `/pricing`, `/privacy`, `/faq`, `/developers` and `/how-it-works` belong
  to the marketing site. Here `/` goes to `/chat`, and the rest 404.
- Auth-gated routes redirect: a signed-out `/chat` shows `/chat/new` for a
  moment, then lands on `/login`.

## Known noise

- In dev, the router devtools panel throws `Cannot use 'in' operator to search
  for 'subscribe' in undefined`. It happens on `main` too, and production
  builds strip the panel.
- The devtools pipe server logs into the browser console as `[Server] …`
  lines, which echo each other. Filter them out before counting errors.

## Evidence

For each claim, show the output that proves it: a screenshot path, the URL
reached, the console errors (filtered as above), or the text on the page. Pair
each check with a case that should fail, such as the wrong input, a signed-out
visit or a missing flag, and show that it does. A check that only ever passes
proves nothing.
