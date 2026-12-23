// Narrow composer used inside the image lightbox when the user clicks
// Edit. Locked to image-edit modality: no model picker, no attachment
// input, no mode preview. The seed image is the lightbox's currently
// displayed image; the binding is picked deterministically at submit
// time (see `lightbox-edit-binding.ts`). The dispatch path skips the
// auto-mode classifier and the persisted (operator, model) pair.

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import { Wand2, X } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { isCoarsePointer } from '@/lib/is-coarse-pointer'

import {
  imageEditFromLightboxRequested,
  selectStreamingMessageIdByConversation,
  selectCurrentConversationId,
} from '../state/conversation/slice'
import type { ImageMime } from '../state/conversation/response-item'
import { useSelectedModel, useUniqueModels } from '../operators/catalog'
import type { AppDispatch, RootState } from '../state/store'
import { pickEditBinding } from './lightbox-edit-binding'

interface Props {
  imageId: string
  dataUrl: string
  mime: ImageMime
  onCancel: () => void
  onSubmitted: () => void
}

export function LightboxEditComposer({ imageId, dataUrl, mime, onCancel, onSubmitted }: Props) {
  const [prompt, setPrompt] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const dispatch = useDispatch<AppDispatch>()
  const selected = useSelectedModel()
  // Both views: this path dispatches its binding with no failover and so no
  // strict attestation gate, which makes the attested view the pool it must pick
  // from whenever a constraint is in force. See `pickEditBinding`.
  const { rows: uniqueRows, attestedRows } = useUniqueModels()
  const currentConversationId = useSelector(selectCurrentConversationId)
  const isStreaming = useSelector((s: RootState) =>
    currentConversationId
      ? selectStreamingMessageIdByConversation(s, currentConversationId) !== null
      : false,
  )

  useEffect(() => {
    textareaRef.current?.focus()
  }, [])

  const trimmed = prompt.trim()
  const canSend = trimmed.length > 0 && !isStreaming && currentConversationId !== null

  const submit = useCallback(() => {
    if (!canSend || currentConversationId === null) return
    const binding = pickEditBinding({ selected, rows: uniqueRows, attestedRows })
    if (!binding) return
    // Close the lightbox first, then dispatch on the next frame. If we
    // dispatch + close in the same tick, the new user message lands in
    // the same React commit as the Dialog's unmount — Radix's
    // close-cleanup (FocusScope return + react-remove-scroll teardown)
    // races the chat-view's scroll effect, and the new-submit anchor
    // (latest user message → top of viewport) doesn't take. Deferring
    // the dispatch lets the chat-view's scroll effect run against a
    // settled DOM, matching the in-thread composer's submit-and-anchor
    // behavior.
    onSubmitted()
    requestAnimationFrame(() => {
      dispatch(
        imageEditFromLightboxRequested({
          prompt: trimmed,
          conversationId: currentConversationId,
          seed: { id: imageId, dataUrl, mime },
          binding,
        }),
      )
    })
  }, [
    canSend,
    currentConversationId,
    dataUrl,
    dispatch,
    imageId,
    mime,
    onSubmitted,
    selected,
    trimmed,
    uniqueRows,
  ])

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onCancel()
        return
      }
      // Coarse primary pointer = soft keyboard: Enter inserts a newline and
      // submission is button-only. See src/lib/is-coarse-pointer.ts.
      if (e.key === 'Enter' && !e.shiftKey && !isCoarsePointer()) {
        e.preventDefault()
        submit()
      }
    },
    [onCancel, submit],
  )

  // Inner row uses `items-end` so the action buttons (cancel + submit)
  // stick to the bottom of the pill alongside the last line of text when
  // the textarea grows to multiple lines. With a single-line prompt all
  // three children are the same height, so items-end visually centers
  // everything together. Cancel is styled as a secondary (subtle) twin
  // of the primary submit button so the layout reads as a balanced pair
  // rather than a competing CTA.
  return (
    <div
      data-testid="lightbox-edit-composer"
      className="pointer-events-auto flex w-full max-w-xl items-end gap-2 rounded-3xl bg-background/80 p-2 shadow-2xl ring-1 ring-foreground/25 backdrop-blur-sm"
    >
      <Textarea
        ref={textareaRef}
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Describe what to change…"
        aria-label="Image edit prompt"
        data-testid="lightbox-edit-input"
        className="max-h-24 min-h-9 flex-1 resize-none overflow-y-auto border-0 bg-transparent px-3 py-2 shadow-none ring-0 focus-visible:border-0 focus-visible:ring-0"
        rows={1}
      />
      <div className="flex items-end gap-1">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={onCancel}
          aria-label="Cancel edit"
          data-testid="lightbox-edit-cancel"
          className="size-9 shrink-0 rounded-full"
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
        <Button
          type="button"
          size="icon"
          onClick={submit}
          disabled={!canSend}
          aria-label="Edit image"
          title="Edit image"
          data-testid="lightbox-edit-submit"
          className="size-9 shrink-0 rounded-full"
        >
          <Wand2 className="size-4" aria-hidden="true" />
        </Button>
      </div>
    </div>
  )
}
