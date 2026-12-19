// Fires when a surface outside <ChatViewLayout>'s prop reach wants the
// Deposit (funding) modal opened — currently the onboarding card's
// "Deposit ALGO" CTA on the /chat/new empty state. The modal's open state
// lives in ChatViewLayout, which subscribes and flips it. Same module-
// event pattern as ./composer-focus-signal.ts: the sidebar keeps its
// direct `onOpenFunding` prop; this signal is for descendants of the
// route children slot, which only receive `{children}`.
export const OPEN_FUNDING_EVENT = 'zs:open-funding'

export function requestFundingOpen(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event(OPEN_FUNDING_EVENT))
}
