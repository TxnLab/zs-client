import { hasUnifold } from '../../lib/build-target'
import type { OnrampProviderId } from './types'

/**
 * Legacy provider selection retained for a possible future Coinbase fallback.
 *
 * Build-time, because `hasUnifold()` reads a `VITE_`-prefixed env var that is
 * statically replaced. The current card lane intentionally does not call this:
 * it always opens Unifold and leaves payment-method selection to its modal.
 *
 * Deliberately not folded into `cardLaneEnabled` (the lane's kill switch):
 * "is the lane on?" and "which provider backs it?" are orthogonal questions.
 */
export function selectCardProvider(): OnrampProviderId {
  return hasUnifold() ? 'unifold' : 'coinbase'
}
