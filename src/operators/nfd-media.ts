/**
 * Pure extractors for the display fields carried in an NFD record's
 * `properties`. Kept free of React and the NFD SDK transport so both the
 * presentational avatar and the hover-card details surface can share one
 * source of truth for IPFS rewriting and property precedence.
 *
 * Precedence is `userDefined` before `verified` to match the use-wallet-ui
 * convention this client already follows for avatars. (The full NFD SDK
 * prefers `verified` first for images; we deliberately diverge so every
 * surface here reads identically.)
 */

import type { Nfd } from '@txnlab/nfd-sdk/lookup'

const IPFS_GATEWAY = 'https://images.nf.domains/ipfs/'

/**
 * Rewrite an `ipfs://<CID>` URL to the cached images.nf.domains gateway.
 * `https://` URLs pass through unchanged; nullish input yields `null`.
 */
export function ipfsToHttps(url: string | null | undefined): string | null {
  if (!url) return null
  if (url.startsWith('ipfs://')) return IPFS_GATEWAY + url.slice('ipfs://'.length)
  return url
}

function pickProperty(nfd: Nfd | null | undefined, key: string): string | null {
  return nfd?.properties?.userDefined?.[key] ?? nfd?.properties?.verified?.[key] ?? null
}

/** Resolved (https) avatar URL, or `null` when the NFD has none. */
export function getNfdAvatarUrl(nfd: Nfd | null | undefined): string | null {
  return ipfsToHttps(pickProperty(nfd, 'avatar'))
}

/** Resolved (https) banner URL, or `null` when the NFD has none. */
export function getNfdBannerUrl(nfd: Nfd | null | undefined): string | null {
  return ipfsToHttps(pickProperty(nfd, 'banner'))
}

/** Trimmed bio text, or `null` when the NFD has none. */
export function getNfdBio(nfd: Nfd | null | undefined): string | null {
  const bio = pickProperty(nfd, 'bio')?.trim()
  return bio ? bio : null
}
