import { useMemo } from 'react'
import { AlertCircle, Coins, CreditCard, RotateCw, Sparkles } from 'lucide-react'

import type { PeekingCardNotice } from '@/components/ui/peeking-card'
import type { ErrorBucket, ErrorPayload } from '../stream/error-catalog'
import { formatResetIn } from './format-reset-in.ts'

/**
 * Resolves the single composer-scoped notice shown in the PeekingCard channel
 * above the composer — the one place all the composer's status messages live.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * HOW TO ADD A NEW NOTICE  (three steps, all obvious from here)
 *
 *   1. Add any state it needs to `ComposerNoticeInput` below.
 *   2. Add ONE entry to the `NOTICES` array. Its position IS its priority —
 *      the array is highest-priority-first, and the first entry whose `when()`
 *      is true wins the single slot. Put gates/errors near the top, soft
 *      warnings near the bottom. Set `dismiss` only if it should show an X
 *      (omit ⇒ state-driven, clears itself when its condition resolves).
 *   3. Pass the new input from chat-view where `useComposerNotice({...})` is
 *      called.
 *
 * Dismissal is owned here: the hook returns `{ notice, dismiss }`, so chat-view
 * just wires `onDismiss={dismiss}` and never has to know which notice clears
 * what. State-driven notices have no `dismiss` and therefore no X.
 *
 * Note: only composer-scoped messages belong here. Post-send failures that
 * belong to a specific turn (the `turn` error bucket) render in the in-thread
 * error tile, not this channel.
 * ─────────────────────────────────────────────────────────────────────────────
 */
