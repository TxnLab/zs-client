/**
 * One operator in a list a user picks from: its avatar and NFD name, falling
 * back to its owner's short address, and whatever the caller puts at the end.
 * Shared by Settings → Model Routing's favorites and ZeroSignal Connect's
 * picker, so the two lists read the same.
 *
 * Unlike the model picker's inline labels it keeps the silhouette for an
 * avatar-less NFD: in a vertical list a missing avatar would pull the whole
 * row's text out of alignment.
 */
import type { ReactNode } from 'react'

import { abbreviateAddress } from '../lib/address'
import { OperatorAvatar } from './operator-avatar'
import { NfdNameLink } from './operator-nfd-label'
import { useOperatorNfd } from './use-operator-nfd'

export function OperatorRow({
  nfdAppId,
  ownerAddr,
  fallback = abbreviateAddress(ownerAddr),
  note,
  nameTestId,
  children,
}: {
  nfdAppId: bigint
  ownerAddr: string
  /** The name while no NFD gives one; its owner's short address when omitted. */
  fallback?: string
  /** Small print under the name. */
  note?: string | null
  nameTestId?: string
  /** The control at the end of the row, given the name to label itself with. */
  children: (name: string) => ReactNode
}) {
  const nfd = useOperatorNfd(nfdAppId, ownerAddr)
  const name = nfd.data?.name ?? fallback
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-2.5">
        <OperatorAvatar nfd={nfd.data} size={28} />
        <div className="flex min-w-0 flex-col">
          <NfdNameLink
            nfd={nfd.data}
            fallback={name}
            className="truncate text-sm text-foreground"
            testId={nameTestId}
          />
          {note ? <span className="text-[12px] text-muted-foreground">{note}</span> : null}
        </div>
      </div>
      {children(name)}
    </div>
  )
}
