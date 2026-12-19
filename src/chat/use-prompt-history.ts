import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'

// Terminal-style prompt-history cycling for the chat composer. Recall
// only starts from an empty composer: Up loads the previous user prompt.
// Once cycling, either arrow keeps cycling while the caret is still
// resting untouched at the boundary a load placed it at (so reversing
// direction — or cycling past adjacent identical prompts — never wastes
// a keypress). Once the user moves the caret into a recalled multi-line
// prompt, Up on the first line walks further back and Down on the last
// line walks forward, restoring an empty composer past the newest entry.
// Editing a recalled prompt detaches history, so up/down become plain
// caret movement and typed work is never overwritten. Cycle state is
// scoped to a `resetKey` (the active conversation id) so switching chats
// starts clean. Caret is placed after a programmatic load so consecutive
// presses keep cycling in the same direction without manual repositioning.
export interface UsePromptHistoryOptions {
  userPrompts: readonly string[]
  draft: string
  setDraft: (next: string) => void
  textareaRef: RefObject<HTMLTextAreaElement | null>
  resetKey: string | null
}

export interface UsePromptHistoryResult {
  handleArrowKey: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean
  resetCycle: () => void
}

type CaretTarget = 'start' | 'end'

function isOnFirstLine(value: string, caret: number): boolean {
  return !value.slice(0, caret).includes('\n')
}

function isOnLastLine(value: string, caret: number): boolean {
  return !value.slice(caret).includes('\n')
}

export function usePromptHistory(opts: UsePromptHistoryOptions): UsePromptHistoryResult {
  const { userPrompts, draft, setDraft, textareaRef, resetKey } = opts
  const [historyIndex, setHistoryIndex] = useState<number | null>(null)
  const pendingCaretRef = useRef<CaretTarget | null>(null)
  // Caret offset the last programmatic load placed. While the caret is
  // still exactly here (user hasn't moved it), either arrow cycles.
  const boundaryRef = useRef<number | null>(null)

  useEffect(() => {
    setHistoryIndex(null)
  }, [resetKey])

  useEffect(() => {
    const target = pendingCaretRef.current
    if (target === null) return
    pendingCaretRef.current = null
    const el = textareaRef.current
    if (!el) return
    const pos = target === 'start' ? 0 : el.value.length
    el.setSelectionRange(pos, pos)
    boundaryRef.current = pos
  }, [draft, textareaRef])

  const resetCycle = useCallback(() => {
    setHistoryIndex(null)
  }, [])

  const handleArrowKey = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
      const target = e.currentTarget
      const { selectionStart, selectionEnd, value } = target
      if (selectionStart !== selectionEnd) return false

      if (e.key === 'ArrowUp') {
        if (userPrompts.length === 0) return false

        if (historyIndex === null) {
          // Recall only starts from an empty composer, so up-arrow can
          // never overwrite a draft the user has typed.
          if (value !== '') return false
          e.preventDefault()
          const nextIdx = userPrompts.length - 1
          setHistoryIndex(nextIdx)
          setDraft(userPrompts[nextIdx])
          pendingCaretRef.current = 'start'
          return true
        }

        // Cycling: if the recalled prompt has been edited, detach history
        // and let up-arrow move the caret so the edit is preserved.
        if (value !== userPrompts[historyIndex]) {
          setHistoryIndex(null)
          return false
        }
        // At the untouched boundary, cycle regardless of line; otherwise
        // let the caret move up within a multi-line recalled prompt.
        const atBoundary = boundaryRef.current === selectionStart
        if (!atBoundary && !isOnFirstLine(value, selectionStart)) return false
        e.preventDefault()
        if (historyIndex > 0) {
          const nextIdx = historyIndex - 1
          setHistoryIndex(nextIdx)
          setDraft(userPrompts[nextIdx])
          pendingCaretRef.current = 'start'
        }
        return true
      }

      if (e.key === 'ArrowDown') {
        if (historyIndex === null) return false
        // Detach on edit, mirroring the up-arrow guard.
        if (value !== userPrompts[historyIndex]) {
          setHistoryIndex(null)
          return false
        }
        const atBoundary = boundaryRef.current === selectionStart
        if (!atBoundary && !isOnLastLine(value, selectionStart)) return false
        e.preventDefault()
        if (historyIndex < userPrompts.length - 1) {
          const nextIdx = historyIndex + 1
          setHistoryIndex(nextIdx)
          setDraft(userPrompts[nextIdx])
          pendingCaretRef.current = 'end'
        } else {
          setHistoryIndex(null)
          setDraft('')
          pendingCaretRef.current = 'end'
        }
        return true
      }

      return false
    },
    [historyIndex, setDraft, userPrompts],
  )

  return { handleArrowKey, resetCycle }
}
