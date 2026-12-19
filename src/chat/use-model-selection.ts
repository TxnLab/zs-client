import { useCallback, useEffect, useRef, useState } from 'react'
import { useSelector } from 'react-redux'
import {
  pickColdStartDefault,
  rowServesWireId,
  useAutoMode,
  useOperatorCatalog,
  useSelectedModel,
  useSetSelectedModel,
  useUniqueModels,
} from '../operators/catalog'
import {
  REQUIRE_TEE_SETTING_LABEL,
  ROUTING_SETTINGS_LABEL,
  useRequireTee,
} from '../operators/routing-prefs'
import { isRowSignerUnderfunded } from '../operators/selection-adapter'
import { recordJournalEvent } from '../diagnostics/journal'
import { useOnboarding } from '../onboarding/onboarding-context'
import { getMaxImagesPerRequest } from '../stream/image-tool-budget'
import { useAffordability } from './model-affordability'
import {
  selectLastAssistantModelForCurrentConversation,
  type ChatMessage,
} from '../state/conversation/slice'
import type { ModelPickerHandle } from './model-picker'

export interface UseModelSelectionParams {
  currentConversationId: string | null
}

/**
 * Picker selection — drives the Send gate, the cfgLabel display, and
 * the stale-pair recovery banner.
 * Owns per-conversation continuity sync, stale-pair recovery (banner +
 * auto-open via the returned `dropdownRef`), and the cold-start
 * auto-pick flow.
 */
