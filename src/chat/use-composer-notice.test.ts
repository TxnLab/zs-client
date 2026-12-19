import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useComposerNotice, type ComposerNoticeInput } from './use-composer-notice'

/**
 * A benign baseline: no notice condition is active. Individual tests flip only
 * the fields they exercise, so a resolved notice is unambiguously theirs.
 */
function baseInput(overrides: Partial<ComposerNoticeInput> = {}): ComposerNoticeInput {
  return {
    error: null,
    errorBucket: null,
    dangerousStale: false,
    fundingRequired: false,
    onboardingIncomplete: false,
    shortDeposit: null,
    reserveShortfall: null,
    swapStalled: false,
    trialAvailable: false,
    lowBalanceGate: false,
    lowBalanceWarning: false,
    solanaFundingGate: null,
    lowBalanceWarningDismissed: false,
    noOperators: false,
    attachmentError: null,
    imageModalityUnsupported: false,
    hasStagedImage: false,
    imageGenerationOnly: false,
    hasStagedAttachment: false,
    editNeedsSeed: false,
    contextLimitReached: false,
    contextIsEstimate: false,
    freeQuota: null,
    freeQuotaApplies: false,
    hasFreeModel: false,
    hasAffordablePaidModel: false,
    lowBalanceConversationDriven: false,
    connectorsUnavailableKey: null,
    onStartNewChat: vi.fn(),
    onSummarize: null,
    onFinishSetup: vi.fn(),
    onDismissError: vi.fn(),
    clearAttachmentError: vi.fn(),
    onDeposit: vi.fn(),
    onDismissLowBalanceWarning: vi.fn(),
    onChooseFreeModel: vi.fn(),
    onDismissConnectorsUnavailable: vi.fn(),
    onSwitchModel: vi.fn(),
    ...overrides,
  }
}

describe('useComposerNotice — Solana funding gate', () => {
  const reason = 'Add SOL. No payment slot is funded, and there isn’t enough SOL to fund one.'

  it('blocks with the reason and a Deposit action', () => {
    const onDeposit = vi.fn()
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ solanaFundingGate: reason, onDeposit })),
    )
    expect(result.current.notice?.testId).toBe('solana-funding-gate')
    expect(result.current.notice?.description).toBe(reason)
    expect(result.current.notice?.dismissible).toBe(false)
    result.current.notice?.action?.onClick()
    expect(onDeposit).toHaveBeenCalledOnce()
  })

  // The USDC balance is the low-balance gate's to report first.
  it('ranks below the low-balance gate', () => {
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ solanaFundingGate: reason, lowBalanceGate: true })),
    )
    expect(result.current.notice?.testId).toBe('low-balance-gate')
  })

  it('moves its id with the reason, so the copy follows it', () => {
    const idFor = (r: string) =>
      renderHook(() => useComposerNotice(baseInput({ solanaFundingGate: r }))).result.current.notice
        ?.id
    expect(idFor(reason)).not.toBe(idFor('Payments on Solana are paused right now.'))
  })
})

