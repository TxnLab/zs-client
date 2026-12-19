/**
 * Presentational NFD avatar — a stripped-down analogue of use-wallet-ui's
 * `NfdAvatar`. Takes an already-resolved `Nfd` (the parent owns the query)
 * and renders its avatar image, falling back to a user silhouette when the
 * NFD has no avatar, hasn't resolved yet, or the image fails to load.
 *
 * IPFS handling is intentionally minimal: `ipfs://<CID>` rewrites to the
 * cached images.nf.domains gateway and the browser's `<img onError>` covers
 * the failure path. No HEAD-availability / content-type sniffing — overkill
 * for a dev surface, and the cached endpoint is reliable on its own.
 */

import { useEffect, useState } from 'react'
import { User } from 'lucide-react'
import type { Nfd } from '@txnlab/nfd-sdk/lookup'

import { cn } from '@/lib/utils'
import { getNfdAvatarUrl } from './nfd-media.ts'

export function OperatorAvatar({
  nfd,
  size = 32,
  className,
}: {
  nfd: Nfd | null | undefined
  size?: number
  className?: string
}) {
  const src = getNfdAvatarUrl(nfd)
  const [failed, setFailed] = useState(false)

  // Reset the failed flag when the source changes so a newly-resolved NFD
  // gets a fresh load attempt rather than inheriting the prior error state.
  useEffect(() => {
    setFailed(false)
  }, [src])

  const dimensions = { width: size, height: size }

  if (!src || failed) {
    return (
      <div
        className={cn(
          'flex shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground',
          className,
        )}
        style={dimensions}
        role="img"
        aria-label={nfd?.name ?? 'Operator avatar'}
        data-testid="operator-avatar-fallback"
      >
        <User style={{ width: size * 0.55, height: size * 0.55 }} />
      </div>
    )
  }

  return (
    <img
      src={src}
      alt={nfd?.name ?? 'Operator avatar'}
      className={cn('shrink-0 rounded-full object-cover', className)}
      style={dimensions}
      loading="lazy"
      onError={() => setFailed(true)}
      data-testid="operator-avatar-img"
    />
  )
}
