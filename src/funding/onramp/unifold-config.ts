import { DepositEventType, type DepositConfig, type DepositError } from '@unifold/connect-react'

import { requestAutoswapTick } from '../autoswap-bus'
import { requestBalanceRefresh } from '../../state/balance-refresh'
import { addressToOnrampUserRef } from './user-ref'
import type { OnrampDestination } from './types'

/**
 * Provider-level config for `<UnifoldProvider>`.
 *
 * The app's card lane opens Unifold's `main` screen, so Unifold owns the method menu and
 * can expose every option enabled below (subject to dashboard, account, region,
 * and provider availability). The app deliberately does not mirror those
 * methods as its own buttons: doing so would duplicate Unifold's menu and drift
 * from its server-resolved availability.
 *
 * Each `enableXxx` explicitly overrides the matching dashboard toggle. Keeping
 * the intended methods here makes the shipped surface stable when dashboard
 * settings change; Unifold remains responsible for deciding which enabled
 * methods are actually available to a particular user.
 *
 * Bank Transfer has no `enableBankTransfer` flag (passing one is a silent no-op,
 * the same trap as `enablePayWithStripeLink` below), so it is purely
 * dashboard-gated. It can surface from the `main` menu when the project's
 * bank-transfer provider is enabled in the dashboard.
 *
 * Region caveat: Cash App and headless-Coinbase Apple Pay are US-only (Apple
 * Pay is additionally NY-excluded at launch), gated server-side at order
 * creation. Unifold exposes a server-resolved `is_hidden` hard-hide for
 * `fiat_onramp` and `stripe_link` only; `cash_app` has no such field, so a
 * non-US user may learn it is unavailable only when session creation fails.
 */
export const UNIFOLD_PROVIDER_CONFIG = {
  modalTitle: 'Add funds',
  appearance: 'auto',
  enableCashApp: true,
  enableApplePay: true,
  enableFiatOnramp: true,
  enableTransferCrypto: true,
  enableConnectWallet: true,
  enablePayWithExchange: true,
  enableConnectExchange: true,
  // Stripe's headless "Pay with Link" onramp, deliberately off. Its loader
  // fetches remote script from Stripe at runtime, which sits badly with ZeroSignal's
  // privacy posture, and the SDK reaches it through a bare
  // `import('@stripe/crypto')` marked `/* @vite-ignore */` — so Rolldown leaves
  // the specifier unresolved in the shipped chunk and the screen would throw on
  // open regardless. The SDK defaults this to false; set it explicitly so a
  // dashboard toggle can't quietly turn it on. See src/funding/AGENTS.md.
  //
  // The prop is `enableStripeLink`. Unifold's docs name it
  // `enablePayWithStripeLink`, which is not on the type — passing that would be
  // a silent no-op.
  enableStripeLink: false,
  hideDepositTracker: true,
} as const

/** Algorand is `algorand` / `mainnet` in Unifold's chain vocabulary. */
const ALGORAND_CHAIN_TYPE = 'algorand'
const ALGORAND_CHAIN_ID = 'mainnet'

export interface BuildDepositConfigOptions {
  /** The user's 58-char Algorand address — receives the funds. */
  address: string
  destination: OnrampDestination
  /** Surfaced inline by the caller. Not called for a user-initiated cancel. */
  onError: (message: string) => void
  /** Optional lifecycle hook for callers that track an in-flight deposit. */
  onCancel?: () => void
}

/**
 * Seeds Unifold's amount field. The app asks for nothing — the user edits this
 * on Unifold's own screen — it only replaces the anchor the SDK would pick.
 *
 * Left unset, the amount screen fills itself from the `default_amount` of the
 * currency it resolves from the user's IP (`GET /v1/public/onramps/fiat_currencies`,
 * USD fallback). That server default is **$500**, which is an absurd opening bid
 * for a first chat top-up. The figure is Unifold's, not a dashboard setting we
 * can reach, and the SDK exposes no other lever over it.
 *
 * Passing an amount also sets the SDK's `hasManualAmountEntry`, so the server
 * default never overwrites it — including on a currency switch — and the SDK
 * FX-converts this USD figure into the resolved local currency.
 *
 * The quick-amount chips beside the field stay server-driven ($100 / $500 /
 * $1000 for USD); only the field itself is ours. Keep this at or above the $10
 * USD minimum the same endpoint reports.
 */
const PREFILLED_AMOUNT_USD = '20'

/**
 * Assemble the `beginDeposit` argument.
 *
 * On success we kick the autoswap and the balance read rather than waiting for
 * the onboarding 5s poll / sidebar 30s tick. Both are idempotent: the autoswap
 * watcher's `inFlight` guard makes a redundant tick a no-op, which is the same
 * contract the onboarding poller already relies on.
 *
 * Note the funds do not arrive when `onSuccess` fires for a card purchase —
 * the provider sells into Unifold's temporary deposit address and Unifold
 * bridges to Algorand — so the kick is a nudge, not a guarantee. The existing
 * pollers remain the backstop.
 */
export function buildDepositConfig(options: BuildDepositConfigOptions): DepositConfig {
  const { address, destination, onError, onCancel } = options

  const settled = () => {
    requestAutoswapTick()
    requestBalanceRefresh()
  }

  return {
    externalUserId: addressToOnrampUserRef(address),
    destinationChainType: ALGORAND_CHAIN_TYPE,
    destinationChainId: ALGORAND_CHAIN_ID,
    destinationTokenAddress: destination.destinationTokenAddress,
    destinationTokenSymbol: destination.destinationTokenSymbol,
    recipientAddress: address,
    prefilledAmountUsd: PREFILLED_AMOUNT_USD,
    // Unifold owns the method menu. Opening `main` is what makes every option
    // enabled in UNIFOLD_PROVIDER_CONFIG (and available to this user) reachable.
    initialScreen: 'main',
    onSuccess: settled,
    onEvent: (event) => {
      if (event.type === DepositEventType.DIRECT_EXECUTION_SUCCEEDED) settled()
    },
    onError: (error: DepositError) => {
      // The user closed the modal. Not a failure; surfacing it as an error
      // banner would punish the ordinary "changed my mind" path.
      if (error.code === 'DEPOSIT_CANCELLED') {
        onCancel?.()
        return
      }
      onError(error.message || 'The deposit could not be completed.')
    },
  }
}
