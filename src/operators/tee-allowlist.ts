/**
 * Dev-only additions to the SDK's TEE trust references.
 *
 * The references themselves — the production dstack guest images, and the
 * published `zs-node` compose skeletons and image references — are compiled
 * into `@txnlab/zerosignal`, generated from the Go lists zs-proxy reads, so the
 * browser and the proxy trust the same releases. A `zs-node` release newer than
 * the lists needs no update here: its nodes carry the release's signed record,
 * which the verifier checks (`releases` in `tee-verify.ts`). A new guest image
 * has no record, so it does need an SDK release and a pin bump.
 *
 * WHY THESE ARE COMPILED IN RATHER THAN SERVED. A quote's signature says "some
 * software in a real TEE asked me to sign these bytes"; only matching its
 * measurement against a reference says WHICH software. Fetching the reference
 * from a zerosignal.ai endpoint would make every payer trust whoever runs that
 * endpoint, reversing the one property confidential mode is sold on. A release
 * record doesn't: the SDK pins the keys and the signer it must carry, so the
 * node that serves it can't make or alter one.
 */

import { trustedDstackOSImages, type ComposePolicy } from '@txnlab/zs-proto/attest'
import { defaultComposePolicy } from '@txnlab/zerosignal/tee'

/**
 * The guest-image digests the verifier accepts: the SDK's, plus any dev
 * additions.
 *
 * Dev additions are APPENDED rather than substituted — see
 * {@link devTeeOverrides}. Appending can only widen the set for a local test,
 * where replacing could silently drop a production image and de-route the real
 * fleet in a build someone then ships.
 *
 * A dev image added here still fails the SDK's boot-chain check, which needs
 * measured MRTD/RTMR0-2 values for the image and has no dev override: listing
 * it moves the refusal from the OS-image check to the boot chain, nothing more.
 */
export function trustedOSImageDigests(): readonly string[] {
  const base = trustedDstackOSImages()
  const dev = devTeeOverrides()
  return dev ? [...base, ...dev.osImages] : base
}

/**
 * The compose policy the verifier runs: the SDK's default (the shared
 * cross-language rules plus the published releases, release match enforced),
 * plus any dev additions.
 */
export function composePolicyForBundle(): ComposePolicy {
  const base = defaultComposePolicy()
  const dev = devTeeOverrides()
  // Hoisted only so the three lines below stay the same SHAPE as each other:
  // inlined, they run past the 100-char printWidth and Prettier splits some
  // across four lines, which breaks the visual argument the next comment makes.
  const basePreLaunch = base.preLaunchScriptDigests ?? []
  const baseSkeletons = base.trustedComposeSkeletons ?? []
  const baseImages = base.trustedNodeImages ?? []
  // ALL THREE LISTS APPEND, IN ONE SHAPE. Written as three identical
  // expressions on purpose: append-versus-substitute IS the security property
  // here, so three different syntaxes for the same decision is how a fourth
  // list lands substituting and nobody notices.
  //
  // `enforceComposeSkeleton` is left as the SDK sets it (on). Clearing it with
  // the lists populated is `ViolationPolicyMisconfigured`, which refuses every
  // node, and clearing it at all makes `measurementChecks.composeRelease` false
  // by definition, so no overridden build could reach the attested state.
  return {
    ...base,
    preLaunchScriptDigests: [...basePreLaunch, ...(dev?.preLaunchDigests ?? [])],
    trustedComposeSkeletons: [...baseSkeletons, ...(dev?.composeSkeletons ?? [])],
    trustedNodeImages: [...baseImages, ...(dev?.nodeImages ?? [])],
  }
}

/**
 * DEV-ONLY extra reference values, for pointing a local client at a node build
 * that has not been published yet.
 *
 * IT ADDS REFERENCES; IT DOES NOT RELAX CHECKS. Every list here is appended to
 * its shipped counterpart and `enforceComposeSkeleton` stays `true`, so an
 * overridden build runs exactly the same gates as a shipped one and can reach
 * the attested state.
 *
 * WHY ONE SWITCH PLUS FOUR LISTS. The lists alone would be a fail-open shape: a
 * stray `VITE_ZS_DEV_TEE_OS_IMAGES` in someone's `.env` would widen the
 * OS-image check with nothing announcing it. So the values are inert unless
 * `VITE_ZS_DEV_TEE_UNPUBLISHED` is explicitly `1`/`true`, matching
 * {@link import('./host-guard.ts').isAllowLocalhost} — a security default moves
 * only by a deliberate opt-in, never as a side effect of another value being
 * present.
 *
 * WHAT IT STILL CANNOT DO. It cannot make a node attested that the gates would
 * refuse: a wrong skeleton digest, a moved comment in the measured compose, a
 * failed quote chain or a broken key binding all still fail. What it grants is
 * narrow and exact — "treat THIS skeleton / THIS image / THIS guest image /
 * THIS boot script as if they were published" — which is the same trust a real
 * release grants, sourced from your `.env` instead of from CI.
 *
 * WHAT A PRODUCTION BUILD ACTUALLY DOES WITH THIS — measured against this
 * repo's Vite 8, not assumed, because the safety argument rests on it. Each
 * literal `import.meta.env.VITE_ZS_DEV_TEE_*` inlines to `undefined`, so
 * `parseDevOverrides` returns null; and `typeof import.meta.env !== 'undefined'`
 * folds to true, so the `process.env` fallback branch is eliminated outright
 * and cannot be reached from a browser (this app does inject a `process` shim,
 * so that elimination is what makes the branch safe rather than the shim being
 * empty). The functions themselves DO survive in the bundle, returning null and
 * `[]` — the values are inert, nothing is literally compiled away.
 *
 * Inert-if-unset is a procedural control, and `vite.config.ts` refuses to build
 * a static or MainNet bundle with the switch set — the same guard shape it
 * already applies to `VITE_FUNDER_MNEMONIC`, for the same reason: an IPFS
 * bundle is immutable and globally replicated, so a relaxed allowlist could
 * never be rotated back out of a published CID.
 */