describe('useComposerNotice — funding gate', () => {
  it('shows the generic add-funds nudge while unfunded with no deposit', () => {
    const { result } = renderHook(() => useComposerNotice(baseInput({ fundingRequired: true })))
    expect(result.current.notice?.id).toBe('funding-gate')
    expect(result.current.notice?.title).toBe('Add funds to start chatting.')
  })

  it('leads with the free trial when it is on offer', () => {
    const onFinishSetup = vi.fn()
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ fundingRequired: true, trialAvailable: true, onFinishSetup })),
    )
    expect(result.current.notice?.id).toBe('funding-gate-trial')
    expect(result.current.notice?.title).toBe('Try it free to start chatting.')
    expect(result.current.notice?.description).toContain('no card, no crypto')
    // Same re-entry point as the generic nudge — it opens the funding picker,
    // where <FreeTrialCard> sits at the top.
    expect(result.current.notice?.action?.label).toBe('Get started')
    result.current.notice?.action?.onClick()
    expect(onFinishSetup).toHaveBeenCalled()
  })

  it('keeps the shortfall copy over the trial when a deposit already landed', () => {
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({
          fundingRequired: true,
          trialAvailable: true,
          shortDeposit: { received: '2', remaining: '1', minimum: '3' },
        }),
      ),
    )
    expect(result.current.notice?.id).toBe('funding-gate-short:2')
  })

  it('mirrors the post-provisioning shortfall while the composer is un-gated', () => {
    // The band the raw gate can't see: dollars landed, so `fundingRequired` is
    // false and the account chats on free models — but onboarding is deliberately
    // still incomplete. Without its own `when` clause the slot would fall through
    // to "Setup isn't finished", which names neither the money already in the
    // account nor the cents it takes to unlock it.
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({
          fundingRequired: false,
          reserveShortfall: { received: '$0.07', remaining: '$0.03' },
        }),
      ),
    )
    // Same sentence as the expanded crypto-lane status, so minimizing doesn't
    // change the ask.
    expect(result.current.notice?.title).toBe(
      'Your ALGO arrived as $0.07 — add $0.03 more to start spending.',
    )
    // The id moves with the amount so a partial top-up refreshes the card.
    expect(result.current.notice?.id).toBe('funding-gate-reserve:$0.07')
  })

  it('prefers the pre-provisioning ALGO shortfall when both could apply', () => {
    // They are disjoint in practice (opposite sides of the provisioning
    // boundary), but the order is pinned so a future widening can't silently
    // start showing a USD ask to an account that never provisioned.
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({
          fundingRequired: true,
          shortDeposit: { received: '2', remaining: '1', minimum: '5' },
          reserveShortfall: { received: '$0.07', remaining: '$0.03' },
        }),
      ),
    )
    expect(result.current.notice?.id).toBe('funding-gate-short:2')
  })

  it('names the received amount and shortfall for a sub-minimum deposit', () => {
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({
          fundingRequired: true,
          shortDeposit: { received: '2', remaining: '1', minimum: '3' },
        }),
      ),
    )
    // Same wording as the expanded crypto-lane status line.
    expect(result.current.notice?.title).toBe(
      'Received 2 ALGO. Send 1 more to reach the 3 ALGO minimum.',
    )
    expect(result.current.notice?.description).toBeUndefined()
    // The id must move with the amount: PeekingCard only swaps content on id
    // change, so a partial top-up has to mint a fresh id to refresh the card.
    expect(result.current.notice?.id).toBe('funding-gate-short:2')
  })

  it('reports a stalled conversion instead of asking for funds that already arrived', () => {
    const onFinishSetup = vi.fn()
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ fundingRequired: true, swapStalled: true, onFinishSetup })),
    )
    // The id must move so PeekingCard swaps the generic card's content out.
    expect(result.current.notice?.id).toBe('funding-gate-stalled')
    // Load-bearing: the title has to acknowledge the deposit landed. "Add funds
    // to start chatting" is the copy lie this shape exists to replace.
    expect(result.current.notice?.title).toBe('Your deposit landed but hasn’t converted yet.')
    expect(result.current.notice?.description).toBe('Still trying — send USDC to finish setup now.')
    // Amber, not the cyan offer register and not destructive red.
    expect(result.current.notice?.variant).toBe('warning')
    expect(result.current.notice?.dismissible).toBe(false)
    result.current.notice?.action?.onClick()
    expect(onFinishSetup).toHaveBeenCalled()
  })

  it('reports a stalled conversion even once free models have lifted the gate', () => {
    // The case that actually happens. A deposit big enough to stall has already
    // completed the USDC opt-in, so the account is free-model-capable and
    // resolveFundingRequired lifts the composed gate — `fundingRequired` is
    // false while `onboardingIncomplete` is still true. Gating this shape on the
    // composed value made it unreachable in the browser: notice 10 ("Setup isn't
    // finished") took the slot and said nothing about the stuck deposit.
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({ fundingRequired: false, onboardingIncomplete: true, swapStalled: true }),
      ),
    )
    expect(result.current.notice?.id).toBe('funding-gate-stalled')
    expect(result.current.notice?.title).toBe('Your deposit landed but hasn’t converted yet.')
  })

  it('leaves the setup-incomplete notice alone when nothing is stalled', () => {
    // The widened `when` must not swallow the ordinary free-model window.
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ fundingRequired: false, onboardingIncomplete: true })),
    )
    expect(result.current.notice?.id).toBe('setup-incomplete')
  })

  it('keeps the shortfall copy over a stalled swap', () => {
    // Can't co-occur in practice (different balance bands), but the shortfall
    // is the one the user can act on directly, so it wins if they ever do.
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({
          fundingRequired: true,
          swapStalled: true,
          shortDeposit: { received: '2', remaining: '1', minimum: '3' },
        }),
      ),
    )
    expect(result.current.notice?.id).toBe('funding-gate-short:2')
  })

  it('leads with the stalled deposit over the trial', () => {
    // Same reasoning as the shortfall: real money is already in flight.
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({ fundingRequired: true, swapStalled: true, trialAvailable: true }),
      ),
    )
    expect(result.current.notice?.id).toBe('funding-gate-stalled')
  })
})

