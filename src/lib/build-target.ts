/**
 * Build-target flag for the fully-static, no-backend deployment (the
 * IPFS / Filebase build).
 *
 * When set, the app must never invoke a `createServerFn` endpoint — there
 * is no server to handle it. The card/crypto onramp lane is gated off in a
 * static build: the retired Coinbase implementation
 * (`src/funding/coinbase-server.ts`) is a real secret, irreducibly
 * server-side, and its Unifold replacement is mainnet-only — the static
 * target keeps the direct-deposit lane as its sole funding entry.
 *
 * The ALGO→USDC auto-swap used to be on that list. It is not backend-bound:
 * the Haystack Router's key is a non-secret query param and the router is
 * CORS-open, so the static build calls it from the browser instead
 * (`src/funding/router-client.ts`, selected in `src/funding/router.ts`). The
 * old gate was an artifact of how the router happened to be wired, not a
 * property of this build target.
 *
 * New-account registration also changes: instead of the
 * `VITE_FUNDER_MNEMONIC` funder seeding ALGO + a vUSDC welcome grant, the
 * account self-funds its USDC opt-in from user-deposited ALGO (see
 * `src/auth/sign-submit.ts`). `VITE_FUNDER_MNEMONIC` MUST NOT be set in a
 * static build: a `VITE_`-prefixed value is inlined into the bundle, and
 * an IPFS bundle is immutable + globally replicated, so the key could
 * never be rotated out of the published CID. That the router key IS baked in
 * is not a softening of this rule: the funder rule stands on immutable +
 * unrotatable + *custodies real value*, and the router key fails only the
 * first two clauses. `vite.config.ts`'s guard block spells out the
 * distinction next to the throw that enforces it.
 *
 * Opt in with `VITE_ZS_STATIC_BUILD=1` at build time. Mirrors the other
 * `VITE_ZS_*` knobs (see `src/lib/dev-controls.ts`).
 */
export function isStaticBuild(): boolean {
  return import.meta.env.VITE_ZS_STATIC_BUILD === '1'
}

/**
 * Whether a funder mnemonic is configured for this build.
 *
 * This is the gate for new-account bootstrap, *independent* of
 * {@link isStaticBuild}: when no funder is configured the account self-funds
 * its USDC opt-in from user-deposited ALGO (`src/auth/sign-submit.ts`);
 * when a funder is present (TestNet dev) registration runs the funder-signed
 * 3-tx group instead.
 *
 * `VITE_`-prefixed env is statically replaced at build time, so this is
 * effectively a build-time decision. Removing `VITE_FUNDER_MNEMONIC` from the
 * production env (e.g. Vercel MainNet) routes to self-funding automatically —
 * the security action (drop the browser-extractable key) is the same action
 * that flips the mode. Both the static build (`vite.config.ts` guard) and a
 * MainNet build (`vite.config.ts` guard) refuse to bake in a funder key, so
 * `hasFunder()` is always `false` there.
 */
export function hasFunder(): boolean {
  return Boolean(import.meta.env.VITE_FUNDER_MNEMONIC)
}

/**
 * Whether a Unifold publishable key is configured for this build.
 *
 * Records whether the Unifold key required by the "Buy with card" lane is
 * present. A `pk_` publishable key is *meant* to ship to the browser —
 * unlike the un-prefixed `COINBASE_CDP_*` secrets, which stay server-side
 * behind `createServerFn` — so the `VITE_` prefix is correct here.
 *
 * `VITE_`-prefixed env is statically replaced at build time, so this is
 * effectively a build-time decision, the same property `hasFunder()` relies
 * on. The current card lane does not fall back to Coinbase when the key is
 * absent.
 *
 * Unifold's testnet mode covers only Sepolia / Base Sepolia USDC — never
 * Algorand — so the Unifold lane is mainnet-only, exactly like Coinbase.
 */
export function hasUnifold(): boolean {
  return Boolean(import.meta.env.VITE_UNIFOLD_PUBLISHABLE_KEY)
}

/**
 * Whether this bundle is a Vercel PREVIEW deployment (a PR / branch build).
 *
 * Preview builds have no "latest deployed" marker of their own — the version
 * check reads a GLOBAL Edge Config marker only the production deploy writes
 * (see `src/lib/version-server.ts`, `scripts/publish-edge-config.mjs`). So on a
 * preview `deployed` is always production's SHA and never matches the preview's
 * baked SHA, making the "new version available" toast fire on every poll. The
 * check is meaningless here, so `useVersionCheck` skips it.
 *
 * `VITE_ZS_VERCEL_ENV` is baked from `VERCEL_ENV` at build time
 * (`vite.config.ts`): `"production"` on the production deploy, `"preview"` on a
 * preview, and `""` for local `pnpm build` and the static/IPFS build.
 */
export function isPreviewDeploy(): boolean {
  return import.meta.env.VITE_ZS_VERCEL_ENV === 'preview'
}

/**
 * Whether the connectors probe (`/dev/connectors`) exists in this build.
 *
 * A build-time env flag, NOT `import.meta.env.DEV`: that is `false` in
 * every production bundle, and Vercel previews are production bundles — which
 * is exactly where the probe has to run, because OAuth redirect URIs and the
 * passkey's RP ID are both bound to the preview's origin. Set only on the
 * `feat/connectors` integration branch's preview environment, so a merge of
 * `main` into it (or of it into `main`) leaves the code inert elsewhere.
 *
 * Runtime checks only. Code that must be ABSENT from a build without the flag
 * (the chat-path connector gates) writes the literal
 * `import.meta.env.VITE_ZS_CONNECTORS === '1'` at the call site instead: the
 * bundler folds the literal and drops the branch and its imports, but does not
 * see through a call to this function (the dev-closeout precedent).
 */
export function connectorsEnabled(): boolean {
  return import.meta.env.VITE_ZS_CONNECTORS === '1'
}

/**
 * Whether the ZeroSignal Connect spike (`/connect`) exists in this build: the
 * popup an app on another origin opens to get its own per-app key. A
 * build-time flag for the same reason as connectors: the passkey's RP ID
 * binds to the deploying origin, so the spike runs on a Vercel preview, which
 * is a production bundle.
 */
export function connectEnabled(): boolean {
  return import.meta.env.VITE_ZS_CONNECT === '1'
}
