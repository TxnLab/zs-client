import {
  trustedComposeSkeletons,
  trustedDstackOSImages,
  trustedNodeImages,
} from '@txnlab/zs-proto/attest'
import { defaultComposePolicy } from '@txnlab/zerosignal/tee'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { composePolicyForBundle, devTeeOverrides, trustedOSImageDigests } from './tee-allowlist'

/**
 * What each list must be when no override is in force.
 *
 * Read off the SDK rather than by calling the module under test with the switch
 * off — deriving the expectation from the function being tested would make the
 * off-path assertions agree with whatever that function does, which is the
 * failure they are there to catch.
 */
function shippedPreLaunch(): string[] {
  return [...(defaultComposePolicy().preLaunchScriptDigests ?? [])]
}

/**
 * The dev relaxation, asserted from BOTH sides.
 *
 * The off case is the one that matters and is the easy one to leave untested:
 * every build anyone ships takes it, and a regression there is silent — the
 * badge simply starts trusting more than it should, which looks like nothing.
 * So each `on` assertion has an `off` twin proving the same input changes
 * nothing while the switch is unset.
 */
describe('dev TEE overrides', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  function stub(on: string, osImages = '', preLaunch = '', skeletons = '', nodeImages = '') {
    vi.stubEnv('VITE_ZS_DEV_TEE_UNPUBLISHED', on)
    vi.stubEnv('VITE_ZS_DEV_TEE_OS_IMAGES', osImages)
    vi.stubEnv('VITE_ZS_DEV_TEE_PRE_LAUNCH', preLaunch)
    vi.stubEnv('VITE_ZS_DEV_TEE_SKELETONS', skeletons)
    vi.stubEnv('VITE_ZS_DEV_TEE_NODE_IMAGES', nodeImages)
  }

  const devImage = '0e09f2bcb510c682b461d16b97192c710886db582852991e05146291063f890b'
  // Deliberately NOT a real captured digest. An earlier fixture was, and the
  // value picked turned out to be Phala's pre-launch script v0.0.20 — which
  // then shipped in the protocol module's own list. The override concatenates
  // without de-duping, so `[...shipped, dev]` still matched and every test here
  // stayed green while "a previously untrusted digest becomes trusted" quietly
  // became "a duplicate is appended". A fixture that can never be a real script
  // cannot be overtaken that way.
  const devPreLaunch = 'b'.repeat(64)
  const devSkeleton = '2ac2c7e511a534932569e6d55c2f573231ded6daec8c326abda131db0d46b652'
  const devNodeImage = `ghcr.io/me/zs-node-gpu@sha256:${'7'.repeat(64)}`

  it('is off when the switch is unset', () => {
    stub('')
    expect(devTeeOverrides()).toBeNull()
  })

  /**
   * The fail-open shape this design exists to prevent: digests present, switch
   * absent. Without the gate a stray value in someone's `.env` would widen the
   * OS-image check with nothing announcing it.
   */
  it('ignores digests when the switch is unset', () => {
    stub('', devImage, devPreLaunch)
    expect(devTeeOverrides()).toBeNull()
    // Exact equality, not `not.toContain`: absence of the dev value is also
    // true of a function that returned nothing at all, so the containment
    // form passes for a build that de-routed the entire fleet.
    expect(trustedOSImageDigests()).toEqual(trustedDstackOSImages())
    expect(composePolicyForBundle().preLaunchScriptDigests).toEqual(shippedPreLaunch())
  })

  it.each(['0', 'false', 'yes', 'TRUE', '1 '])('treats %o as off', (v) => {
    stub(v, devImage)
    expect(devTeeOverrides()).toBeNull()
    expect(trustedOSImageDigests()).toEqual(trustedDstackOSImages())
  })

  it.each(['1', 'true'])('is on for %o', (v) => {
    stub(v)
    expect(devTeeOverrides()).not.toBeNull()
  })

  it('APPENDS os images rather than replacing them', () => {
    stub('1', devImage)
    // Exact: replacing would de-route the real fleet in a build someone then
    // ships, so the production entries surviving is the actual assertion.
    expect(trustedOSImageDigests()).toEqual([...trustedDstackOSImages(), devImage])
  })

  it('APPENDS pre-launch digests rather than replacing them', () => {
    stub('1', '', devPreLaunch)
    const got = composePolicyForBundle().preLaunchScriptDigests ?? []
    // Exact, not `toContain` + a length floor: a floor passes an
    // implementation that dropped a shipped entry and appended two dev ones,
    // and it gets weaker every time the shared list grows.
    expect(got).toEqual([...shippedPreLaunch(), devPreLaunch])
  })

  it('accepts several digests separated by commas or whitespace', () => {
    const other = 'a'.repeat(64)
    // Space-separated with NO comma, so narrowing the split to `,` fails here.
    // With `"a, b"` the comma alone plus the per-entry trim gives the same
    // answer, and the whitespace half of the name goes untested.
    stub('1', `${devImage} ${other}`)
    expect(trustedOSImageDigests()).toEqual([...trustedDstackOSImages(), devImage, other])
  })

  /**
   * A TAG is the case that matters. `containsExact` in the shared policy is a
   * plain string compare, so `ghcr.io/me/node:dev` would match a compose
   * declaring that tag and carry an operator to a fully-attested verdict over a
   * reference whose bytes can be republished at will — the exact property the
   * digest-pinned published entries exist to deny.
   */
  it.each([
    ['a tag rather than a digest', 'ghcr.io/me/node:dev'],
    ['a bare repository', 'ghcr.io/me/node'],
    ['a digest one char short', `ghcr.io/me/node@sha256:${'a'.repeat(63)}`],
    ['an uppercase digest', `ghcr.io/me/node@sha256:${'A'.repeat(64)}`],
    ['a non-sha256 algorithm', `ghcr.io/me/node@sha512:${'a'.repeat(64)}`],
  ])('drops a node image that is %s', (_why, ref) => {
    stub('1', '', '', '', ref)
    expect(composePolicyForBundle().trustedNodeImages).toEqual(trustedNodeImages())
  })

  it.each([
    ['too short', 'a'.repeat(63)],
    ['too long', 'a'.repeat(65)],
    ['uppercase', 'A'.repeat(64)],
    ['0x-prefixed', `0x${'a'.repeat(62)}`],
    ['not hex at all', 'g'.repeat(64)],
  ])('drops an OS image digest that is %s', (_why, digest) => {
    stub('1', digest)
    expect(trustedOSImageDigests()).toEqual(trustedDstackOSImages())
  })

  /**
   * A malformed entry must not take its well-formed neighbours down with it —
   * the filter drops values, it does not reject the whole list.
   */
  it('keeps the well-shaped entries beside a malformed one', () => {
    const good = 'b'.repeat(64)
    stub('1', `${good} not-a-digest`)
    expect(trustedOSImageDigests()).toEqual([...trustedDstackOSImages(), good])
  })

  /**
   * THE RELEASE MATCH STAYS ON UNDER THE SWITCH, and that is the difference
   * between an override that can reach the attested state and one that cannot.
   * `measurementChecks.composeRelease` is false whenever the match is off, and
   * turning it off while the lists are populated is `policy_misconfigured`,
   * which refuses outright.
   */
  it('never turns the release match off', () => {
    stub('')
    expect(composePolicyForBundle().enforceComposeSkeleton).toBe(true)
    stub('1', devImage, devPreLaunch, devSkeleton, devNodeImage)
    expect(composePolicyForBundle().enforceComposeSkeleton).toBe(true)
  })

  it('APPENDS the release references rather than replacing them', () => {
    stub('1', devImage, devPreLaunch, devSkeleton, devNodeImage)
    const p = composePolicyForBundle()
    // The published releases must survive: a dev build that dropped them would
    // de-route every real node while looking like it only added one.
    expect(p.trustedComposeSkeletons).toEqual([...trustedComposeSkeletons(), devSkeleton])
    expect(p.trustedNodeImages).toEqual([...trustedNodeImages(), devNodeImage])
  })

  it('adds no release references when the switch is unset', () => {
    stub('', devImage, devPreLaunch, devSkeleton, devNodeImage)
    const p = composePolicyForBundle()
    // Exact, and the vacuous reading is dangerous in BOTH directions: an
    // emptied list under an enforced flag is `policy_misconfigured`, which
    // refuses every node.
    expect(p.trustedComposeSkeletons).toEqual(trustedComposeSkeletons())
    expect(p.trustedNodeImages).toEqual(trustedNodeImages())
  })

  /**
   * Adding references must not quietly relax the rest of the shared policy —
   * those rules are what the proxy applies too, and a browser reaching a
   * different verdict on identical evidence is the failure the shared module
   * exists to prevent.
   */
  it('leaves the rest of the SDK policy intact', () => {
    const sdk = defaultComposePolicy()
    stub('1', devImage, devPreLaunch, devSkeleton, devNodeImage)
    const relaxed = composePolicyForBundle()
    expect(relaxed.enforceEnvAllowlist).toBe(sdk.enforceEnvAllowlist)
    expect(relaxed.allowedEnvNames).toEqual(sdk.allowedEnvNames)
    expect({
      ...relaxed,
      preLaunchScriptDigests: undefined,
      trustedComposeSkeletons: undefined,
      trustedNodeImages: undefined,
    }).toEqual({
      ...sdk,
      preLaunchScriptDigests: undefined,
      trustedComposeSkeletons: undefined,
      trustedNodeImages: undefined,
    })
  })

  /**
   * The combination that must never be constructible: populated lists with the
   * flag off is `ViolationPolicyMisconfigured`, which refuses every node rather
   * than accepting an unpublished one.
   */
  it.each(['', '1'])('never produces a misconfigured policy (switch %o)', (on) => {
    stub(on, devImage, devPreLaunch, devSkeleton, devNodeImage)
    const p = composePolicyForBundle()
    const populated =
      (p.trustedComposeSkeletons?.length ?? 0) > 0 && (p.trustedNodeImages?.length ?? 0) > 0
    expect(populated && p.enforceComposeSkeleton === true).toBe(true)
  })
})