export interface DevTeeOverrides {
  /** Extra `os-image-hash` values, ADDED to the SDK's guest images. */
  readonly osImages: readonly string[]
  /** Extra `pre_launch_script` digests, ADDED to the shared policy's list. */
  readonly preLaunchDigests: readonly string[]
  /** Extra skeleton digests, ADDED to the SDK's published releases. */
  readonly composeSkeletons: readonly string[]
  /** Extra verbatim image references, ADDED to the SDK's published images. */
  readonly nodeImages: readonly string[]
}

/** The env vars this override reads, already separated from where they came from. */
export interface DevTeeEnv {
  readonly on?: string
  readonly osImages?: string
  readonly preLaunch?: string
  readonly skeletons?: string
  readonly nodeImages?: string
}

/** Splits a comma/whitespace-separated env list, dropping empties. */
function envList(v: unknown): readonly string[] {
  if (typeof v !== 'string') return []
  return v
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s !== '')
}

/** A bare lowercase-hex sha256, the form every measurement here is compared in. */
const HEX64 = /^[0-9a-f]{64}$/

/**
 * A digest-pinned image reference: repository plus `@sha256:<64 hex>`.
 *
 * A TAG MUST NOT PASS. `containsExact` in the shared policy is a plain string
 * compare, so `ghcr.io/me/node:dev` would match a compose declaring that tag
 * and take an operator all the way to the attested state over a reference
 * whose bytes can be republished at will — which is the opposite of what the
 * published list means.
 */
const IMAGE_REF = /^[^\s@]+@sha256:[0-9a-f]{64}$/

/**
 * Keeps only well-shaped values, dropping the rest.
 *
 * DROP RATHER THAN THROW, because this runs on the verification path: a throw
 * there leaves every TEE node with no verdict at all (the SDK's probe logs it
 * and moves on), for what is a typo in the developer's own `.env`. Dropping
 * fails closed on that one value instead; it simply is not trusted, and a node
 * that relied on it reads unattested for the honest reason.
 */
function wellShaped(values: readonly string[], shape: RegExp): readonly string[] {
  return values.filter((v) => shape.test(v))
}

/**
 * Reads the five vars from whichever environment this module was loaded into.
 *
 * `import.meta.env` EXISTS ONLY UNDER VITE, and this module has a second,
 * non-browser consumer: `scripts/tee-inspect.ts` runs the same verifier under
 * tsx to point it at one live node. There, `import.meta.env` is `undefined` and
 * an unguarded read throws `TypeError` — which is not a loud failure, because a
 * verifier THROW reads as a node with no verdict rather than as a broken
 * verifier. So the unguarded version turned every node `unattested` without
 * saying why. Caught by running the script; nothing in the suite can, since
 * vitest runs under Vite and always has the object.
 *
 * EACH NAME IS SPELLED AS A LITERAL `import.meta.env.X`, never a dynamic
 * lookup, because Vite replaces those statically at build time — which is what
 * makes a build without them compile the relaxation away entirely.
 */
function devEnvValues(): DevTeeEnv {
  if (typeof import.meta.env !== 'undefined') {
    return {
      on: import.meta.env.VITE_ZS_DEV_TEE_UNPUBLISHED,
      osImages: import.meta.env.VITE_ZS_DEV_TEE_OS_IMAGES,
      preLaunch: import.meta.env.VITE_ZS_DEV_TEE_PRE_LAUNCH,
      skeletons: import.meta.env.VITE_ZS_DEV_TEE_SKELETONS,
      nodeImages: import.meta.env.VITE_ZS_DEV_TEE_NODE_IMAGES,
    }
  }
  const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
  return {
    on: p?.VITE_ZS_DEV_TEE_UNPUBLISHED,
    osImages: p?.VITE_ZS_DEV_TEE_OS_IMAGES,
    preLaunch: p?.VITE_ZS_DEV_TEE_PRE_LAUNCH,
    skeletons: p?.VITE_ZS_DEV_TEE_SKELETONS,
    nodeImages: p?.VITE_ZS_DEV_TEE_NODE_IMAGES,
  }
}

/**
 * The parsing half, split out from the reading half so it is directly testable.
 *
 * `devEnvValues` above has two branches and neither can be exercised by the
 * suite — vitest runs under Vite, so `import.meta.env` always exists and the
 * `process.env` fallback is unreachable there. That left the five names spelled
 * twice with only one copy under test, and a typo in the untested half is
 * invisible until someone runs `scripts/tee-inspect.ts`, where it surfaces as
 * every node reading `unattested`. Keeping the decisions here means the source
 * is the only thing that branch decides.
 */
export function parseDevOverrides(env: DevTeeEnv): DevTeeOverrides | null {
  if (env.on !== '1' && env.on !== 'true') return null
  return {
    osImages: wellShaped(envList(env.osImages), HEX64),
    preLaunchDigests: wellShaped(envList(env.preLaunch), HEX64),
    composeSkeletons: wellShaped(envList(env.skeletons), HEX64),
    nodeImages: wellShaped(envList(env.nodeImages), IMAGE_REF),
  }
}

/**
 * The dev overrides, or `null` when the switch is off — which is every build
 * that does not deliberately set it.
 */
export function devTeeOverrides(): DevTeeOverrides | null {
  return parseDevOverrides(devEnvValues())
}
