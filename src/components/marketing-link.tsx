import type { ComponentProps } from 'react'
import { Link, type LinkProps } from '@tanstack/react-router'

import { isMarketingPath, marketingHref, type MarketingPath } from '@/lib/marketing-links'

type AnchorProps = Omit<ComponentProps<'a'>, 'href'>

/**
 * A plain `<a>` to a marketing-owned path. Deliberately not the router's
 * `<Link>`: those paths are served by the marketing front project, so the
 * navigation has to leave the SPA (see `src/lib/marketing-links.ts`).
 */
export function MarketingLink({
  to,
  hash,
  ...props
}: AnchorProps & { to: MarketingPath; hash?: string }) {
  return <a href={marketingHref(to, hash)} {...props} />
}

/**
 * For link lists that mix app routes with marketing-owned paths (the marketing
 * nav, "where to go deeper" cards): a document load for a marketing path, a
 * router transition for everything else.
 */
export function SiteLink({
  to,
  ...props
}: AnchorProps & { to: MarketingPath | NonNullable<LinkProps['to']> }) {
  if (isMarketingPath(to)) return <MarketingLink to={to} {...props} />
  return <Link to={to} {...props} />
}
