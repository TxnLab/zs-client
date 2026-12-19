// Vitest global setup: scrub every VITE_ZS_* variable to a known
// test-only baseline before each test so `.env.local` (intended for
// `pnpm dev`) never leaks into the test runner. The picker is the only
// source of truth for `(baseUrl, recipient, model, contextWindow,
// maxOutputTokens)` in production — tests get a default
// ActiveOperatorBinding installed before each test so
// `getStreamEndpointConfig()` returns successfully without stubbing
// every consumer individually. Each test remains free to override via
// `setActiveOperatorBinding(...)` or `vi.stubEnv` for the few
// remaining knobs (encrypt, idle timeout, reasoning summary). Keep
// this list aligned with src/stream/config.ts.
import { afterEach, beforeEach, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { etc as ed25519Etc } from '@noble/ed25519'
import { sha512 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@noble/hashes/utils.js'
import {
  __resetActiveOperatorBindingForTests,
  setActiveOperatorBinding,
} from '../operators/active-binding.ts'
import { __resetRelayReputationForTests } from '../operators/relay-reputation.ts'
import { __resetTargetBackoffForTests } from '../operators/target-backoff.ts'
import { __resetDiscoveryForTests } from '../operators/discovery.ts'
import { registerDevPanelHost } from '../chat/dev/devtools-host.tsx'

// @noble/ed25519 v2 (used directly by the protocol / algorand test
// fixtures) leaves SHA-512 to the caller. Its default `sha512Async`
// reaches for `crypto.subtle.digest('SHA-512', ...)`, which throws under
// jsdom (cross-realm ArrayBuffer mismatch), and `sha512Sync` is unset
// until something wires it. Point both hooks at @noble/hashes here, once,
// so every test file that touches ed25519 has working sign / verify.
// (Production code goes through @txnlab/zs-proto, which sets the same
// `sha512Sync` seam internally; the setter is idempotent — first
// assignment wins — so this is harmless either way.)
ed25519Etc.sha512Async = async (...m: Uint8Array[]) => sha512(concatBytes(...m))
ed25519Etc.sha512Sync = (...m: Uint8Array[]) => sha512(concatBytes(...m))

// jsdom polyfills required by Radix overlay primitives (DropdownMenu,
// Dialog, HoverCard, Sidebar's mobile sheet path). Install once at module load
// so every test file inherits.
if (typeof Element !== 'undefined') {
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {}
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {}
  }
}
// jsdom doesn't ship ResizeObserver. The chat view's anchor-spacer
// sizing and the user-message collapse measurement both observe
// container resizes; wire a no-op shim so tests don't crash on
// `new ResizeObserver(...)`.
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
}
if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList
}

