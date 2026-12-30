# AGENTS.md

Guidance for people and coding agents working on `zs-client`, the ZeroSignal
chat app at zerosignal.ai. It talks straight to a node with no server of ours
in between, running the ZeroSignal payer SDK, `@txnlab/zerosignal` (on top of
`@txnlab/zs-proto`), from [TxnLab/zerosignal](https://github.com/TxnLab/zerosignal).
The Go proxy ([TxnLab/zs-proxy](https://github.com/TxnLab/zs-proxy)) runs the
same SDK's Go twin. A `proto/…` path below means that path in
TxnLab/zerosignal.

### How a chat turn flows

The composer (`src/chat/chat-view.tsx`) calls `submitUserMessage`
(`src/state/conversation/actions.ts`), which dispatches `userMessageSubmitted`.
The conversation listener (`src/state/conversation/listeners.ts`) builds the
candidate nodes (`src/operators/dispatch-candidates.ts`) and runs the turn
through `runZsStream` (`src/stream/pipeline.ts`), which pins one node and hands
the request to the SDK `Client` (`src/stream/zs-client.ts`). Stream events come
back as slice actions. When a candidate fails,
`src/state/conversation/dispatch-failure.ts` decides whether to try the next
one; the error the user finally sees gets its copy from
`src/stream/error-catalog.ts`.

Subsystems with rules of their own keep them in a nested `AGENTS.md`, which
loads when you work there: `src/connect/`, `src/connectors/`, `src/funding/`,
`src/rail/` and `src/chat/`.

## Rules

- **Payer-turn behavior is changed in the SDK, never patched around here.**
  Reserve, seal, receipt, settle, reconcile, the routing stores, discovery and
  catalog derivation are SDK code, and so is any routing *policy*
  (eligibility, ordering, votes). A change lands in `TxnLab/zerosignal`, is
  released, and reaches this app when the pin in `package.json` is bumped. A
  client-local workaround forks the browser from the proxy, and the next SDK
  release silently fights it. `@txnlab/zerosignal` and `@txnlab/zs-proto` move
  together: bump both pins to the same release. `pnpm-workspace.yaml` holds
  other dependencies two days after release but exempts those two (and
  `@txnlab/nfd-sdk`), so a fresh SDK can be pinned the day it ships. The typed escrow client comes from
  `@txnlab/zerosignal/escrow-client`; a contract change arrives with an SDK
  release, never a local regeneration.
- **The client plugs into the SDK through its ports**, one seam each: the
  signers in `src/auth/`, discovery and the stores in `src/operators/`, the
  ticket journal in `src/persistence/`, the spend guard in `src/funding/`, and
  the `Client` built in `src/stream/zs-client.ts`.
- **Discovery is the SDK's too.** One `DiscoveryRegistry` per tab
  (`src/operators/discovery.ts`) runs before login, is handed to every
  `Client`, and is rebuilt when the algod endpoint, escrow app, privacy toggle,
  staging toggle or rail changes. The client tunes it and renders it:
  `catalog-rows.ts` turns each snapshot into the picker's rows, once per refresh
  cycle.
- **What the client still owns:** the failover sweep below, the connector tool
  loop (`src/stream/client-tools.ts`), Redux state and the UI, passkey auth and
  key custody, funding, local history and persistence, and error copy
  (`src/stream/error-catalog.ts`).
- **The per-node failover sweep — by design.** The conversation listener chooses each
  candidate and pins it (`src/operators/dispatch-candidates.ts`,
  `src/state/conversation/listeners.ts`, `src/state/conversation/dispatch-failure.ts`).
  Each SDK `Client.stream` call is pinned to that one node with
  `provider: { only: [node], allow_fallbacks: false }` (`pinnedBody` in
  `src/stream/pipeline.ts`, and the same pin in `src/stream/image-client.ts`), so the
  SDK does no cross-node fallback of its own here. Sweep *orchestration* stays here;
  the ordering it consumes is SDK policy.
- **Never commit a `package-lock.json`.** pnpm is pinned by
  `package.json#packageManager`.
- **Never hand-edit `src/routeTree.gen.ts`.** The router plugin regenerates it
  on dev and build; commit it only with routing changes.
- **`VITE_FUNDER_MNEMONIC` stays out of a static build and a mainnet build.**
  A `VITE_` value is inlined into the bundle, and the IPFS bundle can never be
  rotated. `vite.config.ts` refuses both.
- **Merge a pull request only when the maintainer says to.**
- **Names already in users' browsers keep the app's old name:** storage keys,
  IndexedDB names, the `aad:hayai` seal tag and the `hayai-session` channel.
  Renaming one strands what is there. `src/test/no-hayai.test.ts` owns the
  list.
- **`xlsx` comes from the vendor's CDN on purpose.** The npm build is frozen at
  0.18.5 with two patched CVEs reachable from user uploads. Bump it by pointing
  at the next `cdn.sheetjs.com/xlsx-<ver>/…tgz`, never by normalizing it to a
  registry range.
- **`@tanstack/devtools-vite` must be the first plugin** in `vite.config.ts`.
  Moving it breaks source inspection and console piping.

## Source of truth

When sources disagree: tests > code > the pinned `@txnlab/zerosignal` and
`@txnlab/zs-proto` (and `proto/SPEC.md` behind them) > `AGENTS.md` > inline
comments. A disagreement is a defect to report, not a gap to guess across: say
which two conflict and which you followed.

**Comments say WHY, never WHAT.** Explain the constraint, the provider quirk,
the rejected alternative, the failure a guard prevents. A load-bearing
invariant belongs in a test, where it fails loudly. The test for any comment:
if it became false, would anything fail?

- **One fact, one owner.** Put a fact on the declaration that enforces it; everywhere else, name the owner or say nothing. Nine agreeing comments read as corroboration, but they are one mistake copied nine times, and the copies make it harder to find.
- **A docblock documents the declaration directly below it.** Two `/** … */` blocks in a row, or a doc above a symbol it does not describe, is a defect that no tool reports. Move it to its owner.
- **History is a clause, not the comment.** Keep a rejected alternative with its failure mode ("at 128 it ran 1600-6400ms, so decode decided the whole ordering"); drop the narrative of how it was found, dates, phase labels and post-mortems.
- **Cite only authoritative sources:** `proto/SPEC.md`, this file, the contract source, and code. Never a design wiki or a planning doc; state the rule instead. `src/test/comment-hygiene.test.ts` enforces this.

Keep, even when long: cross-language mirror notes (the only marker that an edit here needs one in Go), privacy and security invariants the type system cannot express, and `INVARIANT` blocks that name what would break them.

Mirroring Go is where this bites hardest. Two implementations can agree on every tested input and diverge on an untested one, and a comment asserting they match is worth nothing — `Math.floor` matches Go's Duration-division truncation on positives and diverges on negatives, and no suite notices unless a test sits on that boundary (`@txnlab/zs-proto/steering`'s `decay`, under the relay reputation store, uses `Math.trunc` for exactly this reason). Most of that mirroring lives in `proto/sdk` and `proto/ts`, pinned by the golden vectors there. Where this app still mirrors Go itself (the files listed under "Client code that still mirrors Go" below), **pin the edge with a test, not a comment.**

**Client code that still mirrors Go.** Several client files hand-mirror Go logic. None
of it is pinned by the shared vectors, and each is a candidate to move into the SDK.
The rule: **any file whose header says it mirrors Go or the proxy is in this class.**
The ones that matter most:

- **The relay decision.** `src/operators/relay-decision.ts` mirrors Go's `relayHopFor`,
  including the privacy hard-fail (`relayHopForInferenceOrThrow` throws
  `no_relay_available`).
- **Other mirrors:**
  - `src/operators/selection-adapter.ts` mirrors `zs` `Operator.Selection()`.
  - `reachabilityOf` in `src/operators/catalog-rows.ts` mirrors the registry's
    `advertisable` (Go's `advertisableAt`), which the SDK does not export.
  - `src/stream/image-tool-budget.ts` mirrors the proxy's image-tool budget.
  - `src/algorand/ticket-box.ts` mirrors constants from `proto/go/escrow`.
- **Advisory spend estimates.** `src/chat/max-spend.ts`, `src/stream/reserve-sizing.ts`
  and `src/connectors/turn-{spend,budget}.ts` estimate spend for the UI's gates.
- **The terminal-code denylist** in `src/state/conversation/dispatch-failure.ts`.

## Review

**Substantive changes get an independent review before they're reported
done.** Spawn a fresh general-purpose subagent, tell it to run Claude Code's
`/code-review` skill, and name this repository's directory explicitly. Hand it the diff,
`AGENTS.md` and `REVIEW.md`, never the reasoning that produced the change. Act
on the findings before reporting done.

Then, if the diff is in a class where a green suite is not evidence, ask the
user before running the `mutation-testing` skill.

## Known gotchas

- **TEE attestation has TWO predicates, and a display one must never reach a
  routing path.** `isTeeAttested(binding)` is the dispatch question: the
  registry's `Operator.tee` for that node, reached against that ephemeral
  recipient, and passing the SDK's `isTeeAttested`. `isTeeAttestedOrRechecking(nodeRef, binding?)` is the display
  question, and is deliberately laxer: it holds a node that has attested within
  `DISPLAY_GRACE_MS` while there is no verdict to act on. Rendering a row sends
  no prompt; dispatching to one does.

  The gap is wider than "no verdict yet": the registry carries a node it did not
  probe this cycle forward without its `tee` or its ephemeral, and a node re-mints
  its ephemeral every ~25 minutes, so a row can have no verdict or no recipient
  until the next probe, and `teeBindingFor` returns undefined. Hence the display
  predicate takes a `TeeNodeRef` (`teeNodeRefFor`), with the binding only an
  optional refinement. Erring that way reads as "my attested node vanished from
  the picker for a minute". The connector seal gate (`src/connectors/seal-gate.ts`)
  judges a node first by the `tee` the SDK hands it with, since a node the
  dispatch self-heal re-probed has a verdict for its new key before any catalog
  row does. It passes a node with no usable key, which nothing can be sealed to
  until that self-heal brings one and the gate is asked again. A connector turn
  that finds no verdict for its node has the registry re-check that node
  (`src/operators/tee-recheck.ts`), and the seal gate takes that verdict for
  that key only. Note the SDK's `buildUniqueModelRows` (which
  `uniqueModelsFromCatalog` calls) passes `require_tee: false` deliberately — the row filter IS the picker's gate, the
  opposite of `allow_staging`.

  The reverse mistake is worse: **a path that reaches dispatch without passing
  through the gate is not a path the gate protects.** Watch the empty-list cases
  specifically. Under every other restriction an empty candidate list is abnormal;
  under this gate it is the routine answer, so `?? null` fallbacks and
  empty-snapshot early returns bypass it silently. When adding a routing path,
  grep both predicates and check every early return above them.
- **`RoutableNode` vs the generated `OperatorRecord` (operator/node split).** A
  ZeroSignal operator runs many nodes; the client routes to a *node*. The routable
  record the chat path uses — `RoutableNode` (`src/algorand/operators.ts`) — is
  one per **node** (`id` = operator id + `nodeId` + that node's signing key, age
  recipient, baseUrl), built per registry `Operator` by `catalog-rows.ts`. Do NOT confuse it
  with the *generated* `OperatorRecord` from `@txnlab/zerosignal/escrow-client` (the
  on-chain operator box, paired with the generated `NodeRecord`). Routing/catalog/dispatch
  keys are the `(operatorId, nodeId)` pair (`catalogRowKey`, `catalogRowsByNode`,
  `ActiveOperatorBinding.nodeId`), never operator id alone — the two types used to
  share a name, hence the rename. The picker pin stays
  operator-level and that's safe ONLY because the client is stateless — see the
  invariant comment in `src/operators/dispatch-candidates.ts`.
- **The TEE verifier and its trust lists are the SDK's.** `src/operators/tee-verify.ts`
  builds the SDK's `BundleVerifier` as `defaultVerifier()` does, and
  `tee-allowlist.ts` only APPENDS the `VITE_ZS_DEV_TEE_*` dev references to the
  SDK's lists. A new zs-node release needs no change here: its nodes serve the
  release's signed record, which the verifier checks against keys the SDK pins.
  That works only because `buildTeeVerifier` passes `releases`; a verifier built
  without it ignores records. Everything else the SDK trusts is compiled in and
  still needs an SDK release and a pin bump: a new guest image, boot chain, boot
  script or KMS, a Sigstore key rotation, and **refusing a bad zs-node release**,
  which this app keeps accepting until its pin moves. The lists are
  compiled in deliberately (a served list would reintroduce the trust root
  confidential mode exists to remove, SPEC §3e). The registry runs the checks
  (`discovery.ts` hands it the verifier, loaded lazily); `attested` is the SDK's
  rule, which requires the guest-image and compose-release checks as well as a
  pass. A check that could not run (`fetch_failed`, `collateral_unreachable`)
  reads as `unchecked`, not as a refusal.
- **No pin is exempt from the weights demerit, and this client's pin isn't
  exempt from the backoff either.** The SDK's `orderCandidates`
  (`proto/sdk/src/routing/order.ts`) tails a candidate whose `weights_digest`
  contradicts a ≥2-distinct-**owner** peer consensus for the model, and it has
  no pin exemption for that pass; Go's mirror passes nil. The vote itself is
  `weightsConsensus` / `contradictsWeightsConsensus` from
  `@txnlab/zs-proto/steering`; `contradictedWeightsCheck`
  (`src/operators/weights-trust.ts`) only wraps it over `CatalogRow`s and hands
  `orderCandidates` the resulting predicate. This client's `preferredKey` is a never-regress stickiness
  seed, not a session-correctness pin, because the client re-sends full history
  every turn (no `previous_response_id`). Exempting a mere preference would make
  the demotion inert for the payer bound to the contradicted operator, who is
  precisely the one paying for the substituted model. For the same reason the
  client passes no `backoffPinned`, unlike the proxy, whose tool-affinity pin
  holds a KV cache. If server-side session continuation ever lands here, the
  backoff exemption is the place for it; a weights exemption would need an SDK
  change.

  Two more traps in that wrapper: the vote runs over the whole catalog, not the
  eligible candidate slice; and it is a *plurality* vote, deliberately unlike
  `consensusDigestForModel` in `@txnlab/zerosignal/routing` (the dispatch pool's
  identity vote), which requires unanimity.
  That one answers "may we pool these spellings as one model?", where any
  disagreement must abort; this one answers "which of these disagreeing operators
  is the outlier?", which unanimity can never answer. Don't unify them.
- **Auto-mode's cascade gets its trust ordering from `uniqueModelsFromCatalog`,
  not from the demerit.** The route-family cascade in `resolveDispatchCandidates`
  represents each fallback model by exactly ONE operator — that row's
  `defaultOperator` — so the weights demotion can never reach it: there is
  no second candidate to reorder against. So the default-operator walk —
  `buildUniqueModelRows` in `proto/sdk/src/catalog/unique.ts`, which
  `uniqueModelsFromCatalog` in `catalog.ts` calls — **skips a contradicting
  operator** when choosing the representative, falling back to the plain
  first-ranked pick (`contradictedDefRow`) when every eligible operator
  contradicts (demote, never drop). A change to that walk goes in the SDK, not
  into the cascade's ordering here — that is what keeps the cascade's own
  invariant, that "what Auto falls back to" and "what Auto would have picked"
  stay the same answer, both reading `defaultOperator`. Two votes sit side by
  side in that SDK function: `peerWeightsConsensus` is this one, while the
  per-row `weightsConsensus` from `deriveWeightsConsensus` (which `catalog.ts`
  re-exports from `@txnlab/zerosignal/catalog`) is the display/mismatch-badge
  vote.
- **`usageTokens` bills; `contextTokens` measures the window.** Both are set by
  `tokenUsageReported` in `src/state/conversation/slice.ts`. `usageTokens` is the
  receipt's billing sum (prompt + completion), which on a tool-loop turn
  aggregates every internal upstream call's re-sent prefix. `contextTokens` is
  `contextPromptTokens + contextCompletionTokens`: the final upstream call's
  usage as the SDK reports it in `response.completed.usage`, forwarded by
  `src/state/conversation/listeners.ts`. When no SDK usage arrived it falls back
  to the billing sum. On a turn that ran a server-side built-in tool
  (`messageUsedServerSideTools` in `src/chat/context-window.ts`: a
  `zs_tool_call` marker or a citation annotation), the final call carried
  transient tool content the client never stores or re-sends, so the slice
  replaces the SDK figure with `persistedContextTokens` — an estimate over the
  re-sendable conversation through that message. The context meter, projection
  floor and compaction gate read `contextTokens`; the cost line reads
  `usageTokens`. Don't feed one into the other's consumers.

## Environment variables

None are needed to build, run the tests, `pnpm install` or use the app on
mainnet: `VITE_ALGOD_NETWORK` defaults to mainnet (`src/algorand/network.ts`)
and `vite.config.ts` fills in `VITE_ZS_ESCROW_APP_ID` from the SDK's preset
for the network. Only localnet needs the app id set. Keep it that way: a
setting the app needs in order to work is one a rebuilder, a self-hoster or
the IPFS workflow can get wrong. `.env.example` documents every one you can
set; `vite.config.ts` injects the build's own (commit SHA, network, escrow
app, compat fingerprint, deploy environment). `VITE_*` values are inlined into the
client bundle, so they must be public; anything else is server-only
(`createServerFn`, middleware, `.server.ts`).

| Variable | Turns on | Rules in |
|---|---|---|
| `VITE_ZS_STATIC_BUILD=1` | The static IPFS build: no server functions, no card onramp, self-funded USDC opt-in | `src/lib/build-target.ts` |
| `VITE_ZS_DIAGNOSTICS=1` | The "Help us debug" reports users can choose to send, and sourcemaps; production sets it | `src/diagnostics/enabled.ts` |
| `VITE_ZS_CONNECTORS=1` | Connectors and their OAuth callback | `src/connectors/AGENTS.md` |
| `VITE_ZS_GOOGLE_*` | The Google Drive connector | `src/connectors/AGENTS.md` |
| `VITE_ZS_SOLANA=1`, `VITE_ZS_SOLANA_RPC` | The opt-in Solana rail | `src/rail/AGENTS.md` |
| `VITE_ZS_CONNECT=1`, `VITE_ZS_CONNECT_ORIGINS` | ZeroSignal Connect, `/connect` | `src/connect/AGENTS.md` |
| `VITE_UNIFOLD_PUBLISHABLE_KEY` | The card and crypto onramp lane | `src/funding/AGENTS.md` |
| `VITE_ZS_ROUTER_API_KEY` | Overrides the browser-side swap router key | `src/funding/AGENTS.md` |
| `VITE_TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET`, `SPONSOR_*` | The sponsored free-trial faucet | `src/funding/AGENTS.md` |
| `FREE_CREDIT_*` | The free-credit issuer | `src/funding/AGENTS.md` |
| `EDGE_CONFIG`, `EDGE_CONFIG_ID`, `VERCEL_API_TOKEN` | The deployed-version marker | `src/lib/version-server.ts`, `scripts/publish-edge-config.mjs` |

Flags that gate whole features are read through the literal
`import.meta.env.VITE_ZS_… === '1'` so a build without them drops the code;
the `verify:*-dce` scripts check that.

## Deployment

`main` deploys to production on Vercel and, after CI passes, publishes the
static IPFS build (`.github/workflows/ipfs.yml`, whose header has the
details). That build is `pnpm build:static`, and it must stay reproducible:
the README's "Verify the IPFS copy" tells anyone to rebuild a commit and
compare CIDs. Anything that puts a build time, a path or another
per-machine value into `dist/client` breaks that.

**zerosignal.ai is fronted by the marketing project, not by this app.** The
Astro site `zs-website` owns the domain and proxies a hand-maintained
list of this app's paths to it. Two consequences:

- **Adding a public route here means adding a rewrite line in
  `zs-website/vercel.json`.** Without it the route works on the Vercel
  host and 404s on zerosignal.ai. Say so in the PR; a maintainer adds the line.
- **Link to a marketing-owned path only through `src/lib/marketing-links.ts`**
  (`<MarketingLink>`, `<SiteLink>`, `leaveForMarketing`). Those navigations
  must be full document loads. `marketing-links.test.ts` fails on a router
  `to` aimed at one.

The static IPFS build has two constraints:

- **Passkeys bind to the origin.** A rotating CID gateway URL is a new origin
  every deploy and orphans every credential, so serve it from a stable domain
  via DNSLink or IPNS.
- **No funder in the bundle.** Registration self-funds the USDC opt-in from
  ALGO the user deposits.

## Workflows

Commands are in `package.json`. The ones with traps:

- `scripts/check.sh` is the gate: format, lint, typecheck and tests.
  `--changed` limits it to what differs from `main`, and is what a cloud
  session's Stop hook (`.claude/hooks/on-stop.sh`) runs. Before opening a PR,
  run `scripts/check.sh && pnpm run build`.
- **`pnpm run build` does not typecheck,** and lint and the mocked unit tests
  won't catch a drifted binding either. Run `pnpm run typecheck` after any
  change that touches the escrow ABI; a failure there means the pinned
  `@txnlab/zerosignal` is behind the contract.
- `pnpm run test:related <source file>` runs only the suites that import it.
- `pnpm run tee:inspect <node-url>` runs this app's TEE verifier against a
  live node. It is dev only and asserts nothing; `scripts/tee-inspect.ts`'s
  header has the exit codes.
- Before touching routing, SSR, server functions or middleware, run
  `npx @tanstack/intent@latest list` and read the `SKILL.md` it lists for that
  area. The paths move with package versions.

## Stack

React 19, TanStack Start and Router (file-based routes in `src/routes/`), Vite,
TypeScript strict with `verbatimModuleSyntax`, `noUnusedLocals` and
`noUnusedParameters` (prefix an unused parameter with `_`), Tailwind 4, Vitest
with Testing Library and jsdom, ESLint 9 and Prettier 3. Imports inside `src/`
are relative, except the shared UI and helpers, which come through the `@/*`
path alias (`@/components/ui/…`, `@/lib/utils`). `#/*` is also declared, in
`package.json#imports` and `tsconfig.json`, but nothing uses it yet.
`src/styles.css` is plain CSS loaded as a URL from the root route's `head()`.
