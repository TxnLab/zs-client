# zs-client

TanStack Start (React) chat app for ZeroSignal — a decentralized,
privacy-focused LLM protocol. Every paid turn runs through the ZeroSignal
payer SDK, [`@txnlab/zerosignal`](https://github.com/TxnLab/zerosignal/blob/main/sdk/README.md),
which reserves a ticket with the node, completes the escrow open on
Algorand, seals the request, opens the sealed response stream, checks the
receipt and settles. The envelope itself —
per-request ephemeral X25519 identity, age-encrypted request body,
ChaCha20-Poly1305 sealed SSE frames — is specified in
[`SPEC.md`](https://github.com/TxnLab/zerosignal/blob/main/SPEC.md) §5.3 and §6 and implemented by the
SDK and `@txnlab/zs-proto`, not by this app. Auth is passkey-only
(WebAuthn PRF → SharedWorker vault → ARC-52 XHD rootKey → Algorand
accounts). Agent-facing guidance is in [`AGENTS.md`](./AGENTS.md).

## Stack

- React 19
- TanStack Start (file-based routing)
- Vite
- Vitest
- `@txnlab/zerosignal` (payer SDK) and `@txnlab/zs-proto` (protocol
  primitives), pinned together
- `age-encryption` (local history at rest)
- `openai` (Responses API types only)

## Development

```bash
pnpm install
cp .env.example .env.local   # discovery needs VITE_ZS_ESCROW_APP_ID from it
pnpm dev                     # http://localhost:3000
```

`pnpm dev` always uses port 3000; for another, run `pnpm exec vite dev --port <n>`.
`scripts/check.sh` runs format, lint, typecheck and tests, and
`pnpm run test:related <file>` runs only the suites that import a file. Run
`scripts/check.sh && pnpm run build` before opening a PR. See
[`CONTRIBUTING.md`](./CONTRIBUTING.md) for the rest.

### Dev tools

- **The ZeroSignal devtools tab.** In a dev build, open the TanStack devtools
  panel (the floating button) and pick "ZeroSignal". With a chat open it shows
  the context window, the last `/v1/responses` request, and controls that
  inject a server error or end the running stream, which is the quickest way to
  see error copy without a node.
- **`/debug`** is the diagnostics page behind "Help us debug": captured
  requests and the event journal. Production turns it on with
  `VITE_ZS_DIAGNOSTICS=1`. In dev, set that in `.env.local` or open
  `/debug?diagnostics=1`.
- **`/dev/router`** shows the Auto-mode router's decision and timings for a
  prompt, and **`scripts/router-eval`** evaluates it offline (see its README).
- **`/dev/analytics`** and **`/dev/calculator`** are the operator statistics
  and earnings pages, built from public on-chain data.
- **`/dev/connectors`** probes the connectors, when `VITE_ZS_CONNECTORS=1`.

## ZeroSignal stream client

`/chat` sends each turn through the SDK `Client` against a live node.
The SDK seals the `application/vnd.zs+json` request, reads the
`event: zs` SSE frames and opens them with ChaCha20-Poly1305 under AAD
bound to (`algorand_tx_id`, `ticket_id`, `frame_index`), per
[`SPEC.md`](https://github.com/TxnLab/zerosignal/blob/main/SPEC.md) §5.3 (streaming response) and §6
(AEAD). The app supplies the SDK's ports — signer, operator registry,
routing stores, ticket journal, spend guard — from
`src/auth/zs-signer.ts`, `src/operators/discovery.ts`,
`src/operators/zs-stores.ts`, `src/persistence/zs-journal.ts` and
`src/funding/zs-spend-guard.ts`, and builds the `Client` in
`src/stream/zs-client.ts`. See [`AGENTS.md`](./AGENTS.md) for what the
app still owns.

### Environment variables

`/chat` requires a live node — the client does not ship an in-process
LLM or envelope stub. The on-chain operator picker is the source of
truth for `(baseUrl, recipient, model, contextWindow, maxOutputTokens)`;
there are deliberately no env-var overrides for those values, since a
build-time constant silently disagrees with what the operator actually
serves.

| Var | Default | Purpose |
|---|---|---|
| `VITE_ZS_ESCROW_APP_ID` | testnet app in `.env.example` | ZeroSignalEscrow app id. Resolved by `resolveEscrowAppId` (`src/algorand/escrow-app-id.ts`) and handed to the SDK, whose `completeOpenGroup` finishes the node's pre-signed open group. |
| `VITE_FUNDER_MNEMONIC` | *(unset)* | Testnet-only mnemonic for the cold-start auto-funder (`src/auth/sign-submit.ts`). `vite.config.ts` refuses a mainnet or static build with it set. See `.env.example` for the full warning. |
| `VITE_ZS_PROXY_TARGET` | *(unset)* | Optional CORS fallback: mounts a Vite dev-server proxy forwarding `/zs/*` to this origin. See "CORS fallback" below. |
| `HAY_ROUTER_API_KEY` | *(unset on testnet)* | Server-only Haystack Router API key for the mainnet ALGO → USDC swap on the Vercel build (`src/funding/router-server.ts`). Request one from support@txnlab.dev. Testnet/localnet falls back to a stub quote. |
| `VITE_ZS_ROUTER_API_KEY` | *(public default)* | Optional router key for the browser-side swap in the static build (`src/funding/router-client.ts`). Defaults to the public tracking key. |

### Quickstart: talking to a deployed node

1. `cp .env.example .env.local`
2. Optionally, set `VITE_FUNDER_MNEMONIC` to a 25-word testnet mnemonic for
   an account funded with ALGO + vUSDC. The auto-funder
   (`src/auth/sign-submit.ts`) seeds freshly derived accounts off it. Without
   it, a new account funds itself from ALGO you deposit, as on mainnet.

`VITE_ZS_ESCROW_APP_ID` ships a working testnet default in
`.env.example`, so no edit is needed unless you want to override it;
the USDC asset id is read from the escrow app's global state. Run
`pnpm dev` and open `/chat` — the on-chain
operator picker handles `(baseUrl, recipient, model, contextWindow,
maxOutputTokens)` from there, all driven by the `/v1/zs/details`
per-operator probe. Every turn goes through the SDK Client, sealed
and receipt-checked.

When no testnet operator is online, the picker says "No operators are
available right now"; that is the network's state, not a broken setup. To run
a turn end to end without one, use the local runbook below.

### Local live-test runbook

Runs `/chat` end-to-end against a node on this machine, talking to a local
LLM backend such as LM Studio.

For a whole local stack (chain, escrow, registration, node), follow the
Algorand section of
[`LOCALNET.md`](https://github.com/TxnLab/zerosignal/blob/main/LOCALNET.md) in
`TxnLab/zerosignal`. It deploys the
escrow on AlgoKit's localnet, registers the node through `ui/`, and runs
`zs-node init`, which finds the models your backend serves and writes the
node's config. Then put these in `.env.local`:

```bash
VITE_ALGOD_NETWORK=localnet
VITE_ZS_ESCROW_APP_ID=<the app id the bootstrap printed>
VITE_ZS_ALLOW_LOCALHOST=1
VITE_ZS_PRIVACY=0
```

`VITE_ZS_ALLOW_LOCALHOST=1` matters for any node at `127.0.0.1`, on any
network: without it the catalog's SSRF guard drops the node and the picker
never finds it. Leave `VITE_FUNDER_MNEMONIC` unset, or set it to a funded
localnet account: a testnet funder copied from `.env.example` doesn't exist
on localnet, and registration leaves the new account unprovisioned.

Run `pnpm dev`, create an account with a passkey, fund it from the localnet
KMD wallet as `LOCALNET.md` describes, and open http://localhost:3000/chat.
The picker finds the node from chain state and reads `/v1/zs/details` for
its models and capabilities.

`VITE_ZS_PROXY_TARGET` (see CORS fallback) is read from `.env.local` via
Vite's `loadEnv`; no command-line export is needed.

### CORS fallback

A node serves CORS on its public listener, so the browser path works
directly. If something in front of it strips those headers and the Network
tab shows a failed OPTIONS preflight against the node's port 9090, route
through Vite's dev-server proxy instead:

```bash
cat >> .env.local <<EOF
VITE_ZS_PROXY_TARGET=http://127.0.0.1:9090
EOF
```

Vite rewrites `/zs/*` → `http://127.0.0.1:9090/*` server-side, so the
browser sees a same-origin POST and skips the preflight. The SDK still
composes `/v1/responses` onto the base (the picker-resolved operator
URL), and the rewrite strips `/zs`, so the node receives the
expected path.

If the dev-proxy table printed by `pnpm dev` does not show `/zs`,
confirm `.env.local` is present and restart the dev server — Vite reads
env files on startup via `loadEnv`.