export interface ComposerNoticeInput {
  error: ErrorPayload | null
  errorBucket: ErrorBucket | null
  /** Dangerous protocol-staleness: the deployed compat fingerprint moved past
   * this bundle's, so the client may do wire-breaking work. Highest priority —
   * it must win the slot over every other notice. Persistent (not dismissible)
   * until the user reloads. */
  dangerousStale: boolean
  /** true while the account holds $0 USDC and onboarding is gating sends —
   * surfaces the "add funds" nudge and reopens the flow. */
  fundingRequired: boolean
  /** The RAW onboarding gate: the flow is still active and the account is
   * unfunded, BEFORE `resolveFundingRequired` composes it with the turn's cost.
   * The two diverge in one real window — provisioned enough to open a free
   * ticket (USDC-opted-in) but no USDC yet — where sends are correctly
   * un-gated while onboarding is genuinely incomplete, and must still show the
   * "Finish setup" nudge. */
  onboardingIncomplete: boolean
  /** ALGO below the deposit lane's minimum, where provisioning waits for a
   * top-up. Pre-formatted display strings
   * (chat-view owns the formatting; this module stays import-light), so the
   * numbers here are whatever that seam decided. Null ⇒ generic funding nudge. */
  shortDeposit: { received: string; remaining: string; minimum: string } | null
  /** The RARE post-provisioning shortfall: dollars landed, but all of them are
   * fee reserve. Deferred deposit-lane provisioning makes this reachable only
   * via the trial escape hatch or a price crash. Pre-formatted like
   * {@link shortDeposit}, USD rather than ALGO. Null ⇒ not in that band. */
  reserveShortfall: { received: string; remaining: string } | null
  /** The forward (ALGO→USDC) conversion has stalled: funds ARE in the account,
   * they just haven't converted yet, and we're still retrying. Distinct from
   * `shortDeposit` (different balance band) and mutually exclusive with it. */
  swapStalled: boolean
  /** The sponsored free trial is on offer for this account (build supports it
   * and the account isn't provisioned yet) — chat-view derives it from
   * `sponsorTrialOffered`, the same predicate the funding picker's trial card
   * uses. Flips the funding nudge from "add funds" to "try it free", so a
   * returning $0 account isn't told to pay for something it can get free. */
  trialAvailable: boolean
  /** Model-relative gate: spendable < 1× the next turn's worst-case max-spend.
   * Disables Send; a cheaper model may still be usable. */
  lowBalanceGate: boolean
  /** Model-relative warning: 1× ≤ spendable < 2×. Warns but doesn't block. */
  lowBalanceWarning: boolean
  /** Why the Solana account can't open a paid message's ticket (no SOL for the
   * rent pool, above all), or null. Disables Send. See useSolanaSendBlock. */
  solanaFundingGate: string | null
  /** True when the low-balance warning has been dismissed for the currently
   * selected model (session-only, keyed to the model in chat-view). Suppresses
   * the warning until the model changes or the page reloads. */
  lowBalanceWarningDismissed: boolean
  noOperators: boolean
  attachmentError: string | null
  imageModalityUnsupported: boolean
  hasStagedImage: boolean
  /** The active route is text-to-image generation (`sendMode === 'image'`),
   * which cannot consume ANY attachment — see the entry-9 comment. */
  imageGenerationOnly: boolean
  hasStagedAttachment: boolean
  editNeedsSeed: boolean
  contextLimitReached: boolean
  /** true when the context projection is an estimate ("close to") vs a
   * confirmed "reached" — drives both the wording and the severity. */
  contextIsEstimate: boolean
  /** The account's remaining free-message allowance from the escrow contract,
   * or null when unknown (read error / app predates the method). */
  freeQuota: { remaining: number; limit: number; resetAtMs: number } | null
  /** true when the CURRENT send path consumes the free-message allowance — a
   * free-model-only account, or a funded one sitting on an explicit free pick.
   * Gates the proactive free-allowance card. See `resolveFreeQuotaApplies`,
   * which the sidebar counter shares so the two surfaces can't drift. */
  freeQuotaApplies: boolean
  /** The catalog currently offers at least one model that costs nothing to run.
   * Gates the low-balance gate's free-model escape hatch — never offer a way out
   * that the catalog can't actually deliver. */
  hasFreeModel: boolean
  /** At least one PAID model is affordable right now — so "switch to a cheaper
   * model" is real advice. Its ABSENCE is what earns the free-model escape:
   * free models are a net loss for operators, so free is named only when it is
   * genuinely the only option left. */
  hasAffordablePaidModel: boolean
  /** The gate is driven by the CONVERSATION, not the model: the measured pick's
   * fresh-turn floor is affordable, yet this turn isn't. The cheapest fix is a
   * new chat on the same model — no deposit, no downgrade. */
  lowBalanceConversationDriven: boolean
  /** The chat has connectors on and the selected model can't use them
   * (connectors/guardrails.ts, 5b): a key naming the chat and model, so a
   * dismissal holds for that pair only. Null otherwise, and always in builds
   * without connectors. */
  connectorsUnavailableKey: string | null
  // Action/dismissal callbacks, supplied by chat-view:
  onStartNewChat: () => void
  /** Runs the manual summarize on the open chat. Null when there is no cut
   * that keeps the last exchange, or the chat is streaming or compacting. */
  onSummarize: (() => void) | null
  onFinishSetup: () => void
  onDismissError: () => void
  clearAttachmentError: () => void
  /** Opens the deposit surface (funding modal) — CTA for the low-balance cards. */
  onDeposit: () => void
  /** Dismisses the low-balance warning for the current model (X on the warn card). */
  onDismissLowBalanceWarning: () => void
  /** Leaves Auto and opens the model picker so the user can pick a free model
   * themselves. Explicit choice is the sanctioned path onto a free model — Auto
   * doesn't route funded accounts there — so the blocked low-balance state
   * offers it as a real way out rather than only "add funds". */
  onChooseFreeModel: () => void
  /** Scoped to the chat and model, so another model's card still shows once. */
  onDismissConnectorsUnavailable: () => void
  onSwitchModel: () => void
}

/**
 * One notice definition. `when` decides if it's active; `build` produces the
 * card content; `dismiss` (optional) clears the underlying state when the X is
 * pressed. `id`/`testId` may be static or derived from the input.
 */
