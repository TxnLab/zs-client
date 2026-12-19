/**
 * Platform-aware suggestion of PRF-capable passkey managers.
 *
 * The non-PRF registration guard (see PrfUnsupportedError in webauthn.ts) and
 * the pre-ceremony hints steer users toward a manager that supports the
 * WebAuthn PRF extension. The right manager to name depends on the platform:
 * Apple users get iCloud Keychain and Windows users get Windows Hello by
 * default, everyone else gets Google Password Manager — with 1Password as the
 * cross-platform anchor that supports PRF everywhere. PRF is validated
 * across 1Password, iCloud Keychain, Google Password Manager, and Windows
 * Hello).
 *
 * iCloud Keychain gained PRF support in iOS 18 / macOS 15 (Safari 18), so it's
 * a correct suggestion on current Apple platforms. Windows Hello supports
 * WebAuthn/PRF, so it's the right native suggestion on Windows.
 */

interface UserAgentDataLike {
  platform?: string
}

/** True on iOS, iPadOS, or macOS. Defaults to false off-browser (SSR/tests). */
export function isApplePlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const uaData = (navigator as Navigator & { userAgentData?: UserAgentDataLike }).userAgentData
  // `userAgentData.platform` is the modern signal (Chromium only); fall back to
  // the deprecated `navigator.platform`, then to the UA string. iPadOS 13+
  // Safari reports as desktop "Macintosh", which still resolves to Apple here.
  const platform = (uaData?.platform || navigator.platform || '').toLowerCase()
  const ua = (navigator.userAgent || '').toLowerCase()
  return /mac|iphone|ipad|ipod|darwin/.test(platform) || /iphone|ipad|ipod|macintosh/.test(ua)
}

/** True on Windows. Defaults to false off-browser (SSR/tests). */
export function isWindowsPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const uaData = (navigator as Navigator & { userAgentData?: UserAgentDataLike }).userAgentData
  // `userAgentData.platform` is the modern signal (Chromium only); fall back to
  // the deprecated `navigator.platform`, then to the UA string.
  const platform = (uaData?.platform || navigator.platform || '').toLowerCase()
  const ua = (navigator.userAgent || '').toLowerCase()
  // Anchor to the start of `platform` so "darwin" (an Apple signal) isn't
  // matched by a bare "win" substring. Windows reports "Win32"/"Windows".
  return /^win/.test(platform) || /windows/.test(ua)
}

/**
 * The PRF-capable managers to name, tailored to the platform, as a fragment
 * that drops into "...such as ___..." / "Create your passkey in ___...".
 * 1Password is always offered as the cross-platform option.
 */
export function suggestedPrfManagers(): string {
  if (isApplePlatform()) return 'iCloud Keychain or 1Password'
  if (isWindowsPlatform()) return 'Windows Hello, Google Password Manager, or 1Password'
  return 'Google Password Manager or 1Password'
}