describe('useComposerNotice — blocker cards', () => {
  const tooLong = {
    errorBucket: 'blocker' as const,
    error: {
      kind: 'user' as const,
      code: 'context_length_exceeded',
      copy: 'This conversation is too long for the current model.',
    },
  }

  it('leads the too-long card with summarize when the chat has a cut, keeping new chat', () => {
    const onSummarize = vi.fn()
    const onStartNewChat = vi.fn()
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ ...tooLong, onSummarize, onStartNewChat })),
    )
    expect(result.current.notice?.id).toBe('blocker:context_length_exceeded')
    expect(result.current.notice?.action?.label).toBe('Summarize earlier messages')
    result.current.notice?.action?.onClick()
    expect(onSummarize).toHaveBeenCalledTimes(1)
    expect(result.current.notice?.secondaryAction?.label).toBe('Start new chat')
    result.current.notice?.secondaryAction?.onClick()
    expect(onStartNewChat).toHaveBeenCalledTimes(1)
  })

  it('offers only a new chat on the too-long card when there is nothing to summarize', () => {
    const onStartNewChat = vi.fn()
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ ...tooLong, onSummarize: null, onStartNewChat })),
    )
    expect(result.current.notice?.action?.label).toBe('Start new chat')
    expect(result.current.notice?.secondaryAction).toBeUndefined()
    result.current.notice?.action?.onClick()
    expect(onStartNewChat).toHaveBeenCalledTimes(1)
  })

  it('renders the image_generation_requires_funds add-funds card with a Deposit CTA', () => {
    const onDeposit = vi.fn()
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({
          errorBucket: 'blocker',
          error: {
            kind: 'user',
            code: 'image_generation_requires_funds',
            copy: 'Image generation requires funds. Add USDC to generate images — text chat stays free.',
          },
          onDeposit,
        }),
      ),
    )
    expect(result.current.notice?.id).toBe('blocker:image_generation_requires_funds')
    expect(result.current.notice?.title).toBe('Image generation needs funds.')
    expect(result.current.notice?.description).toBe(
      'Add funds to generate images — text chat stays free.',
    )
    expect(result.current.notice?.action?.label).toBe('Deposit')
    result.current.notice?.action?.onClick()
    expect(onDeposit).toHaveBeenCalledTimes(1)
  })

  it('renders the free_quota_exhausted card with no CTA (not an add-funds state)', () => {
    // Deliberately actionless. Running out of free messages is not a balance
    // problem — a free ticket escrows nothing, so depositing buys back exactly
    // zero free messages — and a "Deposit" button would imply otherwise. The
    // two real exits are a paid model or the clock, and both are in the copy.
    const onDeposit = vi.fn()
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({
          errorBucket: 'blocker',
          error: {
            kind: 'user',
            code: 'free_quota_exhausted',
            copy: "You've used all of your free messages for now.",
          },
          onDeposit,
        }),
      ),
    )
    expect(result.current.notice?.id).toBe('blocker:free_quota_exhausted')
    expect(result.current.notice?.title).toBe('Free messages are used up for now.')
    expect(result.current.notice?.description).toBe(
      'Switch to a paid model to keep chatting, or come back when your allowance resets.',
    )
    expect(result.current.notice?.action).toBeUndefined()
    expect(onDeposit).not.toHaveBeenCalled()
  })

  it('names the reset time on free_quota_exhausted when the node sent Retry-After', () => {
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({
          errorBucket: 'blocker',
          error: {
            kind: 'user',
            code: 'free_quota_exhausted',
            copy: "You've used all of your free messages for now.",
            // ~3h from now: the window is anchored at the account's first free
            // message, so there's no fixed clock time the static copy could name.
            retryAfterAt: Date.now() + 3 * 60 * 60 * 1000,
          },
        }),
      ),
    )
    expect(result.current.notice?.description).toBe(
      'Switch to a paid model to keep chatting, or come back in 3 hours.',
    )
  })
})