export function useModelSelection({ currentConversationId }: UseModelSelectionParams) {
  const sel = useSelectedModel()
  const autoMode = useAutoMode()
  const setSel = useSetSelectedModel()
  const uniqueModels = useUniqueModels()
  // The global half of the attestation constraint (`sel.selectedRequireTee` is
  // the per-selection half). Read as a hook so a flip in Settings re-runs the
  // recovery effect rather than waiting on the next catalog heartbeat.
  const globalRequireTee = useRequireTee()
  const { rows: catalogRowsForModality, isProbingOperators } = useOperatorCatalog()
  const dropdownRef = useRef<ModelPickerHandle | null>(null)

  // Whether the streaming assistant message dispatches against an
  // image-output model. Read from the message's `model` attribution
  // (the actually-dispatched binding) rather than `sel.modelInfo` (the
  // user's persisted next-turn-default) — auto mode can
  // dispatch against a different model than the persisted pair, and
  // the skeleton must follow the dispatch, not the picker's pre-load.
  // Returns false for legacy messages with `model: null` and for any
  // message whose attribution doesn't resolve in the current catalog.
  const messageProducesImageOutput = useCallback(
    (model: ChatMessage['model']): boolean => {
      if (!model) return false
      const op = catalogRowsForModality.find((r) => r.operator.id === model.operatorId)
      const info = op?.modelInfos.get(model.modelId)
      return (info?.outputModalities ?? []).some((m) => m.toLowerCase() === 'image')
    },
    [catalogRowsForModality],
  )
  const selectionReady = sel.operator !== null && sel.selectedModelId !== null && !sel.isStale
  // Track the modelId that triggered the stale banner rather than just
  // the displayed copy, so the auto-clear effect below can match it
  // against the unique-models flat list as new probe results land. The
  // reason distinguishes ordinary catalog churn from the "only favorites"
  // restriction so the copy is accurate (and actionable: it names the knob).
  const [staleBannerModelId, setStaleBannerModelId] = useState<string | null>(null)
  // The two require-tee arms are split by WHICH CONSTRAINT the user can act on,
  // not by anything `useSelectedModel` reports: it raises one `'require-tee'`
  // reason for both sources, and the remedies are in different places — the
  // global toggle lives in Settings, the per-selection pin is undone by picking
  // the model's unbadged picker row. Collapsing them sends half the users to a
  // switch that is already off.
  const [staleBannerReason, setStaleBannerReason] = useState<
    'churn' | 'favorites' | 'signer-underfunded' | 'require-tee-setting' | 'require-tee-pin'
  >('churn')
  const staleBanner =
    staleBannerModelId === null
      ? null
      : staleBannerReason === 'favorites'
        ? `No favorited operator currently serves model ${staleBannerModelId}. ` +
          'Pick another model, or turn off "Only use favorites" in Settings → Model Routing.'
        : staleBannerReason === 'signer-underfunded'
          ? // Temporary, and the operator's to fix: "no longer available" would
            // read as the model being gone for good.
            `The node serving model ${staleBannerModelId} is temporarily short of the ALGO ` +
            'it needs to pay network fees. Pick another model, or try again later.'
          : staleBannerReason === 'require-tee-setting'
            ? `No attested node currently serves model ${staleBannerModelId}. Pick another ` +
              `model, or turn off "${REQUIRE_TEE_SETTING_LABEL}" in Settings → ${ROUTING_SETTINGS_LABEL}.`
            : staleBannerReason === 'require-tee-pin'
              ? // Names the row, because that is the gesture that undoes it — and
                // says the hardware is gone rather than the model, which is what
                // the generic copy below would wrongly claim.
                `You pinned model ${staleBannerModelId} to attested nodes, and none is ` +
                'attested right now. Pick this model’s unbadged row to use it on any ' +
                'node, or pick another model.'
              : `Your previous selection (model ${staleBannerModelId}) is no longer available. Pick another.`
  // Cold-start auto-pick guard: ensure the effect fires once per
  // warm-session both-null transition. Reset whenever warm-session
  // re-enters the both-null state (session-clear, sign-out + sign-in)
  // so the next mount can pick again.
  const coldStartPickedRef = useRef(false)

  // Per-conversation continuity: when the current conversation
  // changes (initial hydration, sidebar switch, post-clear refresh),
  // sync the warm-session next-turn-default to the conversation's
  // most-recent assistant-turn model attribution. This is
  // the migration path away from strict per-turn-only binding ("the migration
  // is a render-side default change
  // (pre-load the dropdown from the most-recent assistant message in
  // this conversation rather than the warm-session record), not a
  // schema change"). Fires only on currentConversationId transitions
  // — an explicit user pick mid-conversation isn't fought back by
  // this sync.
  const lastAssistantModel = useSelector(selectLastAssistantModelForCurrentConversation)
  const lastSyncedConvIdRef = useRef<string | null>(null)
  useEffect(() => {
    // Skip until the catalog has actually resolved — writing a stale
    // pair to warm-session before the catalog can prove it valid
    // would just trip the stale-recovery flow on the next render.
    if (!sel.hasResolvedOnce) return
    if (currentConversationId === null) return
    if (lastSyncedConvIdRef.current === currentConversationId) return
    if (lastAssistantModel === null) {
      lastSyncedConvIdRef.current = currentConversationId
      return
    }
    if (
      sel.selectedOperatorId === lastAssistantModel.operatorId &&
      sel.selectedModelId === lastAssistantModel.modelId
    ) {
      lastSyncedConvIdRef.current = currentConversationId
      return
    }
    // Only preload the conversation's historical model if it still
    // resolves in the live catalog. Operators/nodes churn, so an old
    // chat can name a model whose operator is no longer served; writing
    // that dead pair here is exactly what `useSelectedModel` flags as
    // stale, which trips the stale-pair recovery effect below (clear +
    // auto-open the picker) on every open. When the model is gone, leave
    // the user's current valid selection intact — they're reading
    // history, not dispatching a turn. A node whose signer is known to be
    // below the funding floor counts as gone for the same reason: the
    // funding arm would flag the written pair stale and the recovery would
    // clear it, taking the user's current selection with it.
    const available = catalogRowsForModality.some(
      (r) =>
        r.operator.id === lastAssistantModel.operatorId &&
        r.modelInfos.has(lastAssistantModel.modelId) &&
        !isRowSignerUnderfunded(r),
    )
    if (!available) {
      // A sibling operator's probe may still be in flight and about to
      // advertise this model. Only give up (and mark this conversation
      // synced) once probing has finished — mirrors the timing of the
      // stale verdict in `useSelectedModel`. While probing, leave the
      // ref unset so this effect re-runs as probe results land.
      if (isProbingOperators) return
      lastSyncedConvIdRef.current = currentConversationId
      return
    }
    lastSyncedConvIdRef.current = currentConversationId
    void setSel({
      operatorId: lastAssistantModel.operatorId,
      modelId: lastAssistantModel.modelId,
      // THE ONE WRITER HERE THAT CHANGES THE MODEL, so it is the one that must
      // state the attestation posture instead of inheriting it. A pin belongs to
      // a particular model's badged row; `updateSelectedModel` preserves it on an
      // omitted argument (right for the cold-start pick and the stale re-point,
      // which keep the model), so omitting it here carries a pin from the model
      // the user badged onto whatever model this conversation last used. That
      // model is usually unattested, which makes the selection stale, clears it,
      // and raises a banner naming a model the user never pinned — taking their
      // real selection with it. Keyed on the model id rather than written
      // unconditionally, so reopening a conversation that used the SAME model
      // under a different operator keeps the pin.
      requireTee: lastAssistantModel.modelId === sel.selectedModelId ? undefined : false,
    })
  }, [
    currentConversationId,
    lastAssistantModel,
    sel.hasResolvedOnce,
    sel.selectedOperatorId,
    sel.selectedModelId,
    catalogRowsForModality,
    isProbingOperators,
    setSel,
  ])

  // Genuinely-empty catalog: all probes settled with no routable models.
  // Mirrors the picker's own `catalogEmpty` gate. When the whole network is
  // empty there is nothing to pick, so the picker's empty-state message
  // ("No operators available") carries the entire story — the stale banner and
  // the auto-open would just pile a redundant, un-actionable nag on top of it.
  const catalogEmpty =
    uniqueModels.hasResolvedOnce &&
    !uniqueModels.isProbingOperators &&
    uniqueModels.rows.length === 0

  // Can the user actually act on a picker the app opens for them right now?
  // Two ways they can't:
  //   - the onboarding modal is expanded and owns the screen. Stacking the
  //     Models dialog on top of "Fund your account" obstructs the flow the user
  //     is mid-way through, and the pick isn't useful until they're funded.
  //   - nothing in the list is affordable, so every row renders locked. Asking
  //     for a choice already ruled out is a dead end — the deposit CTA is what
  //     they need, and the composer notice already offers it.
  // `isAffordable` fails open while the balance is unknown, so the load window
  // never counts as blocked; and free rows at $0 keep the picker actionable, so
  // this only fires when the list really has nothing to offer.
  const { expanded: onboardingExpanded } = useOnboarding()
  const afford = useAffordability()
  // Kept as a reason rather than a boolean so the diagnostics event below can
  // name WHICH blocker deferred an auto-open, not just that one did.
  const autoOpenBlockedBy: 'onboarding' | 'unaffordable' | null = onboardingExpanded
    ? 'onboarding'
    : uniqueModels.rows.length > 0 &&
        !uniqueModels.rows.some((r) =>
          afford.isAffordable(r.defaultModelInfo, r.defaultBuiltinTools),
        )
      ? 'unaffordable'
      : null
  const autoOpenBlocked = autoOpenBlockedBy !== null

  // One re-point attempt per stale model id (see the effect below). Cleared
  // whenever a valid selection is in hand, so a later, genuinely-new staleness
  // of the same model gets its own attempt.
  const repointedForRef = useRef<string | null>(null)
  // The model id an auto-open is owed for but couldn't be delivered yet
  // (deferred, not dropped — see the release effect below), and the last id we
  // did open for. The latter keeps a persistent stale condition from reopening
  // the dialog on every cycle: the cold-start auto-pick resets its own guard
  // whenever the pair is non-null, so clear → re-pick → re-stale would otherwise
  // nag repeatedly with no way for the user to dismiss it.
  const pendingAutoOpenRef = useRef<string | null>(null)
  const lastAutoOpenedForRef = useRef<string | null>(null)
  // Dedup key for the diagnostics event, so a re-running effect doesn't flood
  // the journal with the same verdict.
  const lastJournaledRef = useRef<string | null>(null)
  useEffect(() => {
    if (!selectionReady) return
    repointedForRef.current = null
    pendingAutoOpenRef.current = null
    lastAutoOpenedForRef.current = null
    lastJournaledRef.current = null
  }, [selectionReady])

  // Stale-pair recovery (failure-mode (d)): drop both warm-session
  // fields, raise the banner inside the dropdown, auto-open it.
  // Already-completed assistant turns retain their own message.model
  // attribution; only the next-turn default clears.
  //
  // But FIRST try to keep the user's MODEL by re-pointing its OPERATOR.
  // `useSelectedModel` decides staleness against the persisted operator's rows
  // alone, by exact wire id; the picker's list is cross-operator and
  // merged-spelling-aware. So the ordinary churn case — one operator dropped the
  // model while others still serve it, or "only favorites" excluded the bound one
  // — reads as stale even though the model is sitting right there in the
  // dropdown. Clearing and nagging then throws away a selection that never needed
  // to change, destroys the manual-override fallback auto-mode dispatch falls
  // back to (`startAssistantTurn` in state/conversation/listeners.ts), and asks
  // the user to re-pick the very model the dialog is listing. Re-point instead:
  // silent, no banner, no auto-open. The post-hoc un-banner effect below stays as
  // the backstop for a model that reappears only after the banner has fired.
  useEffect(() => {
    if (!(sel.isStale && sel.selectedModelId !== null)) return
    const staleModelId = sel.selectedModelId
    // One breadcrumb per verdict, naming WHICH arm of `useSelectedModel` called
    // the selection stale and what this path then did about it. A spurious
    // auto-open reaches us as a screenshot; without this the investigation
    // restarts from scratch every time (it did once already). Visible under
    // "Model selection" in /debug.
    const journal = (disposition: string, extra: Record<string, unknown> = {}) => {
      const sig = `${staleModelId}|${disposition}`
      if (lastJournaledRef.current === sig) return
      lastJournaledRef.current = sig
      recordJournalEvent({
        category: 'selection',
        type: 'selection:stale-recovery',
        conversationId: currentConversationId,
        payload: {
          modelId: staleModelId,
          // Stringified: operator ids are bigints, and the journal is exported
          // as JSON for a bug report.
          operatorId: sel.selectedOperatorId === null ? null : String(sel.selectedOperatorId),
          reason: sel.staleReason ?? 'unknown',
          autoMode,
          catalogRows: uniqueModels.rows.length,
          disposition,
          ...extra,
        },
      })
    }
    // rowServesWireId, not `r.modelId === …`: a merged row spans several
    // spellings and the persisted selection may name any of them. `rows` already
    // has the favorites / staging / unify constraints applied, so a hit is
    // favorites-correct by construction — which is what makes this arm correct
    // for the 'favorites' stale reason too, not just ordinary churn.
    // Under an attestation constraint the survivor must come from the ATTESTED
    // list. Re-pointing a pinned selection into the unrestricted rows writes a
    // pair that `useSelectedModel`'s require-tee arm calls stale on the very next
    // render — and it burns the one-shot `repointedForRef` guard doing it, so the
    // user lands on the banner anyway, one wasted rewrite later.
    const survivorPool =
      sel.selectedRequireTee || globalRequireTee ? uniqueModels.attestedRows : uniqueModels.rows
    const survivor = survivorPool.find((r) => rowServesWireId(r, staleModelId))
    // Once per stale model id. The re-point should resolve the staleness (a row's
    // `defaultOperator` serves its `modelId` by construction), but if it doesn't,
    // the next pass falls through to the clear-and-banner path below rather than
    // rewriting the same pair forever.
    if (survivor && repointedForRef.current !== staleModelId) {
      repointedForRef.current = staleModelId
      // The same atomic pair the picker's own `onPick` commits. `autoMode` is
      // omitted so the write preserves the current posture (see idb.ts
      // `setSelectedModel`) — a re-point must not knock the user out of Auto.
      void setSel({ operatorId: survivor.defaultOperator.id, modelId: survivor.modelId })
      journal('repointed', {
        toOperatorId: String(survivor.defaultOperator.id),
        toModelId: survivor.modelId,
      })
      return
    }
    // Always drop the dead warm-session pair so the composer pill / picker
    // label reflect reality (an empty catalog then reads "No models available"
    // rather than the vanished model id).
    void setSel({ operatorId: null, modelId: null })
    // Empty catalog: skip the banner and the auto-open (see catalogEmpty note).
    if (catalogEmpty) {
      journal('suppressed-catalog-empty')
      return
    }
    // Auto mode: the pinned pair is NOT what dispatches — the router resolves a
    // route per prompt and `startAssistantTurn` only falls back to the pair when
    // `resolveRoute` returns null for a text route. A stale fallback is worth
    // clearing (the cold-start auto-pick will seed a fresh one), but it is not a
    // decision to interrupt the user for, and the banner's "Pick another" is
    // false: they have not picked anything. Clear and stay quiet. Auto is an
    // orthogonal flag on the warm record, not the absence of a pair, so without
    // this guard an Auto user gets the full nag on ordinary catalog churn.
    if (autoMode) {
      journal('suppressed-auto-mode')
      return
    }
    setStaleBannerModelId(staleModelId)
    setStaleBannerReason(
      sel.staleReason === 'favorites' || sel.staleReason === 'signer-underfunded'
        ? sel.staleReason
        : sel.staleReason === 'require-tee'
          ? // Preference first when both hold: turning it off is the change that
            // widens the whole list, and the pin is moot while it is on.
            globalRequireTee
            ? 'require-tee-setting'
            : 'require-tee-pin'
          : 'churn',
    )
    // Defer, don't drop: the banner is raised either way, and the release effect
    // below opens the dialog once the user can act on it. `autoOpenBlocked` is
    // deliberately NOT a dep here — the release effect owns that transition, so
    // adding it would just re-run this whole body to reach the same place.
    if (autoOpenBlocked) {
      pendingAutoOpenRef.current = staleModelId
      journal('deferred', { blockedBy: autoOpenBlockedBy })
      return
    }
    if (lastAutoOpenedForRef.current === staleModelId) {
      journal('already-opened')
      return
    }
    lastAutoOpenedForRef.current = staleModelId
    dropdownRef.current?.open()
    journal('opened')
    // `sel.selectedOperatorId` is a dep even though the body never reads it: a
    // re-point that changes ONLY the operator moves no other dep, so without it
    // a re-point that fails to clear the staleness would leave the selection
    // stale forever with no banner and no recovery — the effect would simply
    // never run again.
  }, [
    autoMode,
    catalogEmpty,
    sel.isStale,
    sel.selectedOperatorId,
    sel.selectedModelId,
    sel.selectedRequireTee,
    sel.staleReason,
    setSel,
    // `uniqueModels.rows` stands for BOTH lists, and deliberately: they come from
    // one memo in `useUniqueModels`, so neither can move without the other. Adding
    // `attestedRows` as a second dep buys nothing and costs correctness — this
    // effect calls `setSel`, so any dep whose identity is not stable across a
    // no-op render makes it re-fire forever. (It did: a test double returning a
    // fresh `[]` each call looped this until the worker ran out of heap.)
    uniqueModels.rows,
    globalRequireTee,
  ])
  // Release a deferred auto-open once the blocker clears — onboarding collapsed,
  // or funds landed and the list has something affordable in it. Gated on the
  // banner still standing: if the model reappeared in the meantime the un-banner
  // effect below drops it, and there is nothing left to open the dialog for.
  useEffect(() => {
    if (autoOpenBlocked) return
    const owed = pendingAutoOpenRef.current
    if (owed === null || owed !== staleBannerModelId) return
    pendingAutoOpenRef.current = null
    if (lastAutoOpenedForRef.current === owed) return
    lastAutoOpenedForRef.current = owed
    dropdownRef.current?.open()
    recordJournalEvent({
      category: 'selection',
      type: 'selection:stale-recovery',
      conversationId: currentConversationId,
      payload: { modelId: owed, disposition: 'released' },
    })
  }, [autoOpenBlocked, staleBannerModelId, currentConversationId])

  // Clear the banner the moment the user commits a fresh pick.
  useEffect(() => {
    if (selectionReady) setStaleBannerModelId(null)
  }, [selectionReady])
  // Auto-clear the banner when the named model reappears in the picker's
  // unique-models list. `useSelectedModel` decides isStale against the
  // *persisted-operator* row only, but the dropdown's flat list is
  // populated by every operator; a late probe response from the bound
  // operator or another operator declaring the same modelId can make
  // the model show up after the banner has already fired. Once visible
  // in the list, the "no longer available" copy is misleading.
  useEffect(() => {
    if (staleBannerModelId === null) return
    // rowServesWireId, not `r.modelId === …`: the stale id may be a spelling
    // that now lives inside a merged row under a different provider.
    if (uniqueModels.rows.some((r) => rowServesWireId(r, staleBannerModelId))) {
      setStaleBannerModelId(null)
    }
  }, [staleBannerModelId, uniqueModels.rows])

  // Cold-start auto-pick:
  // when warm-session is both-null and the catalog has at least one
  // unique-models row, silently commit the deterministic-default
  // `(operatorId, modelId)` pair and write it through to warm-session.
  // The picker dialog no longer auto-opens on cold-start; the user can
  // submit their first prompt without any intervening picker
  // interaction. Mid-conversation invalidation is
  // unchanged — that flow lives in its own effect above. Fires at most
  // once per warm-session both-null transition; the ref resets when
  // both fields go null again (session-clear / sign-out + sign-in).
  useEffect(() => {
    const bothNull = sel.selectedOperatorId === null && sel.selectedModelId === null
    if (!bothNull) {
      coldStartPickedRef.current = false
      return
    }
    if (!sel.hasResolvedOnce) return
    if (coldStartPickedRef.current) return
    // Cross-model preference: with image tools on, auto-pick an image-tool-
    // capable model over a cheaper text-only one. Read non-reactively at pick
    // time — cold-start fires once per both-null transition (ref-guarded), so
    // the budget at that moment is the right input.
    const pick = pickColdStartDefault(uniqueModels.rows, getMaxImagesPerRequest() > 0)
    if (pick === null) return
    coldStartPickedRef.current = true
    void setSel({
      operatorId: pick.defaultOperator.id,
      modelId: pick.modelId,
    })
  }, [sel.hasResolvedOnce, sel.selectedOperatorId, sel.selectedModelId, uniqueModels.rows, setSel])

  return {
    sel,
    autoMode,
    setSel,
    uniqueModels,
    selectionReady,
    staleBanner,
    dropdownRef,
    messageProducesImageOutput,
  }
}
