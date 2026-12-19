/**
 * SSRF / localhost guard for operator-registered base URLs. The literal-host
 * classification lives in `@txnlab/zerosignal` (`isBlockedOperatorUrl`); what
 * stays here is the tab's opt-out, which the SDK takes as
 * `Config.allowPrivateHosts`.
 */

import { operatorUrlAllowed as sdkOperatorUrlAllowed } from '@txnlab/zerosignal'

/**
 * isAllowLocalhost reports whether the localnet dev opt-out is set. Default
 * **off** (block): true only for the explicit `'1'` / `'true'`. This is the
 * inverse-default mirror of {@link import('./privacy-config.ts').isPrivacyEnabled}
 * (which is default-on); a private operator URL is a security risk, so allowing
 * it must be a deliberate opt-in.
 */
export function isAllowLocalhost(): boolean {
  const v = import.meta.env.VITE_ZS_ALLOW_LOCALHOST
  return v === '1' || v === 'true'
}

/**
 * operatorUrlAllowed is the policy callers use: a private/localhost operator
 * base URL is rejected unless the localnet dev opt-out (VITE_ZS_ALLOW_LOCALHOST)
 * is set.
 */
export function operatorUrlAllowed(baseUrl: string): boolean {
  return sdkOperatorUrlAllowed(baseUrl, isAllowLocalhost())
}