describe('useComposerNotice — low-balance warning', () => {
  it('resolves the warning when in the warn band', () => {
    const { result } = renderHook(() => useComposerNotice(baseInput({ lowBalanceWarning: true })))
    expect(result.current.notice?.id).toBe('low-balance-warning')
  })

  it('suppresses the warning once dismissed for the current model', () => {
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ lowBalanceWarning: true, lowBalanceWarningDismissed: true })),
    )
    // No lower-priority notice is wrongly promoted into the empty slot.
    expect(result.current.notice).toBeNull()
  })

  it('dismiss invokes the warning-dismiss callback', () => {
    const onDismissLowBalanceWarning = vi.fn()
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ lowBalanceWarning: true, onDismissLowBalanceWarning })),
    )
    result.current.dismiss('low-balance-warning')
    expect(onDismissLowBalanceWarning).toHaveBeenCalledTimes(1)
  })

  it('does not suppress the hard gate — dismissal only affects the warn tier', () => {
    const { result } = renderHook(() =>
      // Gate active while a stale warning-dismissal flag lingers: the gate still wins.
      useComposerNotice(baseInput({ lowBalanceGate: true, lowBalanceWarningDismissed: true })),
    )
    // Asserted on the slot identity, not the id — the id now carries the copy
    // branch (`low-balance-gate:free` here) so the card can't show stale copy.
    expect(result.current.notice?.testId).toBe('low-balance-gate')
  })
})

