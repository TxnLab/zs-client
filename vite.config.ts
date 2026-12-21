import { execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import { devtools } from '@tanstack/devtools-vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import { nitro } from 'nitro/vite'
import viteReact from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import { resolveNetwork as resolveSdkNetwork } from '@txnlab/zerosignal'
import { parseNetwork } from './src/algorand/network.ts'

// Resolve the deploying commit SHA at config time. Order:
//   1. Vercel build env  2. manual override  3. local git  4. dev fallback.
// The same value is baked into the bundle via `define` and written to
// `dist/client/version.json` so the running client can poll for newer builds.
function resolveBuildSha(): string {
  const fromEnv = process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.VITE_ZS_COMMIT_SHA
  if (fromEnv) return fromEnv
  try {
    return execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim()
  } catch {
    return `dev-${Date.now()}`
  }
}

// Protocol-compat fingerprint: a short stable digest over the build-time inputs
// that make a client wire-compatible (or not) with the network. Baked into the
// bundle and emitted into `version.json` so the running client can detect a
// *dangerous* staleness (a wire-breaking change) distinct from a cosmetic one,
//
// Inputs (all present in real deploys and all actually affecting wire behavior):
//   1. @txnlab/zs-proto version — ANY change trips the dangerous tier (proto
//      isn't strict semver; minors can be breaking; there are no majors).
//   2. VITE_ZS_ESCROW_APP_ID — the on-chain escrow contract the client pays.
//   3. VITE_ALGOD_NETWORK — testnet/mainnet; a wire-critical target switch.
//
// Deliberately NOT included: the USDC/HAY ASA IDs (never change), the node URL
// (a hostname, varies dev/prod), the seal recipient (probe-derived at runtime),
// and encryption (unconditional — there is nothing to vary).
function computeCompatFingerprint(escrowAppId: string, network: string): string {
  const require = createRequire(import.meta.url)
  const protoVersion = (require('@txnlab/zs-proto/package.json') as { version: string }).version
  // NUL-join so distinct field boundaries can't collide (e.g. "1"+"23" vs
  // "12"+"3"). 12 hex chars (48 bits) is ample for change-detection here.
  const parts = [protoVersion, escrowAppId, network]
  return createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 12)
}

function emitVersionJson(sha: string, compatFingerprint: string): Plugin {
  return {
    name: 'emit-version-json',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify({ commitSha: sha, compatFingerprint }) + '\n',
      })
    },
  }
}

// Browser polyfills for the Node stdlib surface that our vault deps
// transitively touch (algosdk → readable-stream → stream/events,
// xhd-wallet-api → Buffer/crypto). `protocolImports: false` keeps the
// plugin from aliasing `node:stream/*` globally, which would break
// TanStack Start's SSR pipeline.
const polyfills = () =>
  nodePolyfills({
    include: ['buffer', 'crypto', 'util', 'stream', 'events', 'vm'],
    globals: { Buffer: true, global: true, process: true },
    protocolImports: false,
  })

// Restrict a plugin (or plugin group) to the browser `client` environment, so
// its per-environment hooks (the Buffer/global/process shim banners + injects)
// don't land in the Nitro server build. (The Web Worker build re-applies the
// polyfills separately via `worker.plugins`.)
const clientOnly = (option: ReturnType<typeof polyfills>): Plugin[] =>
  ([option].flat() as Plugin[]).filter(Boolean).map((plugin) => ({
    ...plugin,
    applyToEnvironment: (env) => env.name === 'client',
  }))

// Server environments where the browser stdlib shims must NOT apply. The Nitro
// server build (which carries the deployed `/_serverFn/*` handler and runs the
// SPA-shell prerender) reports its Vite environment name as `nitro`; `ssr` is
// included defensively for the prerender pass.
const SERVER_ENVIRONMENTS = new Set(['nitro', 'ssr'])

