# Funding

Rules for `src/funding/`, kept out of the root `AGENTS.md`. `.env.example`
has the full prose for each variable.

- `VITE_ZS_ROUTER_API_KEY` — optional override for the Haystack Router API key
  used by the **browser-side** router path (the static build). Defaults to the
  free tracking key published in `@txnlab/haystack-router`'s JSDoc, which is
  baked into the bundle deliberately: it is public, authorizes nothing
  privileged, and custodies no value — see the reasoning next to the funder
  guard in `vite.config.ts`. Set this to a dedicated key when rate-limit
  attribution starts to matter. Distinct from `HAY_ROUTER_API_KEY`, which stays
  server-only and backs the Vercel path; unset, that path uses the free key too,
  so a checkout can swap on mainnet with nothing set.

- `VITE_UNIFOLD_PUBLISHABLE_KEY` — Unifold publishable key (`pk_test_…` /
  `pk_live_…`), the sole third-party provider on both funding surfaces. Two-lane
  picker: Lane 1 "Pay with card or crypto" opens Unifold, whose modal owns the
  payment-method choice across cash rails and non-Algorand crypto; Lane 2 "Send
  ALGO or USDC" is the first-party direct-deposit path (QR + deposit watcher, no
  third party). Unset key → the trigger stays inert. Read via `hasUnifold()` in
  `src/lib/build-target.ts`. This is a *publishable* key, meant to ship in the
  client bundle, hence the `VITE_` prefix — never put the matching `sk_` secret
  key in the client env. Unifold's Algorand support is **mainnet-only** (its
  testnet mode covers only Sepolia / Base Sepolia USDC), so the lane is
  mainnet-gated. Dashboard setup: register the build's origin under Allowed
  Domains; code-level method toggles live in `src/funding/onramp/unifold-config.ts`.

  **Destination asset differs per surface, and the reason is load-bearing.**
  Onboarding requests **native ALGO** because a fresh mainnet account holds no
  ALGO and is not opted into USDC — Algorand rejects an asset transfer to a
  non-opted-in account, and the opt-in itself costs ALGO
  (`MIN_VIABLE_SETUP_MICROALGOS`, `src/funding/funding-floor.ts`). The purchased ALGO
  bootstraps the opt-in, then `use-autoswap.ts` sweeps the surplus into USDC.
  The recurring Balance & funds flow requests **USDC** directly when
  `balances.usdcOptedIn`,
  which skips the router swap and its slippage, falling back to ALGO otherwise.

**Sponsored free-trial faucet** (`src/funding/sponsor-server.ts`) — seeds a
brand-new passkey account with the setup MBR (`SPONSOR_GRANT_MICROALGOS`, ~0.74 ALGO, no USDC) so it can opt
into USDC + the escrow app and chat on free models. Server-only except the
Turnstile site key. The whole feature stays off unless every var below is set,
and the client falls back to the normal self-fund flow; the static IPFS build
never invokes it. Full prose lives in `.env.example`.

- `VITE_TURNSTILE_SITE_KEY` — Cloudflare Turnstile **public** site key, inlined
  into the bundle on purpose. Its presence is what gates the trial affordance
  client-side (`sponsorTrialAvailable()`). The site CSP must allow
  `challenges.cloudflare.com` in both `script-src` and `frame-src` or the widget
  fails silently — no token, no visible error.
- `TURNSTILE_SECRET` — the matching **secret** key; verifies the widget token
  server-side.
- `SPONSOR_FUNDER_MNEMONIC` — funder wallet for the grant. Unlike
  `VITE_FUNDER_MNEMONIC` this never reaches the bundle, so it may custody real
  mainnet ALGO. Keep it topped up; it only ever signs a plain ALGO payment.
- `SPONSOR_HASH_SECRET` — **pepper for the anti-sybil KV keys. Required whenever
  a KV connection is configured** (below): `resolveSponsorStore()` throws at
  request time without it rather than degrading, so a deploy that connects KV
  and forgets this has a dead faucet. ≥32 chars, `openssl rand -hex 32`. Every
  identifier the store persists — account address, credential id, source IP — is
  keyed by HMAC under it, so a KV dump holds no address and no IP. **Rotating it
  resets all dedup state** (existing markers become unreachable, so served
  passkeys could take a second grant; bounded by the on-chain
  already-provisioned check and the daily budget).
- KV REST connection (Upstash Redis / Vercel KV) — backs the dedup / velocity /
  budget state. `resolveUpstashConfig()` auto-detects the names the Vercel and
  Upstash integrations inject, so connecting an Upstash database to the project
  is normally enough; `SPONSOR_KV_REST_URL` / `SPONSOR_KV_REST_TOKEN` are the
  explicit override. It always resolves to the HTTPS REST endpoint plus the
  read-**write** token, never a `rediss://` string or a read-only token.
- `SPONSOR_DAILY_BUDGET_MICROALGOS` — hard cap on total µALGO granted per UTC
  day, the backstop bounding worst-case sybil loss. Required to run the faucet.
