/**
 * Central registry for links into the published ZeroSignal docs site.
 *
 * The docs site is live at DOCS_BASE_URL below, so every `<DocsLink>` in the
 * app renders. Setting DOCS_BASE_URL back to null disables every link spot at
 * once (each `<DocsLink>` and `docsUrl()` returns nothing).
 *
 * The site groups user-facing pages under `/for-users/`, so the paths below are
 * group-prefixed (NOT bare filenames — bare slugs like `/funding` 404). Those
 * groups come from each page's `slug:` front matter in the docs repo, not from
 * its file path, and the full set is pinned by `corpus-urls.test.ts`. `home`
 * maps to the base URL (Overview).
 *
 * The docs moved from GitBook to Docusaurus with every path preserved, which is
 * why that swap needed no edit here beyond the host.
 */

/** The published docs site — the one place its origin is written down.
 *  Marketing's outbound links build on this too, so a future move is one edit. */
export const DOCS_SITE_URL = 'https://docs.zerosignal.ai'

export const DOCS_BASE_URL: string | null = DOCS_SITE_URL

export const DOCS_PATHS = {
  home: '', // docs landing page (base URL, no sub-path)
  passkeys: '/for-users/passkeys',
  chat: '/for-users/chat',
  models: '/for-users/models',
  connectors: '/for-users/connectors',
  operators: '/for-users/the-operator-network',
  conversations: '/for-users/conversations',
  pricing: '/for-users/pricing',
  funding: '/for-users/funding',
  whyCrypto: '/for-users/funding#why-use-crypto',
  privacy: '/for-users/privacy',
  privacyNode: '/for-users/privacy#bring-your-own-node',
  settings: '/for-users/settings',
  recovery: '/for-users/recovery',
} as const

export type DocsTopic = keyof typeof DOCS_PATHS

/** Full URL for a docs topic, or null while the docs site isn't live. */
export function docsUrl(topic: DocsTopic): string | null {
  return DOCS_BASE_URL === null ? null : `${DOCS_BASE_URL}${DOCS_PATHS[topic]}`
}