// Maps a resolved browser-shim *stdlib module* (the targets the polyfills plugin
// aliases the bare stdlib names to) back to its real Node builtin. The plugin
// rewrites e.g. `util` → the `util@x` browser package before our resolver runs,
// so we match the resolved shim package, not the bare specifier. These are
// imported as namespaces/named bindings, so a plain `node:*` external is right.
function serverNodeBuiltinFor(source: string): string | null {
  if (/[\\/]crypto-browserify[\\/]?/.test(source)) return 'node:crypto'
  if (/[\\/]stream-browserify[\\/]?/.test(source)) return 'node:stream'
  if (/[\\/]vm-browserify[\\/]?/.test(source)) return 'node:vm'
  if (/[\\/]node_modules[\\/]util([\\/].*)?$/.test(source)) return 'node:util'
  if (/[\\/]node_modules[\\/]events([\\/].*)?$/.test(source)) return 'node:events'
  return null
}

// The polyfills plugin also injects `Buffer`/`global`/`process` as *default*
// imports of its browser shims (via the global `build.rollupOptions.transform`
// inject). On the server that is both wrong and dangerous: the buffer shim's
// default isn't the `Buffer` class (so `Buffer.byteLength` is undefined and the
// prerender crashes), and — critically — replacing `process` with the shim
// makes `process.env` empty, so the server fns can't read secrets such as
// HAY_ROUTER_API_KEY. Redirect each injected shim to a virtual module whose
// *default* export is the real Node value. Keyed by the shim specifier suffix.
const SERVER_SHIM_GLOBALS: Record<string, { virtualId: string; code: string }> = {
  '/shims/buffer': {
    virtualId: '\0zs:server-buffer',
    code: `export { Buffer as default, Buffer } from 'node:buffer'`,
  },
  '/shims/process': {
    virtualId: '\0zs:server-process',
    code: `import process from 'node:process'\nexport default process`,
  },
  '/shims/global': {
    virtualId: '\0zs:server-global',
    code: `export default globalThis`,
  },
}

// The polyfills' shim aliases + global injects are contributed via the plugin's
// *global* `config` hook, which Vite applies to every environment and which
// `applyToEnvironment` cannot gate. This resolver undoes that on the server
// build only, so the deployed `/_serverFn/*` handler and the SPA-shell
// prerender run on genuine Node stdlib (and real `process.env`). The browser
// `client`/worker builds are untouched and keep the shims.
const serverStdlibPassthrough = (): Plugin => ({
  name: 'zs:server-stdlib-passthrough',
  enforce: 'pre',
  resolveId(source) {
    if (!SERVER_ENVIRONMENTS.has(this.environment?.name ?? '')) return null
    for (const suffix of Object.keys(SERVER_SHIM_GLOBALS)) {
      if (source.endsWith(suffix)) return SERVER_SHIM_GLOBALS[suffix].virtualId
    }
    const builtin = serverNodeBuiltinFor(source)
    return builtin ? { id: builtin, external: true } : null
  },
  load(id) {
    for (const { virtualId, code } of Object.values(SERVER_SHIM_GLOBALS)) {
      if (id === virtualId) return code
    }
    return null
  },
})

const dropProcessRefs = {
  'process.browser': 'true',
  'process.version': '""',
  'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'development'),
}

