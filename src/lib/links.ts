/**
 * Central registry for community links surfaced in the app chrome (profile
 * menu today). The legal pages are marketing-owned: link to them through
 * `./marketing-links`.
 *
 * The social URLs below follow the same nullable-disable pattern as
 * `DOCS_BASE_URL` in `./docs`: while a value is null, every spot that renders
 * that link (the profile menu item) renders nothing, so the link only appears
 * once a real URL is set here. Set a URL back to null to hide it everywhere.
 */

/** Public Discord invite. Keep this a non-expiring, unlimited-use invite. */
export const COMMUNITY_URL: string | null = 'https://discord.gg/qfsTY5XWby'

/** X (Twitter) profile. Set to null to hide until the account starts posting. */
export const X_URL: string | null = 'https://x.com/zerosignal_ai'
