import { useCallback, useEffect, useRef, useState } from 'react'

// How long the confirmation flash holds before the button reverts. Matches the
// existing copy buttons (settings account section, funding crypto lane) so
// every copy affordance in the app feels like the same control.
const COPIED_RESET_MS = 1500

/**
 * Clipboard write with a transient `copied` confirmation flash. Best-effort on
 * purpose: the clipboard can be unavailable (insecure context, denied
 * permission), and in that case the click silently does nothing rather than
 * surfacing an error — the posture every copy surface in the app already takes.
 */
export function useCopyToClipboard(text: string | null) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | null>(null)

  // Drop the pending reset on unmount so a copy right before the surface
  // closes doesn't fire a state update on an unmounted component.
  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    },
    [],
  )

  const copy = useCallback(async () => {
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => setCopied(false), COPIED_RESET_MS)
    } catch {
      // Clipboard unavailable; best-effort.
    }
  }, [text])

  return { copied, copy }
}