const ZS_ENV_DEFAULTS: Record<string, string> = {
  // Diagnostics surface (`/debug`, capture buffer,
  // sidebar entry, settings toggle, keyboard shortcut). Tests inherit
  // '1' so the existing diagnostics coverage keeps running. See
  // `src/diagnostics/enabled.ts` for the runtime gate.
  VITE_ZS_DIAGNOSTICS: '1',
  // Transport-privacy relay routing. As of the 3.0 cutover privacy is
  // default-ON (`isPrivacyEnabled` returns true for anything except the
  // explicit opt-out `'false'`/`'0'`), so the test baseline must be the
  // explicit opt-out string — NOT empty (empty now reads as ON). The bulk of
  // the suite tests transport-orthogonal behavior and assumes direct probes;
  // the privacy-aware suites opt in with `vi.stubEnv(..., 'true')`, and
  // privacy-config.test.ts stubs `''` itself to prove default-on. Scrubbing to
  // 'false' also stops a developer's `.env` (which may set `1` for `pnpm dev`)
  // leaking privacy mode into the runner.
  VITE_ZS_PRIVACY: 'false',
  // SSRF / localhost guard (operators/host-guard.ts) is default-OFF in
  // production (private/loopback operator URLs are blocked). The test suite
  // routinely builds operator rows / bindings on 127.0.0.1 / localhost, so the
  // baseline opts in to the localnet allowance — the dedicated host-guard /
  // operators block tests stub this back off ('') to prove the default-block.
  VITE_ZS_ALLOW_LOCALHOST: '1',
  // TEE dev references (operators/tee-allowlist.ts), scrubbed to the SHIPPED
  // state rather than a convenient one. Unlike the knobs above, a developer
  // pointing their `.env` at an unpublished node genuinely sets these, and they
  // WIDEN what `composePolicyForBundle()` and `trustedOSImageDigests()` return.
  //
  // A leaked `VITE_ZS_DEV_TEE_OS_IMAGES` would widen "the one check that
  // catches a quote taken on a dstack DEV image" for the whole run, and only
  // the specs that compare a list exactly would go red. The dev-override specs
  // opt back in with `vi.stubEnv`.
  VITE_ZS_DEV_TEE_UNPUBLISHED: '',
  VITE_ZS_DEV_TEE_OS_IMAGES: '',
  VITE_ZS_DEV_TEE_PRE_LAUNCH: '',
  VITE_ZS_DEV_TEE_SKELETONS: '',
  VITE_ZS_DEV_TEE_NODE_IMAGES: '',
  // Connectors probe gate (`connectorsEnabled()`), scrubbed to the shipped
  // state: a developer's `.env.local` sets it for `pnpm dev`, and a leak would
  // make every route test see `/dev/connectors` as present. The route's own
  // gate test stubs it back on.
  VITE_ZS_CONNECTORS: '',
  // ZeroSignal Connect, for the same reason: a leaked flag or origin list
  // would have its gate and policy tests see a build that hands out keys.
  VITE_ZS_CONNECT: '',
  VITE_ZS_CONNECT_ORIGINS: '',
}

beforeEach(() => {
  for (const [k, v] of Object.entries(ZS_ENV_DEFAULTS)) vi.stubEnv(k, v)
  // Device-wide settings live in plain localStorage and several of them now
  // OVERRIDE the env defaults stubbed above (`hayai:ipPrivacy` beats
  // VITE_ZS_PRIVACY; `hayai:algodEndpoint` beats every algod endpoint env). A
  // leaked key would therefore silently defeat the stub, so clear the store
  // per-test alongside the env. Setup-file hooks run before a suite's own
  // `beforeEach`, so tests that seed localStorage there still work. Guarded
  // because suites opting into `@vitest-environment node` have no localStorage
  // at all — the same reason every reader in src/ guards its access.
  if (typeof localStorage !== 'undefined') localStorage.clear()
  // Default ActiveOperatorBinding so `getStreamEndpointConfig()` returns
  // a working config without each test having to install one. Tests
  // exercising probe-derived `contextWindow` / `maxOutputTokens` can
  // call `setActiveOperatorBinding(...)` to override.
  setActiveOperatorBinding({
    operatorId: 1n,
    nodeId: 0n,
    modelId: 'test-model',
    baseUrl: 'http://test.invalid',
    contextWindow: null,
    maxOutputTokens: null,
    outputModalities: [],
    inputModalities: [],
  })
  // In the app the chat view's dev panel portals into the devtools tab. Give
  // it a host here, so a chat render carries its dev controls as before.
  if (typeof document !== 'undefined') {
    const host = document.createElement('div')
    host.dataset.testid = 'dev-panel-host'
    document.body.appendChild(host)
    registerDevPanelHost(host)
  }
})

afterEach(() => {
  // Testing Library only registers its own cleanup when vitest globals are on,
  // and they are off here. A tree left mounted keeps React's scheduler queued
  // past the file, and its task then runs after jsdom has removed `window`.
  if (typeof document !== 'undefined') cleanup()
  vi.unstubAllEnvs()
  __resetActiveOperatorBindingForTests()
  // The relay reputation streak and the target backoff are both
  // module-level (per tab) and read at selection/dispatch time across many
  // suites, so a leaked entry would skew unrelated tests. Reset each test.
  __resetRelayReputationForTests()
  __resetTargetBackoffForTests()
  // The tab's discovery is module-level too: a registry one suite started (or a
  // fleet it seeded) would hand the next suite's catalog nodes it never set up.
  __resetDiscoveryForTests()
  if (typeof document !== 'undefined') {
    registerDevPanelHost(null)
    document.querySelector('[data-testid="dev-panel-host"]')?.remove()
  }
})