// The gate now also fires in Auto for funded accounts (whose representative is a
// paid model since free ones left their pool), so it has to offer both real ways
// out — deposit, or deliberately choose a free model.
describe('useComposerNotice — low-balance gate escape hatches', () => {
  it('offers the free-model affordance alongside Deposit when one exists', () => {
    const onChooseFreeModel = vi.fn()
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ lowBalanceGate: true, hasFreeModel: true, onChooseFreeModel })),
    )
    expect(result.current.notice?.action?.label).toBe('Deposit')
    expect(result.current.notice?.secondaryAction?.label).toBe('Use a free model')
    expect(result.current.notice?.description).toBe('Deposit, or switch to a free model.')
    result.current.notice?.secondaryAction?.onClick()
    expect(onChooseFreeModel).toHaveBeenCalledTimes(1)
  })

  it('drops to Deposit-only when the catalog offers no free model', () => {
    // Never advertise a way out the picker can't deliver.
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ lowBalanceGate: true, hasFreeModel: false })),
    )
    expect(result.current.notice?.action?.label).toBe('Deposit')
    expect(result.current.notice?.secondaryAction).toBeUndefined()
    expect(result.current.notice?.description).toBe('Deposit, or switch to a cheaper model.')
  })

  it('leads with a new chat when the CONVERSATION drives the gate', () => {
    // The pick is affordable fresh, so the cheapest fix costs nothing: start over
    // on the same model. Neither "free" nor "cheaper" is named — both would send
    // the user somewhere they don't need to go.
    const onStartNewChat = vi.fn()
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({
          lowBalanceGate: true,
          lowBalanceConversationDriven: true,
          hasFreeModel: true,
          onStartNewChat,
        }),
      ),
    )
    expect(result.current.notice?.action?.label).toBe('Start a new chat')
    expect(result.current.notice?.secondaryAction?.label).toBe('Deposit')
    expect(result.current.notice?.title).toBe('Balance too low for this long conversation.')
    expect(result.current.notice?.description).not.toMatch(/free|cheaper/)
    result.current.notice?.action?.onClick()
    expect(onStartNewChat).toHaveBeenCalledTimes(1)
  })

  it('withholds the free escape while a cheaper PAID model is still affordable', () => {
    // Free models are a net loss for operators, so free is named only when it is
    // genuinely the only option — not merely because the catalog has one.
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({ lowBalanceGate: true, hasAffordablePaidModel: true, hasFreeModel: true }),
      ),
    )
    expect(result.current.notice?.action?.label).toBe('Deposit')
    expect(result.current.notice?.secondaryAction).toBeUndefined()
    expect(result.current.notice?.description).toBe('Deposit, or switch to a cheaper model.')
  })

  it('prefers the new-chat branch over the cheaper-model one', () => {
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({
          lowBalanceGate: true,
          lowBalanceConversationDriven: true,
          hasAffordablePaidModel: true,
          hasFreeModel: true,
        }),
      ),
    )
    expect(result.current.notice?.action?.label).toBe('Start a new chat')
  })

  it('gives each branch its own id so the card can never show stale copy', () => {
    // PeekingCard only swaps content on id change — a shared id would leave the
    // previous branch's copy on screen when the user switches models.
    const idFor = (over: Partial<ComposerNoticeInput>) =>
      renderHook(() => useComposerNotice(baseInput({ lowBalanceGate: true, ...over }))).result
        .current.notice?.id
    const ids = [
      idFor({ lowBalanceConversationDriven: true }),
      idFor({ hasAffordablePaidModel: true }),
      idFor({ hasFreeModel: true }),
    ]
    expect(new Set(ids).size).toBe(3)
    // The slot identity is stable regardless of branch.
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ lowBalanceGate: true, lowBalanceConversationDriven: true })),
    )
    expect(result.current.notice?.testId).toBe('low-balance-gate')
  })

  it('leaves the WARN card untouched by every gate branch', () => {
    // Deliberate asymmetry: a warn-tier user can still pay, so warn never
    // advertises free and never names a new chat.
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({
          lowBalanceWarning: true,
          lowBalanceConversationDriven: true,
          hasAffordablePaidModel: false,
          hasFreeModel: true,
        }),
      ),
    )
    expect(result.current.notice?.testId).toBe('low-balance-warning')
    expect(result.current.notice?.description).toBe('Deposit, or switch to a cheaper model.')
    expect(result.current.notice?.secondaryAction).toBeUndefined()
  })
})

describe('useComposerNotice — unfinished setup (un-gated but incomplete)', () => {
  const quota = (remaining = 20, limit = 20) => ({
    remaining,
    limit,
    resetAtMs: Date.now() + 3 * 60 * 60 * 1000,
  })

  it('keeps a route back into the flow when the send gate has released', () => {
    const onFinishSetup = vi.fn()
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ onboardingIncomplete: true, onFinishSetup })),
    )
    expect(result.current.notice?.id).toBe('setup-incomplete')
    expect(result.current.notice?.title).toBe("Setup isn't finished.")
    result.current.notice?.action?.onClick()
    expect(onFinishSetup).toHaveBeenCalled()
  })

  it('outranks the free-quota card, which carries no CTA', () => {
    // The Gap B stranding: a provisioned-but-unfunded account fell through to
    // the informational free-quota card, losing the only "Finish setup" link.
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({ onboardingIncomplete: true, freeQuotaApplies: true, freeQuota: quota() }),
      ),
    )
    expect(result.current.notice?.id).toBe('setup-incomplete')
  })

  it('yields to the funding gate, which owns the still-gated case', () => {
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ onboardingIncomplete: true, fundingRequired: true })),
    )
    expect(result.current.notice?.id).toBe('funding-gate')
  })

  it('yields to a blocker error', () => {
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({
          onboardingIncomplete: true,
          errorBucket: 'blocker',
          error: {
            code: 'context_length_exceeded',
            copy: 'too long',
          } as ComposerNoticeInput['error'],
        }),
      ),
    )
    expect(result.current.notice?.id).toBe('blocker:context_length_exceeded')
  })

  it('is absent once onboarding is complete', () => {
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ onboardingIncomplete: false })),
    )
    expect(result.current.notice).toBeNull()
  })
})

