/**
 * Logged-out account RECOVERY (passkey-loss). The user pastes the 24-word
 * phrase exported from their account; the app reconstructs that rootKey in the
 * worker's AUXILIARY slot, mints a fresh passkey-derived account as PRIMARY,
 * sweeps the old account's assets into the new one atomically, carries the old
 * account's chat history + per-profile settings across, then discards the old.
 *
 * This is a thin wrapper over the shared account-move engine
 * (`src/migration/use-account-move.ts`) + view
 * (`src/migration/account-move-view.tsx`); the deliberate account-move sibling
 * `/migrate` mounts the same engine with `sourceKeyMode: 'assertion'`. The
 * `?intent=migrate` discriminator the old combined route carried is retired in
 * favour of the dedicated `/migrate` route.
 */
import { createFileRoute, redirect } from '@tanstack/react-router'

import { accountMoveRedirectTarget } from '../auth/route-gate'
import { AccountMoveView } from '../migration/account-move-view'
import { useAccountMove } from '../migration/use-account-move'

export const Route = createFileRoute('/recover')({
  beforeLoad: () => {
    const to = accountMoveRedirectTarget()
    if (to) throw redirect({ to })
  },
  component: RecoverPage,
})

function RecoverPage() {
  const move = useAccountMove('phrase')
  return <AccountMoveView move={move} sourceKeyMode="phrase" intent="recovery" />
}
