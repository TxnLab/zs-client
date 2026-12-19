import { useEffect, useRef, useState } from 'react'
import { useDispatch, useSelector } from 'react-redux'

import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'

import type { AppDispatch } from '../state/store'
import { conversationSystemPromptSet, selectCurrentConversation } from '../state/conversation/slice'
import { loadGlobalUserPrompt } from '../state/user-prompt/store'

const GENERIC_PLACEHOLDER = 'Set a system prompt for just this chat…'

// Composer popover control for the PER-CONVERSATION system-prompt override.
// When set, it
// REPLACES the profile-global prompt for this conversation only (never
// concatenates); clearing it falls back to the global. The global prompt itself
// is edited in Settings → Text, so this control is deliberately override-only —
// its empty state reads as "use the global".
//
// Two modes:
//   - Existing conversation: reads/writes the stored override on the
//     conversation priv blob via `conversationSystemPromptSet` (the
//     `systemPrompt` field), persisted immediately.
//   - Brand-new chat (`pending` provided, no conversation exists yet): a
//     controlled draft owned by the composer; the value is seeded onto the
//     conversation at creation on first send (see `submitUserMessage`).
export function ConversationSystemPromptControl({
  pending,
}: {
  pending?: { value: string; onChange: (value: string) => void }
}) {
  const dispatch = useDispatch<AppDispatch>()
  const conv = useSelector(selectCurrentConversation)
  const conversationId = conv?.id ?? null
  const storedOverride = conv?.systemPrompt ?? ''

  // For an existing conversation we keep a local draft (committed on blur) so
  // typing doesn't dispatch/persist on every keystroke; for a new chat the
  // composer owns the value via `pending`.
  const [localDraft, setLocalDraft] = useState(storedOverride)
  const seededFor = useRef<string | null>(conversationId)
  useEffect(() => {
    if (seededFor.current !== conversationId) {
      seededFor.current = conversationId
      setLocalDraft(storedOverride)
    }
  }, [conversationId, storedOverride])

  // Whether a profile-global prompt exists, so the description can say what an
  // empty override actually inherits. Loaded from the encrypted store on mount
  // (the popover remounts each open, so this reflects the current global).
  const [hasGlobal, setHasGlobal] = useState(false)
  useEffect(() => {
    let cancelled = false
    void loadGlobalUserPrompt().then((value) => {
      if (!cancelled) setHasGlobal(value.trim().length > 0)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const isPending = pending !== undefined
  const value = isPending ? pending.value : localDraft
  const hasOverride = value.trim().length > 0

  // Stateful, one-line explainer — honest about what's happening right now
  // without echoing the whole global prompt into the field.
  const description = hasOverride
    ? hasGlobal
      ? 'Replacing your global system prompt for this chat.'
      : 'Applies to this chat only.'
    : hasGlobal
      ? 'Using your global system prompt.'
      : 'Applies to this chat only.'

  const onChange = (next: string) => {
    if (isPending) pending.onChange(next)
    else setLocalDraft(next)
  }
  const commit = () => {
    if (isPending) return // applied at conversation creation on send
    if (localDraft === storedOverride || conversationId === null) return
    dispatch(conversationSystemPromptSet({ id: conversationId, systemPrompt: localDraft }))
  }
  const clear = () => {
    onChange('')
    if (!isPending && conversationId !== null && storedOverride !== '') {
      dispatch(conversationSystemPromptSet({ id: conversationId, systemPrompt: '' }))
    }
  }

  return (
    <section className="flex flex-col gap-2" data-testid="composer-system-prompt-control">
      <div className="flex min-h-7 items-center justify-between gap-2">
        <span className="text-sm font-medium text-foreground">System prompt</span>
        {hasOverride ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={clear}
            data-testid="composer-system-prompt-clear"
            className="-mr-1 h-auto px-1.5 py-0.5 text-muted-foreground hover:text-foreground"
          >
            Use global
          </Button>
        ) : null}
      </div>
      <Textarea
        data-testid="composer-system-prompt-input"
        className="min-h-20 text-sm"
        placeholder={GENERIC_PLACEHOLDER}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={commit}
      />
      <span className="text-[12px] leading-normal text-muted-foreground">{description}</span>
    </section>
  )
}