export default defineConfig(({ mode, command, isPreview }) => {
  // Vite does not populate bare `process.env` from `.env.local`; only
  // `VITE_`-prefixed vars exposed to client code are auto-injected.
  // `loadEnv` surfaces `.env.local` values for server-side config use.
  //
  // Optional dev-server proxy for bypassing browser CORS when running the
  // /chat page against a local zs-node. Set VITE_ZS_PROXY_TARGET to the
  // node origin (e.g. http://127.0.0.1:9090); /zs/* requests are
  // forwarded to it. zs-node does not yet document CORS headers; if
  // the browser preflight fails direct, fall back through this proxy —
  // see README "Local live-test runbook".
  const env = loadEnv(mode, process.cwd(), '')

  // Hard guard for the static (no-backend) build: refuse to bake the funder
  // mnemonic into the bundle. A `VITE_`-prefixed value is inlined at build
  // time regardless of whether the funder code path ever runs, and an IPFS
  // bundle is immutable + globally replicated, so the key could never be
  // rotated out of a published CID. The static build self-funds the USDC
  // opt-in instead (src/auth/sign-submit.ts), so the funder is not needed.
  const isStaticBuild = env.VITE_ZS_STATIC_BUILD === '1' || process.env.VITE_ZS_STATIC_BUILD === '1'
  if (isStaticBuild && (env.VITE_FUNDER_MNEMONIC || process.env.VITE_FUNDER_MNEMONIC)) {
    throw new Error(
      'VITE_FUNDER_MNEMONIC must be unset for a static build (VITE_ZS_STATIC_BUILD=1): ' +
        'it would be inlined into the immutable IPFS bundle and could never be rotated out. ' +
        'Unset it (e.g. `VITE_FUNDER_MNEMONIC= `) before building.',
    )
  }

  // Same guard for the real-value condition: a MainNet build must never bake
  // in a funder key. The browser-extractable mnemonic cannot custody real
  // value, and MainNet ships with no auto-funder — new accounts self-fund
  // their USDC opt-in from user-deposited ALGO (src/auth/sign-submit.ts,
  // gated on `hasFunder()`). This makes a MainNet bundle with an inlined
  // funder key unbuildable, belt-and-suspenders with removing the var from
  // the production env. TestNet dev (network=testnet) keeps the funder.
  // `||`, not `??`: a blank value is unset here, as parseNetwork reads it.
  const network = parseNetwork(env.VITE_ALGOD_NETWORK || process.env.VITE_ALGOD_NETWORK)
  if (network === 'mainnet' && (env.VITE_FUNDER_MNEMONIC || process.env.VITE_FUNDER_MNEMONIC)) {
    throw new Error(
      'VITE_FUNDER_MNEMONIC must be unset for a MainNet build (VITE_ALGOD_NETWORK unset or mainnet): ' +
        'a funder key custodying real value must never be inlined into the public bundle. ' +
        'MainNet self-funds new accounts (no auto-funder). Unset VITE_FUNDER_MNEMONIC, or set ' +
        'VITE_ALGOD_NETWORK=testnet for a testnet funder.',
    )
  }

  // Third guard, same shape and the same reasoning applied to the TEE trust
  // references. `VITE_ZS_DEV_TEE_UNPUBLISHED` widens the SDK's bundled lists
  // (src/operators/tee-allowlist.ts) so a LOCAL client can verify a node build
  // that has not been published — it is inlined at build time like any other
  // `VITE_` value, and Vite reads `.env` and `.env.local` in build mode, so a
  // developer who set it for `pnpm dev` bakes it into the next `pnpm build`
  // with nothing to notice.
  //
  // That is worse here than a baked funder key, not better: an IPFS bundle is
  // immutable and globally replicated, so a published CID would keep vouching
  // for one developer's personal registry image as an attested ZeroSignal
  // release, forever, against the single guarantee confidential mode is sold
  // on. Only the switch is checked — the four value lists are inert without it.
  if (
    (isStaticBuild || network === 'mainnet') &&
    (env.VITE_ZS_DEV_TEE_UNPUBLISHED || process.env.VITE_ZS_DEV_TEE_UNPUBLISHED)
  ) {
    throw new Error(
      'VITE_ZS_DEV_TEE_UNPUBLISHED must be unset for a static or MainNet build ' +
        '(VITE_ALGOD_NETWORK unset or mainnet): it widens the bundled TEE allowlist, and an ' +
        'immutable IPFS bundle could never be rotated back to the published references. Unset ' +
        'it (and the VITE_ZS_DEV_TEE_* lists), or set VITE_ALGOD_NETWORK=testnet for a local ' +
        'dev client.',
    )
  }

  // The two local-runbook opt-outs (README "Local live-test runbook") live in
  // `.env.local` the same way, so a hand-built bundle inherits them just as
  // silently. ALLOW_LOCALHOST lifts the SSRF guard, letting any registered
  // operator point users' browsers at their own LAN; PRIVACY=0 turns relay
  // privacy off by default for every user of that bundle. Parsed as
  // host-guard.ts and privacy-config.ts parse them.
  if (command === 'build' && (isStaticBuild || network === 'mainnet')) {
    const allowLocalhost = env.VITE_ZS_ALLOW_LOCALHOST ?? process.env.VITE_ZS_ALLOW_LOCALHOST
    const privacy = env.VITE_ZS_PRIVACY ?? process.env.VITE_ZS_PRIVACY
    if (allowLocalhost === '1' || allowLocalhost === 'true') {
      throw new Error(
        'VITE_ZS_ALLOW_LOCALHOST must be unset for a static or MainNet build: it disables the ' +
          'SSRF guard on operator URLs. It is for a local node only; remove it from .env.local.',
      )
    }
    if (privacy === '0' || privacy === 'false') {
      throw new Error(
        'VITE_ZS_PRIVACY must not be off for a static or MainNet build: it would ship relay ' +
          'privacy disabled by default. It is for a local node only; remove it from .env.local.',
      )
    }
  }

  // What these guards do NOT forbid, so a future reader doesn't misread the
  // rule: the static build bakes in a Haystack Router API key
  // (src/funding/router-client.ts) to run ALGO→USDC swaps without a server.
  // That is not an erosion of the above. The funder rule stands on three
  // clauses together — immutable bundle + unrotatable + CUSTODIES REAL VALUE —
  // and the router key fails only the first two. It is a free tracking key
  // published in @txnlab/haystack-router's own JSDoc, it authorizes no
  // privileged operation, and it holds no funds: the worst case if it leaks or
  // is abused is that the router rate-limits it, which the app degrades into a
  // visible state (see markSwapUnavailable in src/funding/autoswap-bus.ts). A
  // funder mnemonic's worst case is that anyone who views-source drains it.
  // Bake public identifiers; never bake keys that move money.

  const zsProxyTarget = env.VITE_ZS_PROXY_TARGET

  // Sourcemaps ride the diagnostics flag, so a stack trace in a user's
  // "Help us debug" report symbolicates. They carry the full source, which is
  // fine for an open-source app; were the source ever closed again, this
  // wants `sourcemap: 'hidden'` and a private upload.
  const enableDiagnostics = process.env.VITE_ZS_DIAGNOSTICS === '1'

  const buildSha = resolveBuildSha()
  // Vite auto-exposes any VITE_-prefixed process.env value via
  // import.meta.env, so setting it here makes the resolved SHA visible to
  // both runtime code (src/lib/version-check.ts, src/diagnostics/build-info.ts)
  // and to the loadEnv() call above for downstream config consumers.
  process.env.VITE_ZS_COMMIT_SHA = buildSha

  // Mainnet and testnet take the SDK's preset app id when none is set.
  // Localnet has none: its app is whatever the bootstrap deployed, so a build
  // refuses to go without one, and src/algorand/escrow-app-id.ts refuses to run.
  const presetAppIds = {
    testnet: String(resolveSdkNetwork({ network: 'testnet' }).escrowAppId),
    mainnet: String(resolveSdkNetwork({ network: 'mainnet' }).escrowAppId),
  }
  const setAppId = env.VITE_ZS_ESCROW_APP_ID || process.env.VITE_ZS_ESCROW_APP_ID || ''
  const escrowAppId = setAppId || (network === 'localnet' ? '' : presetAppIds[network])
  if (command === 'build' && !escrowAppId) {
    throw new Error(
      'VITE_ZS_ESCROW_APP_ID must be set for a localnet build: localnet has no preset escrow ' +
        'app. Use the app id your bootstrap printed.',
    )
  }
  // An app id is one chain's; the other's algod has no such app, and discovery
  // finds no operators. The pair comes from an old .env.local, which set
  // mainnet's id while the network defaulted to testnet.
  for (const [other, id] of Object.entries(presetAppIds)) {
    if (other !== network && setAppId === id) {
      throw new Error(
        `VITE_ZS_ESCROW_APP_ID=${id} is ${other}'s escrow app, but the network is ${network}. ` +
          `Remove it to use ${network}'s, or set VITE_ALGOD_NETWORK=${other}.`,
      )
    }
  }
  // The resolved pair goes in through `define`, so a build with them unset is
  // byte-identical to one that spells out the defaults, and a rebuild of the
  // IPFS copy needs no settings. Not through process.env like the SHA: when an
  // env file changes, Vite restarts the dev server in this process, and
  // loadEnv would let a value written there win over the edited file.
  const networkDefine = {
    'import.meta.env.VITE_ALGOD_NETWORK': JSON.stringify(network),
    ...(escrowAppId
      ? { 'import.meta.env.VITE_ZS_ESCROW_APP_ID': JSON.stringify(escrowAppId) }
      : {}),
  }

  // Protocol-compat fingerprint. Baked into the bundle via the SAME mechanism
  // as the SHA above (a VITE_-prefixed process.env value set at config time,
  // which Vite inlines into import.meta.env), and emitted into version.json
  // below so the running client can compare its baked value against the
  // deploy target's.
  const compatFingerprint = computeCompatFingerprint(escrowAppId, network)
  process.env.VITE_ZS_COMPAT_FINGERPRINT = compatFingerprint

  // Vercel sets VERCEL_ENV (production | preview | development) at build time.
  // Expose it to the client (same VITE_-prefixed inlining as above) so the
  // version check can stay silent on previews, where the deployed marker it
  // compares against is the PRODUCTION build's (see src/lib/version-server.ts)
  // and would never match a preview's baked SHA. Empty for local/static builds.
  process.env.VITE_ZS_VERCEL_ENV = process.env.VERCEL_ENV ?? ''

  return {
    resolve: { tsconfigPaths: true },
    build: { sourcemap: enableDiagnostics },
    // `@lobehub/icons` ships no `exports` map and its `es/*` build uses
    // extensionless relative imports (e.g. `components/Mono.js` does
    // `from "../style"`). Node's native ESM resolver — which Vite uses for
    // SSR-externalized deps in dev — rejects extensionless specifiers, so the
    // dev SSR/prerender pass 500s with ERR_MODULE_NOT_FOUND on `.../style`.
    // (The production build bundles the package, so `pnpm preview` is fine.)
    // Forcing it through Vite's transform pipeline lets Vite's resolver add the
    // extension. Keep in sync with the deep imports in src/chat/model-family-icon.tsx.
    ssr: { noExternal: ['@lobehub/icons'] },
    // vite-plugin-node-polyfills' banner-injection pattern is structurally
    // broken on Vite 8 + Rolldown: `import`s hoist above body assignments,
    // so readable-stream evaluates `process.version.slice(...)` /
    // `!process.browser` before `globalThis.process = ...` ever fires.
    // `define` sidesteps the whole race: the bundler textually replaces
    // these identifiers with literals at transform time, before any
    // module evaluates. `process.version.slice(…)` becomes `"".slice(…)`;
    // the short-circuit on `!process.browser` always trips.
    //
    // We set define at both the top level (affects source + build-time
    // Rolldown) AND inside `optimizeDeps.rolldownOptions.transform.define`
    // (affects dev-mode pre-bundled chunks of node_modules deps — which
    // is where the crashing `readable-stream` CJS code actually lives).
    define: { ...dropProcessRefs, ...networkDefine },
    optimizeDeps: {
      // Pre-bundle deps that Vite would otherwise discover lazily and
      // optimize mid-session — each on-demand optimize emits "optimized
      // dependencies changed. reloading" and triggers a full page reload,
      // which wipes the in-memory PRF session and forces a second unlock.
      // `@huggingface/transformers` is imported dynamically *inside* the
      // embedding worker (src/router/worker/inference.ts, via
      // router.worker.ts?worker), and the node-polyfills shims are pulled in
      // through the worker too; neither the worker graph nor dynamic imports
      // are crawled at server start, so they must be listed explicitly to be
      // optimized up front. The embedding router warms right after unlock
      // (ensureWarm), so this is exactly when the reload used to fire.
      include: [
        '@huggingface/transformers',
        // Dynamically imported on first document attach (src/chat/extract-
        // document.ts). Like the transformers worker import, a lazy main-thread
        // dynamic import isn't crawled at server start, so without this the
        // first PDF/DOCX attach would trigger a mid-session re-optimize + page
        // reload that wipes the in-memory PRF session.
        'pdfjs-dist',
        'mammoth',
        // Dynamically imported inside the local-folder connector's worker
        // (src/chat/extract-html.ts htmlToText) on the first HTML file it
        // indexes: same mid-session re-optimize + reload otherwise.
        'parse5',
        // Dynamically imported when the "Buy with card" lane first opens
        // (src/funding/onramp/unifold-lane.tsx). Same lazy main-thread
        // dynamic import as above: uncrawled at server start, so without this
        // the first card-lane open re-optimizes and reloads the page, wiping
        // the PRF session *mid-onboarding*. `@solana/web3.js` is a required
        // (non-optional) peer of `@unifold/connect-react` and is pulled in
        // through it, so it needs the same treatment.
        '@unifold/connect-react',
        '@solana/web3.js',
        'vite-plugin-node-polyfills/shims/buffer',
        'vite-plugin-node-polyfills/shims/global',
        'vite-plugin-node-polyfills/shims/process',
      ],
      rolldownOptions: {
        transform: { define: dropProcessRefs },
      },
    },
    plugins: [
      devtools(),
      // SPA mode: route bodies render client-only (no per-request SSR).
      // Orthogonal to the host adapter below — server functions still run on
      // the host.
      tanstackStart({ spa: { enabled: true } }),
      // Host adapter: Nitro compiles the TanStack Start server (the
      // `/_serverFn/*` handler that backs the funding server fns) into a
      // deployable function. On Vercel this becomes a Vercel Function
      // (auto-detected) so MainNet funding flows resolve instead of 405ing
      // against the static shell.
      //
      // Excluded from the dev server only — it is a build/deploy-time host
      // adapter with no role in `vite dev`. In the dev server it installs a
      // request handler that shadows Vite's static serving of the embedding
      // worker's `?url` exemplar asset (src/router/exemplars/precomputed.bin),
      // so the worker's runtime fetch 404s and Auto-mode mis-routes; meanwhile
      // `tanstackStart()` already serves `/_serverFn/*` through its own dev
      // pipeline, so dev funding flows resolve without Nitro.
      //
      // It MUST stay on for `vite build` AND for `isPreview` — the build's
      // SPA-shell prerender boots a real `vite preview` server
      // (@tanstack/start-plugin-core prerender.js → vite.preview()), which
      // re-evaluates this config as `command === 'serve'`. Without Nitro there,
      // the server output lands in `dist/server` instead of `.output`, the
      // preview server can't import `server.js`, `/` 500s, and prerender fails.
      // `isPreview` is what distinguishes that preview-serve from `vite dev`,
      // which are otherwise both `command === 'serve'`.
      //
      // Also gated off for the static IPFS build (VITE_ZS_STATIC_BUILD=1):
      // that bundle invokes no server fn and ships only `dist/client` to a
      // server-free IPFS host (.github/workflows/ipfs.yml). Including Nitro
      // there would change the build output and break that pipeline.
      ...((command === 'build' || isPreview) && !isStaticBuild
        ? [nitro(), serverStdlibPassthrough()]
        : []),
      viteReact(),
      tailwindcss(),
      ...clientOnly(polyfills()),
      emitVersionJson(buildSha, compatFingerprint),
    ],
    server: {
      // Accept the Tailscale `serve` HTTPS host (<machine>.<tailnet>.ts.net) so
      // on-device iOS testing over HTTPS isn't 403'd. See
      // docs/ios-device-testing.md.
      allowedHosts: ['.ts.net'],
      ...(zsProxyTarget
        ? {
            proxy: {
              '/zs': {
                target: zsProxyTarget,
                changeOrigin: true,
                rewrite: (path: string) => path.replace(/^\/zs/, ''),
              },
            },
          }
        : {}),
    },
    worker: {
      format: 'es',
      plugins: () => [polyfills()],
    },
  }
})