interface NoticeDef {
  id: string | ((i: ComposerNoticeInput) => string)
  testId?: string
  when: (i: ComposerNoticeInput) => boolean
  build: (i: ComposerNoticeInput) => Omit<PeekingCardNotice, 'id' | 'testId'>
  dismiss?: (i: ComposerNoticeInput) => void
}

function blockerCard(
  error: ErrorPayload,
  onStartNewChat: () => void,
  onDeposit: () => void,
  onSummarize: (() => void) | null,
): Omit<PeekingCardNotice, 'id' | 'testId'> {
  switch (error.code) {
    case 'insufficient_balance':
      // The authoritative post-reserve check aborted before signing the payment
      // (spendable < ticket.max_price). Surface the same designed low-balance
      // state, not a raw stream error. See
      return {
        variant: 'caution',
        dismissible: true,
        title: 'Balance is too low for this model.',
        description: 'Deposit, or switch to a cheaper model.',
        action: { label: 'Deposit', onClick: onDeposit },
      }
    case 'image_generation_requires_funds':
      // Auto mode routed a $0 trial user's prompt to an image surface, which
      // the free trial doesn't cover (no free image model). Same designed
      // add-funds state as insufficient_balance, scoped to the real cause —
      // text chat stays free.
      return {
        variant: 'caution',
        dismissible: true,
        title: 'Image generation needs funds.',
        description: 'Add funds to generate images — text chat stays free.',
        action: { label: 'Deposit', onClick: onDeposit },
      }
    case 'free_quota_exhausted':
      // The account spent its daily allowance of free messages. The cap is
      // enforced on-chain against the payer, so this is not congestion — no
      // operator will serve another free message until the window rolls over.
      //
      // NOT an add-funds card, unlike insufficient_balance /
      // image_generation_requires_funds above. Nothing here is short of money:
      // a free ticket escrows nothing, and depositing buys back exactly zero
      // free messages. The two real ways forward are a paid model or the clock,
      // so the copy names those and the card carries no CTA — there is no
      // model-picker callback to wire, and a "Deposit" button would actively
      // mislead by implying the block is a balance problem. A funded user who
      // switches proceeds immediately; an unfunded one meets the
      // insufficient_balance card, which owns the deposit prompt.
      //
      // The reset comes from the node's Retry-After (threaded through as
      // retryAfterAt), not from the static catalog copy — the window is
      // anchored at the account's first free message, so there is no fixed
      // clock time to hardcode. Absent (older node, or a stripped header) we
      // fall back to naming the rule instead of inventing a time.
      return {
        variant: 'caution',
        dismissible: true,
        title: 'Free messages are used up for now.',
        description: error.retryAfterAt
          ? `Switch to a paid model to keep chatting, or come back in ${formatResetIn(error.retryAfterAt)}.`
          : 'Switch to a paid model to keep chatting, or come back when your allowance resets.',
      }
    case 'context_length_exceeded':
      // Summarizing keeps the conversation, so it leads whenever there is
      // something to fold; the failed turn survives the fold for the retry. A
      // new chat stays the fallback for a chat with no cut to make.
      if (onSummarize) {
        return {
          variant: 'caution',
          dismissible: true,
          title: 'This chat is too long for the current model.',
          description:
            'Summarize earlier messages and try again, or switch to a model with a larger context window.',
          action: { label: 'Summarize earlier messages', onClick: onSummarize },
          secondaryAction: { label: 'Start new chat', onClick: onStartNewChat },
        }
      }
      return {
        variant: 'caution',
        dismissible: true,
        title: 'This chat is too long for the current model.',
        description: 'Switch to a model with a larger context window.',
        action: { label: 'Start new chat', onClick: onStartNewChat },
      }
    case 'forward_secrecy_unavailable':
      return {
        variant: 'caution',
        dismissible: true,
        title: "This operator can't encrypt your request securely right now.",
        description: 'Switch to another operator, or try again in a moment.',
      }
    case 'chat_unauthenticated':
      return { variant: 'default', dismissible: true, title: 'Sign in to send messages.' }
    default:
      // Any future blocker code: fall back to the catalog copy.
      return { variant: 'caution', dismissible: true, title: error.copy }
  }
}