- `SPONSOR_PER_IP_DAILY` — max grants per source IP per UTC day (default 1).

**Free-credit issuer** (`src/funding/credit-server.ts`) — ZeroSignal's issuer of
the blind-signed credits Solana nodes reserve part of their free budget for
(proto SPEC "Free credits"); its public key is the one the cluster presets list.
It serves the SPEC's issue wire as server routes (`src/routes/v1.zs.credits*.ts`:
`POST /v1/zs/credits/key`, public, and `POST /v1/zs/credits`), so the SDK's
`httpCreditIssuer` reaches it as it would any issuer. The gate rides in headers
the payer's host adds: `X-Zs-Credential-Id` and `X-Zs-Turnstile-Token`, a token
from a widget rendered with action `free-credit` (a token solved for the sponsor
faucet is refused). Then come per-UTC-day caps per credential, per IP (an IPv6
host by its /64) and in all, shared across the deployments served. The
credential id is the caller's word, so its cap only rations honest users; the
IP and total caps are what bound a sybil. Nothing calls the routes yet: the
client's Solana `Config` sets no `freeCredits`. On zerosignal.ai they also need their
rewrite lines in `zs-website/vercel.json` (Deployment notes below). It
shares the sponsor faucet's `TURNSTILE_SECRET`, `SPONSOR_HASH_SECRET` and KV,
and answers 503 unless those and the vars below are set. Full prose in
`.env.example`.

- `FREE_CREDIT_ISSUER_KEY` — the issuer's Ed25519 master key, PKCS#8 PEM
  (`go run ./cmd/freecreditkey` in `proto/go`). It certifies one RSA day key per
  deployment and day, which the KV keeps sealed under a key derived from it.
  **Every instance must sign with that one day key**: a node that sees two from
  one issuer for one day bars the issuer for the day, so `DayKeys`
  (`credit-issuer.ts`) claims the KV slot with `SET … NX` and the losing instance
  adopts the winner's. Never sign with a day key the KV slot doesn't hold. That
  needs the key **in Production only**, on one KV: a preview or local run holding
  it makes a second day key. And it needs a KV **with eviction off**.
- `FREE_CREDIT_DEPLOYMENTS` — comma-separated deployment ids (standard base64) the
  issuer serves; anything else is refused before a day key is made.
- `FREE_CREDIT_PER_CREDENTIAL_DAILY` (20), `FREE_CREDIT_PER_IP_DAILY` (100),
  `FREE_CREDIT_DAILY_TOTAL` (10000) — the caps.

## Bundle traps

- **The Unifold SDK must never be reached by a static import.**
  `@unifold/connect-react` is ~1 MB. It lives in one chunk behind the dynamic
  `import('./unifold-lane')` in `src/funding/onramp/unifold-card.tsx`. Its
  required peer, `@solana/web3.js`, is a second chunk (~130 KB) that loads when a
  Solana wallet payment is sent. Rollup follows *static* imports straight
  through a `React.lazy` boundary, so a single `import … from
  '@unifold/connect-react'` anywhere in the chat graph silently hoists the whole
  chunk into `chat-view`'s eager dependencies — it still compiles, still
  type-checks, still passes every behavioural test, and every chat page load
  quietly pays for it. `unifold-card.test.ts` scans the source tree and fails if
  any module outside `unifold-lane.tsx` / `unifold-config.ts` imports the SDK.
  Type-only imports (`import type …`) are fine — TypeScript erases them.
- **`@unifold/connect-react` 0.1.82 is patched** (`patches/`). It loads
  `@solana/web3.js` when a user pays from a connected Solana wallet, behind the
  same `/* @vite-ignore */` as below, so the build shipped a bare import no
  browser can resolve. Dev resolves it, so only production broke. The patch
  removes the comment, as Unifold did in 0.1.89: when upgrading to that or later,
  delete the patch, its `patchedDependencies` entry and the hold in
  `renovate.json`. `pnpm verify:build` fails a client bundle holding any other
  `import('package-name')`.
- **`@stripe/crypto` is a devDependency on purpose.** It is an *optional* peer of
  `@unifold/connect-react`, reached only by that SDK's "Pay with Link" screen via
  a bare `import('@stripe/crypto')` carrying `/* @vite-ignore */`. That comment is
  authoritative for both Rolldown and the dep optimizer, so `resolve.alias`
  cannot redirect it and no stub can stand in. Without the package installed the
  **dev server 500s** the first time the card lane loads (`vite:import-analysis`
  resolves the specifier inside the pre-bundled dep). The **build** never needs
  it — it emits the bare specifier verbatim and ships zero Stripe bytes — hence
  `devDependencies`, not `dependencies`. We keep the screen off
  (`enableStripeLink: false` in `unifold-config.ts`), so the import never
  executes. Note the flag is `enableStripeLink`; Unifold's docs call it
  `enablePayWithStripeLink`, which is not on the type and silently does nothing.
