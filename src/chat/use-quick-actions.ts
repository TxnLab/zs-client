import { useCallback, useState, type RefObject } from 'react'
import type { useSelectedModel, useSetSelectedModel } from '../operators/catalog'
import type { AttachmentInput } from '../state/conversation/actions'
import {
  quickActionMatchesModel,
  SURPRISE_PROMPTS,
  type QuickAction,
  type QuickActionId,
} from './quick-actions'

export interface UseQuickActionsParams {
  setDraft: (draft: string) => void
  composerRef: RefObject<HTMLTextAreaElement | null>
  fileInputRef: RefObject<HTMLInputElement | null>
  autoMode: boolean
  sel: ReturnType<typeof useSelectedModel>
  setSel: ReturnType<typeof useSetSelectedModel>
  selectionReady: boolean
  isStreaming: boolean
  compactionInProgress: boolean
  contextLimitReached: boolean
  editNeedsSeed: boolean
  dispatchSubmit: (content: string, attachments: AttachmentInput[]) => void
}

/**
 * Empty-state quick actions: the selected-pill highlight, the Ideas
 * popover open/preview state, and the composer-seeding / one-press
 * submit handlers. Lives outside `useComposerDraft` because
 * `applyQuickAction` needs the fully-wired `dispatchSubmit` (which in
 * turn needs the composer hook's own clear callbacks plus the context
 * gate) — bundling them would be a dependency cycle.
 */
export function useQuickActions({
  setDraft,
  composerRef,
  fileInputRef,
  autoMode,
  sel,
  setSel,
  selectionReady,
  isStreaming,
  compactionInProgress,
  contextLimitReached,
  editNeedsSeed,
  dispatchSubmit,
}: UseQuickActionsParams) {
  const [activeAction, setActiveAction] = useState<QuickActionId | null>(null)
  const [ideasOpen, setIdeasOpen] = useState(false)
  // Hovering/focusing an Ideas entry previews its full prompt in the composer
  // placeholder, so the short menu label can stay terse while the user still
  // sees the detailed sentence it will drop in. Cleared on leave/close.
  const [ideaPreview, setIdeaPreview] = useState<string | null>(null)

  // Seed the composer for a chosen modality, then reconcile the model: if the
  // user is on a manual model that doesn't match, fall back to Auto (preserving
  // the pair as the one-click override, exactly like the picker's Auto row) so
  // the router can route the seeded prompt. Caret lands at the end so the user
  // can keep typing.
  const fillComposerForAction = useCallback(
    (id: QuickActionId, text: string) => {
      setDraft(text)
      setActiveAction(id)
      if (!autoMode && !quickActionMatchesModel(id, sel.modelInfo)) {
        void setSel({
          operatorId: sel.selectedOperatorId,
          modelId: sel.selectedModelId,
          autoMode: true,
        })
      }
      requestAnimationFrame(() => {
        const el = composerRef.current
        if (!el) return
        el.focus()
        const end = el.value.length
        el.setSelectionRange(end, end)
      })
    },
    [
      autoMode,
      sel.modelInfo,
      sel.selectedOperatorId,
      sel.selectedModelId,
      setSel,
      setDraft,
      composerRef,
    ],
  )

  const applyQuickAction = useCallback(
    (action: QuickAction) => {
      switch (action.id) {
        case 'image-gen':
          fillComposerForAction('image-gen', 'Generate an image of ')
          break
        case 'image-edit':
          fillComposerForAction('image-edit', 'Edit the attached image: ')
          // An edit needs a seed image, so jump straight to picking one. Fired
          // synchronously within the click handler to keep the user-activation
          // that lets the file dialog open; if the user cancels, the seeded
          // prompt + the existing "attach an image to edit" affordance remain.
          fileInputRef.current?.click()
          break
        case 'surprise': {
          const prompt = SURPRISE_PROMPTS[Math.floor(Math.random() * SURPRISE_PROMPTS.length)]
          // One-press submit, but only when the model is ready to send the text
          // prompt as-is: a matching/Auto selection that's resolved and idle. A
          // needed model switch or an unresolved selection falls back to filling
          // the composer (which also performs the Auto switch) so the user can
          // review and send.
          const needsModelSwitch = !autoMode && !quickActionMatchesModel('surprise', sel.modelInfo)
          const readyToSubmit =
            !needsModelSwitch &&
            selectionReady &&
            !isStreaming &&
            !compactionInProgress &&
            !contextLimitReached &&
            !editNeedsSeed
          if (readyToSubmit) {
            setActiveAction('surprise')
            dispatchSubmit(prompt, [])
          } else {
            fillComposerForAction('surprise', prompt)
          }
          break
        }
        case 'ideas':
          // Opened via its Popover; the prompt entries call fillComposerForAction.
          break
      }
    },
    [
      autoMode,
      sel.modelInfo,
      selectionReady,
      isStreaming,
      compactionInProgress,
      contextLimitReached,
      editNeedsSeed,
      fillComposerForAction,
      dispatchSubmit,
      fileInputRef,
    ],
  )

  return {
    activeAction,
    setActiveAction,
    ideasOpen,
    setIdeasOpen,
    ideaPreview,
    setIdeaPreview,
    fillComposerForAction,
    applyQuickAction,
  }
}
