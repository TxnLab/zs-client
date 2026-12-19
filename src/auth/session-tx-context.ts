/**
 * Process-wide active session-tx context: the passkey-derived address and
 * a Signer over the session worker. Set by the session-provider on load and
 * cleared on session.clear(); read at call time by the ticket reconciler and
 * the connector turn budget, so a session loaded after page load works
 * correctly.
 *
 * Lives in src/auth/ because the values are session-derived.
 */

import type { Signer } from './sign-submit'

export interface SessionTxContext {
  payerAddress: string
  signer: Signer
}

let active: SessionTxContext | null = null

export function setActiveSessionTxContext(ctx: SessionTxContext | null): void {
  active = ctx
}

export function getActiveSessionTxContext(): SessionTxContext | null {
  return active
}