describe('useComposerNotice — free-quota allowance', () => {
  const quota = (remaining: number, limit = 20, resetInMs = 3 * 60 * 60 * 1000) => ({
    remaining,
    limit,
    resetAtMs: Date.now() + resetInMs,
  })

  it('shows the count when the send path burns quota and the allowance is known', () => {
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ freeQuotaApplies: true, freeQuota: quota(17) })),
    )
    expect(result.current.notice?.id).toBe('free-quota:17/20')
    expect(result.current.notice?.title).toBe('17 of 20 free messages left today')
    expect(result.current.notice?.description).toBe('Resets in 3 hours.')
  })

  it('moves the id with the count so the channel refreshes the card after each turn', () => {
    // PeekingCardChannel only swaps displayed content on an id change; a static
    // id would freeze the card at its first-seen count while the query refetches.
    const before = renderHook(() =>
      useComposerNotice(baseInput({ freeQuotaApplies: true, freeQuota: quota(20) })),
    )
    const after = renderHook(() =>
      useComposerNotice(baseInput({ freeQuotaApplies: true, freeQuota: quota(19) })),
    )
    expect(before.result.current.notice?.id).toBe('free-quota:20/20')
    expect(after.result.current.notice?.id).toBe('free-quota:19/20')
    expect(before.result.current.notice?.id).not.toBe(after.result.current.notice?.id)
  })

  it('is state-driven — no dismiss handler and no CTA', () => {
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ freeQuotaApplies: true, freeQuota: quota(17) })),
    )
    expect(result.current.notice?.dismissible).toBe(false)
    expect(result.current.notice?.action).toBeUndefined()
  })

  it('omits the reset phrase at full allowance (no active window yet)', () => {
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ freeQuotaApplies: true, freeQuota: quota(20) })),
    )
    expect(result.current.notice?.id).toBe('free-quota:20/20')
    expect(result.current.notice?.title).toBe('20 of 20 free messages left today')
    expect(result.current.notice?.description).toBeUndefined()
  })

  it('escalates to the warning variant when the count runs low (<= 5)', () => {
    const low = renderHook(() =>
      useComposerNotice(baseInput({ freeQuotaApplies: true, freeQuota: quota(5) })),
    )
    expect(low.result.current.notice?.variant).toBe('warning')
    const ok = renderHook(() =>
      useComposerNotice(baseInput({ freeQuotaApplies: true, freeQuota: quota(6) })),
    )
    expect(ok.result.current.notice?.variant).toBe('default')
  })

  it('is hidden when the current send path does not consume quota', () => {
    // Keyed to the selection, not the account: a funded user on a paid pick, or
    // in Auto (which no longer routes funded accounts free), gets nothing.
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ freeQuotaApplies: false, freeQuota: quota(17) })),
    )
    expect(result.current.notice).toBeNull()
  })

  it('is hidden when the allowance is unknown (null)', () => {
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ freeQuotaApplies: true, freeQuota: null })),
    )
    expect(result.current.notice).toBeNull()
  })

  it('is the lowest priority — a higher notice wins when both apply', () => {
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({
          freeQuotaApplies: true,
          freeQuota: quota(17),
          // The modality warning sits directly above the free-quota entry.
          imageModalityUnsupported: true,
          hasStagedImage: true,
        }),
      ),
    )
    expect(result.current.notice?.id).toBe('modality')
  })
})

