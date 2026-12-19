/**
 * Hover-reveal NFD profile card for an operator's avatar. The hover behavior
 * is gated on a successfully-resolved NFD: when `nfd` is null/undefined
 * (operator has no NFD, or resolution is still pending / failed) the children
 * render bare with no trigger, so nothing happens on hover.
 *
 * `NfdDetailsCard` is split out as a pure presentational surface (banner,
 * avatar, name, bio, profile link) so it can be tested without driving Radix
 * HoverCard's pointer machinery, and reused by any future NFD-detail surface.
 */

import type { ReactNode } from 'react'
import { ExternalLink } from 'lucide-react'
import type { Nfd } from '@txnlab/nfd-sdk/lookup'

import { getNfdProfileUrl } from '../algorand/nfd-resolver.ts'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card'
import { OperatorAvatar } from './operator-avatar.tsx'
import { getNfdBannerUrl, getNfdBio } from './nfd-media.ts'

export function NfdDetailsCard({ nfd, profileUrl }: { nfd: Nfd; profileUrl: string | null }) {
  const banner = getNfdBannerUrl(nfd)
  const bio = getNfdBio(nfd)

  return (
    <div data-testid="nfd-details-card">
      {banner ? (
        <div className="h-20 w-full overflow-hidden bg-muted">
          <img
            src={banner}
            alt=""
            className="h-full w-full object-cover"
            loading="lazy"
            data-testid="nfd-details-banner"
          />
        </div>
      ) : null}
      <div className={banner ? '-mt-7 px-4 pb-4' : 'px-4 pt-4 pb-4'}>
        <OperatorAvatar
          nfd={nfd}
          size={56}
          className="relative z-10 border-2 border-popover shadow-sm"
        />
        <div className="mt-2 font-medium break-all" data-testid="nfd-details-name">
          {nfd.name}
        </div>
        {bio ? (
          <p
            className="mt-1 line-clamp-4 text-xs text-muted-foreground"
            data-testid="nfd-details-bio"
          >
            {bio}
          </p>
        ) : null}
        {profileUrl ? (
          <a
            href={profileUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            data-testid="nfd-details-profile-link"
          >
            View on NFDomains
            <ExternalLink className="size-3" aria-hidden="true" />
          </a>
        ) : null}
      </div>
    </div>
  )
}

export function OperatorNfdHoverCard({
  nfd,
  children,
}: {
  nfd: Nfd | null | undefined
  children: ReactNode
}) {
  if (!nfd) return <>{children}</>
  const profileUrl = getNfdProfileUrl(nfd.name)
  return (
    <HoverCard openDelay={150} closeDelay={80}>
      <HoverCardTrigger asChild>
        <span
          className="inline-flex cursor-pointer rounded-full"
          data-testid="operator-nfd-trigger"
        >
          {children}
        </span>
      </HoverCardTrigger>
      <HoverCardContent
        align="start"
        side="bottom"
        className="w-72 overflow-hidden p-0"
        data-testid="operator-nfd-hover-content"
      >
        <NfdDetailsCard nfd={nfd} profileUrl={profileUrl} />
      </HoverCardContent>
    </HoverCard>
  )
}
