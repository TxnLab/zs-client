import { addressToOnrampUserRef } from './onramp/user-ref'

export interface OnrampUrlParams {
  sessionToken: string
  presetFiatAmount: number
  partnerUserId: string
  redirectUrl?: string
}

const ONRAMP_BASE = 'https://pay.coinbase.com/buy/select-asset'

/**
 * Coinbase Onramp caps `partnerUserId` at 50 chars; a full Algorand address is
 * 58. The shortening is not Coinbase-specific — Unifold's `externalUserId`
 * uses the same ref — so it lives in `onramp/user-ref.ts`. Re-exported here
 * under its original name for the existing Coinbase call sites.
 */
export { addressToOnrampUserRef as partnerUserRefFromAddress }

export function buildOnrampUrl(params: OnrampUrlParams): string {
  const { sessionToken, presetFiatAmount, partnerUserId, redirectUrl } = params

  if (!sessionToken) throw new Error('sessionToken is required')
  if (!Number.isFinite(presetFiatAmount) || presetFiatAmount <= 0) {
    throw new Error('presetFiatAmount must be a positive number')
  }
  if (!partnerUserId) throw new Error('partnerUserId is required')

  const q = new URLSearchParams()
  q.append('sessionToken', sessionToken)
  q.append('presetFiatAmount', presetFiatAmount.toString())
  q.append('partnerUserId', partnerUserId)
  q.append('defaultAsset', 'ALGO')
  q.append('defaultNetwork', 'algorand')
  q.append('defaultPaymentMethod', 'CARD')
  q.append('fiatCurrency', 'USD')
  q.append('enableGuestCheckout', 'true')
  if (redirectUrl) q.append('redirectUrl', redirectUrl)

  return `${ONRAMP_BASE}?${q.toString()}`
}