/**
 * The notice registry, highest priority first. The first entry whose `when()`
 * is true occupies the channel. (See "HOW TO ADD A NEW NOTICE" above.)
 */
const NOTICES: readonly NoticeDef[] = [
  // 0. Dangerous protocol-staleness — the running build's compat fingerprint no
  //    longer matches the deploy target's, so it may talk to operators/contracts
  //    incorrectly. Ranks ABOVE the funding gate: reloading to a safe build comes
  //    before anything else. Persistent (not dismissible) until reload. Accent
  //    (cyan) wash so it stands out without alarm; it does not block sending.
  {
    id: 'staleness',
    testId: 'composer-staleness',
    when: (i) => i.dangerousStale,
    build: () => ({
      variant: 'accent',
      icon: RotateCw,
      dismissible: false,
      title: 'A protocol update is available.',
      description: 'This version may not work properly until you reload.',
      action: { label: 'Reload', onClick: () => window.location.reload() },
    }),
  },
  // 1. Funding gate — the account holds $0 USDC and can't pay for a turn. Ranks
  //    above everything: nothing else is actionable until they add funds. Four
  //    shapes, in precedence order:
  //      a. A deposit landed short of the self-opt-in floor — name the received
  //         amount and the shortfall, so a minimized user still learns their
  //         deposit isn't enough. Outranks the trial: real money is already in
  //         flight, and topping it up is the shorter path than starting over.
  //      b. A deposit landed on the swap path but the conversion has stalled.
  //         Outranks the trial for the same reason as (a) — funds are already
  //         there — and it's the only shape that reports a problem. Mutually
  //         exclusive with (a): different balance bands.
  //      c. The sponsored free trial is on offer — lead with it. Telling an
  //         un-provisioned account to "add funds" buries the fact that the same
  //         button gets it chatting for nothing; this is the only surface a
  //         returning $0 passkey sees, since the welcome modal auto-opens only
  //         for a just-created identity.
  //      d. Otherwise the generic add-funds nudge.
  //    The id carries the received amount (and distinguishes the stalled and
  //    trial variants): PeekingCard only swaps content on id change, so a
  //    partial top-up — or a deposit stalling / the trial becoming available —
  //    has to move the id to refresh the card.
  {
    id: (i) =>
      i.shortDeposit
        ? `funding-gate-short:${i.shortDeposit.received}`
        : i.reserveShortfall
          ? `funding-gate-reserve:${i.reserveShortfall.received}`
          : i.swapStalled
            ? 'funding-gate-stalled'
            : i.trialAvailable
              ? 'funding-gate-trial'
              : 'funding-gate',
    testId: 'composer-funding-nudge',
    // The COMPOSED gate for the three add-funds shapes — but the stalled shape
    // also fires on the RAW gate, because the composed one is routinely false
    // exactly when a stall is happening. A deposit large enough to stall has
    // already completed the USDC opt-in, so the account is free-model-capable
    // and `resolveFundingRequired` lifts the gate; entry 1 would stop matching
    // and notice 10 ("Setup isn't finished") would own the slot, saying nothing
    // about the deposit sitting unconverted. Verified in the browser: the
    // stalled card appeared only for the instant before free-turn readiness
    // resolved, then lost the slot.
    // `reserveShortfall` fires on the RAW gate being LIFTED, for the same reason
    // the stalled shape does: dollars landed, so the account is free-model-capable
    // and `resolveFundingRequired` un-gates it — but onboarding is deliberately
    // still incomplete, and without this the slot would fall through to notice 10
    // ("Setup isn't finished"), which says nothing about the money already in the
    // account or the cents it takes to unlock it.
    when: (i) =>
      i.fundingRequired || i.reserveShortfall !== null || (i.onboardingIncomplete && i.swapStalled),
    build: (i) => {
      const action = { label: 'Finish setup', onClick: i.onFinishSetup }
      if (i.shortDeposit) {
        return {
          variant: 'accent',
          icon: Coins,
          dismissible: false,
          // Same sentence as the expanded crypto-lane status (onboarding-steps),
          // so the collapsed nudge reads identically — the minimum is named
          // inline, so no separate description line is needed.
          title: `Received ${i.shortDeposit.received} ALGO. Send ${i.shortDeposit.remaining} more to reach the ${i.shortDeposit.minimum} ALGO minimum.`,
          action,
        }
      }
      if (i.reserveShortfall) {
        // Same sentence as the expanded crypto-lane status, so the collapsed
        // nudge reads identically. `accent`, not `warning`: nothing is wrong —
        // the deposit arrived and the account works on free models; this is an
        // offer to finish, which is the register cyan owns.
        return {
          variant: 'accent',
          icon: Coins,
          dismissible: false,
          title: `Your ALGO arrived as ${i.reserveShortfall.received} — add ${i.reserveShortfall.remaining} more to start spending.`,
          action,
        }
      }
      if (i.swapStalled) {
        // The one funding-gate shape that reports a PROBLEM rather than making
        // an offer, and the reason this shape exists at all: a minimized user
        // whose deposit is stuck otherwise reads "Add funds to start chatting",
        // which is a lie — the funds arrived. Hence `warning`, not `accent`
        // (cyan + glow is this app's offer register and would flatten the news)
        // and not `caution` (destructive red is for hard blocks and money at
        // risk, and it resolves role="alert", interrupting a screen reader for
        // a state that may vanish on the next retry). Amber also matches the
        // two status lines carrying this same state inside the modal, so
        // minimizing doesn't change the signal. AlertCircle for the same
        // reason: one state, one mark, everywhere.
        return {
          variant: 'warning',
          icon: AlertCircle,
          dismissible: false,
          title: 'Your deposit landed but hasn’t converted yet.',
          description: 'Still trying — send USDC to finish setup now.',
          action,
        }
      }
      if (i.trialAvailable) {
        // Same promise as <FreeTrialCard>, which is what "Get started" opens.
        return {
          variant: 'accent',
          icon: Sparkles,
          dismissible: false,
          title: 'Try it free to start chatting.',
          description: 'Chat on free models — no card, no crypto. We cover the setup.',
          action: { label: 'Get started', onClick: i.onFinishSetup },
        }
      }
      return {
        variant: 'accent',
        icon: CreditCard,
        dismissible: false,
        title: 'Add funds to start chatting.',
        action,
      }
    },
  },
  // 2. Low-balance GATE — spendable < 1× the next turn's worst-case max-spend.
  //    A hard composer send-block (mirrors the context gate), ranked just below
  //    the $0 funding gate. Suppressed when the $0 onboarding gate owns the case
  //    (compose, not subsume): unfunded accounts keep routing to onboarding.
  //
  //    The card names the CHEAPEST available fix, in three branches — under one
  //    governing principle: prefer users on paid models, so free is named only
  //    when it is genuinely the only option left.
  //      a. Conversation-driven — the pick is affordable fresh, this turn isn't.
  //         Lead with a new chat on the same model: no money, no downgrade.
  //      b. A cheaper PAID model is still affordable — say so, and don't
  //         advertise free to someone who can still pay.
  //      c. Nothing paid is affordable — now the explicit free pick is the
  //         sanctioned only-escape, and it earns its button.
  //    The WARN card is deliberately untouched by all of this: a warn-tier user
  //    can still pay, so it never advertises free.
  //
  //    The id carries the branch: PeekingCard only swaps content on id change,
  //    so switching models while the card is up has to move the id or the copy
  //    goes stale. `testId` stays constant — it identifies the slot, not the copy.
  {
    id: (i) =>
      i.lowBalanceConversationDriven
        ? 'low-balance-gate:new-chat'
        : i.hasAffordablePaidModel
          ? 'low-balance-gate:cheaper'
          : 'low-balance-gate:free',
    testId: 'low-balance-gate',
    when: (i) => i.lowBalanceGate && !i.fundingRequired,
    build: (i) => {
      if (i.lowBalanceConversationDriven) {
        return {
          variant: 'caution',
          dismissible: false,
          // Both factors in one line. Leading on length alone would collide with
          // the context-window card, which is a different gate with a different
          // fix; dropping length would blame the model, which is affordable.
          title: 'Balance too low for this long conversation.',
          // An option list, like the sibling cards' descriptions — the title
          // already carries the diagnosis, so this line only names the ways
          // out. "with this model" is the load-bearing part: without it the
          // card reads as "start over and downgrade", which is the opposite of
          // what this branch means.
          description: 'Start a new chat with this model, or deposit.',
          action: { label: 'Start a new chat', onClick: i.onStartNewChat },
          secondaryAction: { label: 'Deposit', onClick: i.onDeposit },
        }
      }
      const freeIsTheOnlyEscape = !i.hasAffordablePaidModel && i.hasFreeModel
      return {
        variant: 'caution',
        dismissible: false,
        title: 'Balance is too low for this model.',
        description: freeIsTheOnlyEscape
          ? 'Deposit, or switch to a free model.'
          : 'Deposit, or switch to a cheaper model.',
        action: { label: 'Deposit', onClick: i.onDeposit },
        secondaryAction: freeIsTheOnlyEscape
          ? { label: 'Use a free model', onClick: i.onChooseFreeModel }
          : undefined,
      }
    },
  },
  // 2b. Solana funding GATE — by the SDK's checks, the Solana account can't
  //     open a paid message's ticket until the user acts: no SOL for the
  //     ticket rent pool, no USDC account or a frozen one, or the program
  //     can't take payments. A hard block below the low-balance gate, which
  //     owns the USDC balance; chat-view clears it for a free turn, which
  //     opens nothing. The id carries the reason, so the copy follows it.
  {
    id: (i) => `solana-funding-gate:${i.solanaFundingGate ?? ''}`,
    testId: 'solana-funding-gate',
    when: (i) => i.solanaFundingGate !== null,
    build: (i) => ({
      variant: 'caution',
      dismissible: false,
      title: 'Your Solana account can’t pay for messages yet.',
      description: i.solanaFundingGate!,
      action: { label: 'Deposit', onClick: i.onDeposit },
    }),
  },
  // 3. Blocker-bucket send errors — auth / context-length / forward-secrecy /
  //    the post-reserve insufficient_balance abort.
  {
    id: (i) => `blocker:${i.error?.code ?? 'unknown'}`,
    testId: 'composer-blocker',
    when: (i) => i.errorBucket === 'blocker' && i.error !== null,
    build: (i) => blockerCard(i.error!, i.onStartNewChat, i.onDeposit, i.onSummarize),
    dismiss: (i) => i.onDismissError(),
  },
  // 4. No operators on the network — nothing can be sent.
  {
    id: 'no-operators',
    testId: 'composer-no-selection',
    when: (i) => i.noOperators,
    build: () => ({
      variant: 'warning',
      dismissible: false,
      title: 'No operators are available right now. Try again shortly.',
    }),
  },
  // 5. Context-window gate — close to (estimate) or reached. Blocks send.
  {
    id: (i) => (i.contextIsEstimate ? 'context-near' : 'context-reached'),
    testId: 'context-limit-message',
    when: (i) => i.contextLimitReached,
    build: (i) => ({
      variant: i.contextIsEstimate ? 'warning' : 'caution',
      dismissible: false,
      title: i.contextIsEstimate
        ? "This chat is close to the model's context limit."
        : "This chat has reached the model's context limit.",
    }),
  },
  // 6. Low-balance WARNING — 1× ≤ spendable < 2× the worst-case max-spend. Warns
  //    but never blocks. Below the hard gates, above the soft user-action
  //    warnings. Runway-count copy is deliberately suppressed for now — the
  //    trigger keys off worst-case escrow headroom while a runway would key off
  //    actual (refunded) per-turn cost, so on frontier models the two diverge
  //    and a large count contradicts the warning. Captured for revisit in
  {
    id: 'low-balance-warning',
    testId: 'low-balance-warning',
    when: (i) => i.lowBalanceWarning && !i.fundingRequired && !i.lowBalanceWarningDismissed,
    build: (i) => ({
      variant: 'warning',
      dismissible: true,
      title: 'Balance is getting low for this model.',
      description: 'Deposit, or switch to a cheaper model.',
      action: { label: 'Deposit', onClick: i.onDeposit },
    }),
    dismiss: (i) => i.onDismissLowBalanceWarning(),
  },
  // 7. Attachment error — a direct user action, so it ranks above soft warnings.
  {
    id: 'attachment',
    testId: 'attachment-error',
    when: (i) => i.attachmentError !== null,
    build: (i) => ({ variant: 'caution', dismissible: true, title: i.attachmentError! }),
    dismiss: (i) => i.clearAttachmentError(),
  },
  // 8. Edit-only model with no seed image staged.
  {
    id: 'edit-seed',
    testId: 'edit-needs-seed-warning',
    when: (i) => i.editNeedsSeed,
    build: () => ({
      variant: 'warning',
      dismissible: false,
      title: 'This model only edits images — attach one to edit.',
    }),
  },
  // 9. A staged attachment the active route can't consume. Two shapes:
  //  - Generation-only route: the images endpoint body carries only
  //    { model, prompt, n, stream } and the prompt is built by
  //    latestUserPromptText, which keeps text items only. So an image AND a
  //    document are both dropped — silently, while still rendering in the
  //    transcript. Stated as fact (no hedge): this is the request shape, not a
  //    metadata judgement, so the union-of-operators caveat doesn't apply.
  //  - Chat model declaring input modalities that exclude image: the proxy
  //    unions modalities across operators, so report the DECLARATION, not a
  //    verdict — the request may still succeed. Images only; documents ride as
  //    extracted text and are fine on a text-only model.
  // Non-dismissible on purpose: the attachment is recorded into the message
  // either way, so after send the transcript reads as though it was used. This
  // notice is the only thing distinguishing attached-and-used from
  // attached-and-ignored, and it has to still be there at the moment of send.
  {
    id: 'modality',
    testId: 'modality-warning',
    when: (i) =>
      (i.imageGenerationOnly && i.hasStagedAttachment) ||
      (i.imageModalityUnsupported && i.hasStagedImage),
    build: (i) => ({
      variant: 'warning',
      dismissible: false,
      title: i.imageGenerationOnly
        ? "This model generates images from text — it can't read attachments."
        : "This model doesn't declare image input — remove the image or switch models.",
    }),
  },
  // 10. Onboarding is still incomplete, but the composer is NOT gated — the
  // account provisioned itself (USDC-opted-in) off an ALGO deposit too small to
  // leave any USDC behind, so free models work while the flow never finished.
  // Ranks below every gate and warning (nothing here is blocked) but ABOVE
  // free-quota, because this card carries `onFinishSetup` and free-quota
  // carries no CTA at all: letting the informational card win would strand the
  // user in a live-but-invisible onboarding flow with no route back from the
  // composer. `when` needs no `!fundingRequired` guard: entry 1 sits above and
  // already owns every case where the effective gate is on.
  //
  // The trade-off is deliberate: these accounts lose the composer's free-quota
  // card. The count is still in the profile menu, and an unfinished setup is
  // the more actionable of the two. The profile menu's own "Finish setup" item
  // (conversation-sidebar) is a second route back.
  {
    id: 'setup-incomplete',
    testId: 'composer-setup-incomplete',
    when: (i) => i.onboardingIncomplete,
    build: (i) => ({
      variant: 'accent',
      icon: CreditCard,
      dismissible: false,
      title: "Setup isn't finished.",
      description: 'You can chat on free models — add funds to unlock every model.',
      action: { label: 'Finish setup', onClick: i.onFinishSetup },
    }),
  },
  // 11. Proactive free-message allowance, whenever the current send path burns
  // it. LOWEST priority: any notice above supersedes it. State-driven and
  // informational — no CTA (the reactive `free_quota_exhausted` card owns the
  // used-up state) and no X. Keyed to the SELECTION, not the account: a funded
  // user on an explicit free pick gets the count (and the low escalation) too,
  // which is the moment it's most useful — it says before sending that this turn
  // won't draw down the balance. Escalates to `warning` when the count runs low.
  // The reset phrase is omitted when there's no active window yet (remaining ===
  // limit, where the contract's reset time is a projection, not a real deadline).
  //
  // The id MUST move with the count: PeekingCardChannel only swaps displayed
  // content on an id change (same-id updates are ignored), so a static id would
  // freeze the card at its first-seen count while the query refetches beneath it
  // after each free turn. Same pattern as funding-gate-short.
  {
    id: (i) => `free-quota:${i.freeQuota!.remaining}/${i.freeQuota!.limit}`,
    testId: 'free-quota-remaining',
    when: (i) => i.freeQuotaApplies && i.freeQuota != null,
    build: (i) => {
      const q = i.freeQuota!
      const low = q.remaining <= 5
      const hasWindow = q.remaining < q.limit
      return {
        variant: low ? 'warning' : 'default',
        dismissible: false,
        title: `${q.remaining} of ${q.limit} free messages left today`,
        ...(hasWindow ? { description: `Resets in ${formatResetIn(q.resetAtMs)}.` } : {}),
      }
    },
  },
  // 15. Connectors unavailable with this model — the chat has connectors
  //     on and the model can't use them. Said once, dismissible; the + menu
  //     and the paused chips carry it after that. Every other connector
  //     state is said where it applies (the + menu, the thread), not here.
  // Literal-flag gated, so a build without connectors carries none of it.
  ...(import.meta.env.VITE_ZS_CONNECTORS === '1'
    ? ([
        {
          id: (i: ComposerNoticeInput) =>
            `connector-model-unavailable:${i.connectorsUnavailableKey}`,
          testId: 'connector-model-unavailable',
          when: (i: ComposerNoticeInput) => i.connectorsUnavailableKey !== null,
          dismiss: (i: ComposerNoticeInput) => i.onDismissConnectorsUnavailable(),
          build: (i: ComposerNoticeInput) => ({
            variant: 'default' as const,
            dismissible: true,
            title: "Connectors aren't available with this model.",
            action: { label: 'Switch model', onClick: i.onSwitchModel },
          }),
        },
      ] satisfies NoticeDef[])
    : []),
]

export interface ComposerNoticeResult {
  /** The notice to render in the channel, or null when none is active. */
  notice: PeekingCardNotice | null
  /** Dismiss handler for the channel: clears whatever the active notice maps to. */
  dismiss: (id: string) => void
}

export function useComposerNotice(input: ComposerNoticeInput): ComposerNoticeResult {
  return useMemo<ComposerNoticeResult>(() => {
    const def = NOTICES.find((d) => d.when(input)) ?? null
    if (!def) return { notice: null, dismiss: () => {} }
    const id = typeof def.id === 'function' ? def.id(input) : def.id
    const notice: PeekingCardNotice = { id, testId: def.testId, ...def.build(input) }
    const dismiss = () => def.dismiss?.(input)
    return { notice, dismiss }
    // `input` is a fresh object each render, but its fields are the real deps;
    // the resolver is cheap and the channel only reacts to notice.id changes.
  }, [input])
}