describe('useComposerNotice — unconsumable attachment', () => {
  it('states it as fact on a generation-only route, which drops any attachment', () => {
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({
          imageGenerationOnly: true,
          hasStagedAttachment: true,
          hasStagedImage: true,
          // The route decides here, NOT the declaration: a generation model may
          // declare no input modalities at all, or even declare image input.
          imageModalityUnsupported: false,
        }),
      ),
    )
    expect(result.current.notice?.id).toBe('modality')
    expect(result.current.notice?.title).toBe(
      "This model generates images from text — it can't read attachments.",
    )
  })

  it('fires on a generation-only route for a document with no image staged', () => {
    // The images endpoint drops documents by the same line it drops images
    // (latestUserPromptText keeps text items only), so the notice is scoped to
    // attachments, not images.
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({
          imageGenerationOnly: true,
          hasStagedAttachment: true,
          hasStagedImage: false,
        }),
      ),
    )
    expect(result.current.notice?.id).toBe('modality')
    expect(result.current.notice?.title).toContain("can't read attachments")
  })

  it('stays quiet on a generation-only route with nothing staged', () => {
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ imageGenerationOnly: true, hasStagedAttachment: false })),
    )
    expect(result.current.notice).toBeNull()
  })

  it('reports the declaration, not a verdict, for a chat model with a staged image', () => {
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ imageModalityUnsupported: true, hasStagedImage: true })),
    )
    expect(result.current.notice?.id).toBe('modality')
    expect(result.current.notice?.title).toBe(
      "This model doesn't declare image input — remove the image or switch models.",
    )
  })

  it('ignores a document-only attachment on a chat model — documents ride as text', () => {
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({
          imageModalityUnsupported: true,
          hasStagedImage: false,
          hasStagedAttachment: true,
        }),
      ),
    )
    expect(result.current.notice).toBeNull()
  })

  it('is not dismissible — it must survive to the moment of send', () => {
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ imageModalityUnsupported: true, hasStagedImage: true })),
    )
    expect(result.current.notice?.dismissible).toBe(false)
  })

  it('yields to the attachment error, which is a direct response to a user action', () => {
    const { result } = renderHook(() =>
      useComposerNotice(
        baseInput({
          attachmentError: 'File too large (30.0 MB) — the limit is 20 MB.',
          imageGenerationOnly: true,
          hasStagedAttachment: true,
        }),
      ),
    )
    expect(result.current.notice?.id).toBe('attachment')
  })
})

describe('useComposerNotice — connectors unavailable with this model (5b)', () => {
  // The entry exists only in a build with connectors, decided at module load.
  let useNotice: typeof useComposerNotice
  beforeEach(async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    vi.resetModules()
    useNotice = (await import('./use-composer-notice')).useComposerNotice
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('does not exist in a build without connectors', () => {
    const { result } = renderHook(() =>
      useComposerNotice(baseInput({ connectorsUnavailableKey: 'c1:a' })),
    )
    expect(result.current.notice).toBeNull()
  })

  it('says so once, dismissibly, with Switch model', () => {
    const onDismissConnectorsUnavailable = vi.fn()
    const onSwitchModel = vi.fn()
    const { result } = renderHook(() =>
      useNotice(
        baseInput({
          connectorsUnavailableKey: 'c1:google/gemini-3.8-flash',
          onDismissConnectorsUnavailable,
          onSwitchModel,
        }),
      ),
    )
    const n = result.current.notice!
    expect(n.testId).toBe('connector-model-unavailable')
    expect(n.title).toBe("Connectors aren't available with this model.")
    expect(n.variant).toBe('default')
    expect(n.dismissible).toBe(true)
    n.action?.onClick()
    expect(onSwitchModel).toHaveBeenCalled()
    result.current.dismiss(n.id)
    expect(onDismissConnectorsUnavailable).toHaveBeenCalled()
  })

  // The channel only swaps content on an id change: another chat or model is
  // another card.
  it('has a new id for another chat or model', () => {
    const a = renderHook(() => useNotice(baseInput({ connectorsUnavailableKey: 'c1:a' })))
    const b = renderHook(() => useNotice(baseInput({ connectorsUnavailableKey: 'c1:b' })))
    expect(a.result.current.notice?.id).not.toBe(b.result.current.notice?.id)
  })

  it('yields to anything that blocks or warns', () => {
    const { result } = renderHook(() =>
      useNotice(baseInput({ connectorsUnavailableKey: 'c1:a', lowBalanceWarning: true })),
    )
    expect(result.current.notice?.id).toBe('low-balance-warning')
  })

  it('is absent otherwise', () => {
    const { result } = renderHook(() => useNotice(baseInput()))
    expect(result.current.notice).toBeNull()
  })
})
