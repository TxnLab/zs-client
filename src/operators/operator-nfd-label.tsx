/**
 * Shared operator-identity label: the operator's NFD name linked to its
 * NFDomains profile, with the NFD's avatar beside it when one is set.
 *
 * One component so every surface that names an operator — the model-picker
 * detail card, /dev/analytics, the per-message model-info hover — resolves,
 * links and falls back identically. The profile URL comes from the same
 * `getNfdProfileUrl` the hover card's "View on NFDomains" footer uses, so
 * both routes land on the same page and both degrade to no link on networks
 * without a registry.
 *
 * Decorative-only, like the resolution behind it: an unresolved NFD (no NFD,
 * still fetching, resolution failed) collapses to the caller's fallback text
 * with no link, never to an error state.
 */

import type { ReactNode } from 'react'
import type { Nfd } from '@txnlab/nfd-sdk/lookup'

import { cn } from '@/lib/utils'
import { getNfdProfileUrl } from '../algorand/nfd-resolver.ts'
import { abbreviateAddress } from '../lib/address.ts'
import { getNfdAvatarUrl } from './nfd-media.ts'
import { OperatorAvatar } from './operator-avatar.tsx'
import { useOperatorNfd } from './use-operator-nfd.ts'

/**
 * The NFD name as a link to its profile, or `fallback` (unlinked) when the
 * NFD hasn't resolved. Renders nothing at all when there is no name and no
 * fallback, so callers don't need their own presence check.
 *
 * The click is stopped from propagating because every call site sits inside
 * something else that reacts to clicks (a picker card that commits a model,
 * an analytics card): opening a profile must not double as that action.
 *
 * Colour is owned here, not by the caller: the accent + hover-underline is the
 * app's link treatment (the model popout's Hugging Face footer is the same),
 * and it is applied *after* `className` so a caller's own text colour — which
 * still styles the unlinked fallback — loses to it on the anchor.
 */
export function NfdNameLink({
  nfd,
  fallback,
  className,
  testId,
}: {
  nfd: Nfd | null | undefined
  fallback?: ReactNode
  className?: string
  testId?: string
}) {
  const name = nfd?.name ?? null
  const profileUrl = name ? getNfdProfileUrl(name) : null

  if (!name || !profileUrl) {
    if (!name && fallback === undefined) return null
    return (
      <span data-testid={testId} className={className}>
        {name ?? fallback}
      </span>
    )
  }

  return (
    <a
      href={profileUrl}
      target="_blank"
      rel="noreferrer noopener"
      onClick={(e) => e.stopPropagation()}
      title={`View ${name} on NFDomains`}
      data-testid={testId}
      className={cn(className, 'text-(--zs-accent) underline-offset-2 hover:underline')}
    >
      {name}
    </a>
  )
}

/**
 * Avatar (when the NFD sets one) + linked NFD name, falling back to the
 * abbreviated owner address only once both NFD routes come up empty — the
 * operator's own `nfdAppId`, then a reverse lookup on its owner address (see
 * {@link useOperatorNfd}). Each call site owns its own hook — the query is
 * keyed by whichever route it took and long-lived, so repeated operators
 * across a page share one resolution.
 *
 * The avatar is omitted rather than replaced by a silhouette when the NFD has
 * none: these are dense inline labels, and a placeholder on every avatar-less
 * operator reads as noise. Surfaces that want the silhouette (settings,
 * /dev/analytics headers) render {@link OperatorAvatar} directly.
 */
export function OperatorNfdLabel({
  operator,
  className,
  avatarSize = 16,
  testId,
}: {
  operator: { nfdAppId: bigint; ownerAddr: string }
  className?: string
  avatarSize?: number
  testId?: string
}) {
  const nfd = useOperatorNfd(operator.nfdAppId, operator.ownerAddr)
  const hasAvatar = getNfdAvatarUrl(nfd.data) !== null
  const name = (
    <NfdNameLink
      nfd={nfd.data}
      fallback={abbreviateAddress(operator.ownerAddr)}
      testId={testId}
      className={cn('truncate', className)}
    />
  )
  if (!hasAvatar) return name
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 align-middle">
      <OperatorAvatar nfd={nfd.data} size={avatarSize} />
      {name}
    </span>
  )
}
