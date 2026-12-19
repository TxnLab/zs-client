/**
 * Deliberate account-to-account MIGRATION (Path 2). Reached from Settings →
 * "Move to a new account", which signs the user out and stashes their current
 * credentialId before navigating here (the move is a logged-out operation —
 * minting the destination as PRIMARY needs the slot free, and the shared guard
 * bounces authenticated sessions). The user re-verifies the SOURCE account with
 * a fresh assertion against its own passkey, which loads it into the worker's
 * AUXILIARY slot; from there the flow is identical to `/recover`: mint a new
 * passkey-derived account as PRIMARY, sweep funds, carry history + settings,
 * discard the old.
 *
 * Thin wrapper over the shared account-move engine + view; differs from
 * `/recover` only in `sourceKeyMode: 'assertion'` and the migration rail copy.
 *
 */
import { createFileRoute, redirect } from '@tanstack/react-router'

import { accountMoveRedirectTarget } from '../auth/route-gate'
import { AccountMoveView } from '../migration/account-move-view'
import { useAccountMove } from '../migration/use-account-move'

export const Route = createFileRoute('/migrate')({
  beforeLoad: () => {
    const to = accountMoveRedirectTarget()
    if (to) throw redirect({ to })
  },
  component: MigratePage,
})

function MigratePage() {
  const move = useAccountMove('assertion')
  return <AccountMoveView move={move} sourceKeyMode="assertion" intent="migration" />
}
