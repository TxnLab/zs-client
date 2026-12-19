/**
 * The paths the marketing front project owns on zerosignal.ai.
 *
 * `zerosignal-website` (Astro) sits in front of the
 * domain and proxies only an allowlist of app routes back to this SPA (its
 * `vercel.json` `rewrites` — the other half of this seam). Everything below is
 * served by marketing, so a router transition to one of them renders nothing
 * the visitor should see: it must be a full document load. Link to these only
 * through `marketingHref` / `leaveForMarketing` / `<MarketingLink>`;
 * `marketing-links.test.ts` fails on a router `to` aimed at one of them.
 *
 * The legal pages joined the set when zerosignal-website#3 made them static
 * Astro pages. This app no longer has routes for them: its `vercel.json` 301s
 * `/terms` and `/privacy-policy` to zerosignal.ai on every host it serves.
 */
export const MARKETING_PATHS = [
  '/',
  '/pricing',
  '/privacy',
  '/faq',
  '/terms',
  '/privacy-policy',
] as const

export type MarketingPath = (typeof MARKETING_PATHS)[number]

/** The canonical marketing origin — the only place the content and legal
 *  pages exist. */
export const MARKETING_ORIGIN = 'https://zerosignal.ai'

export function isMarketingPath(path: string): path is MarketingPath {
  return (MARKETING_PATHS as readonly string[]).includes(path)
}

/**
 * `/` stays relative: logout and the home links must keep the visitor on the
 * origin they're on, because that origin is their passkey's RP ID (behind the
 * proxy it resolves to the marketing home; on beta / localhost / IPFS it is the
 * app's own `/`, which forwards to `/chat`). The content and legal pages are
 * absolute because they exist only on zerosignal.ai — relative, they 404 (or,
 * for the legal pages, take a 301 hop) on every origin that isn't behind the
 * proxy, and IPFS has no redirect at all.
 */
export function marketingHref(path: MarketingPath, hash?: string): string {
  const base = path === '/' ? '/' : `${MARKETING_ORIGIN}${path}`
  return hash ? `${base}#${hash}` : base
}

/** Programmatic exit to a marketing path — a full document load, never a
 *  router transition. */
export function leaveForMarketing(path: MarketingPath, hash?: string): void {
  window.location.assign(marketingHref(path, hash))
}
