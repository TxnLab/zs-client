import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useDispatch } from 'react-redux'
import { manualCompactionRequested, type ChatMessage } from '../state/conversation/slice'
import type { AppDispatch } from '../state/store'
import { hasCompactableCut, K_TURNS_KEPT_INTACT } from './compaction'

export interface UseManualCompactionCueParams {
  messages: ChatMessage[]
  allMessages: ChatMessage[]
  isStreaming: boolean
  compactionInProgress: boolean
}

/**
 * Manual-trigger compaction: click-affordance enablement plus the
 * "look here" cue. Auto compaction has natural feedback — the user
 * submitted a turn, the next assistant reply arrives. Manual
 * compaction's only visible change is the new anchor button appearing
 * somewhere up the thread (usually off-screen when the click happens
 * at the bottom). Without a cue, the landing reads as "nothing
 * happened." The cue:
 *   1. Sets `pendingManualCompactionRef` when the user clicks
 *      the ring.
 *   2. Watches `allMessages` for the new anchor (compaction-
 *      anchor count grew while the ref was set).
 *   3. Scrolls the new anchor into view and triggers a brief
 *      background pulse via the `data-manual-flash` attribute.
 *   4. Clears the cue state ~1.5s later so the anchor settles
 *      back into its normal muted appearance.
 * If compaction fails (no new anchor appears, `compactionInProgress`
 * flips false), the failure effect clears the pending marker so
 * a future manual click triggers a fresh cue.
 */
export function useManualCompactionCue({
  messages,
  allMessages,
  isStreaming,
  compactionInProgress,
}: UseManualCompactionCueParams) {
  const dispatch = useDispatch<AppDispatch>()

  // Structural feasibility of a manual compaction — the "can we
  // compact" signal (occupancy, the "is it worth it" signal, is
  // decided downstream in the ring itself against the same resolved
  // percentage it displays). True whenever a cut exists at the
  // most-permissive K=1: the ring is offered whenever *any* rollup is
  // possible, and the manual listener degrades K=2→K=1 on its own (see
  // listeners.ts). Streaming and compaction-in-progress force-disable:
  // the manual path mustn't race with another stream. Cheap enough for
  // a per-render memo — `hasCompactableCut` builds no wire input.
  const manualCompactionCutAvailable = useMemo(() => {
    if (isStreaming || compactionInProgress) return false
    return hasCompactableCut(messages, K_TURNS_KEPT_INTACT)
  }, [messages, isStreaming, compactionInProgress])

  const pendingManualCompactionRef = useRef(false)
  const prevAnchorCountRef = useRef(0)
  const prevCompactingRef = useRef(false)
  const [manualFlashAnchorId, setManualFlashAnchorId] = useState<string | null>(null)
  const anchorElementsRef = useRef(new Map<string, HTMLElement>())
  const registerAnchorElement = useCallback((id: string, el: HTMLElement | null) => {
    if (el) {
      anchorElementsRef.current.set(id, el)
    } else {
      anchorElementsRef.current.delete(id)
    }
  }, [])
  useEffect(() => {
    const anchorCount = allMessages.reduce((n, m) => (m.compactionAnchor ? n + 1 : n), 0)
    const prev = prevAnchorCountRef.current
    prevAnchorCountRef.current = anchorCount
    if (pendingManualCompactionRef.current && anchorCount > prev && allMessages.length > 0) {
      let newest: ChatMessage | null = null
      for (let i = allMessages.length - 1; i >= 0; i--) {
        if (allMessages[i].compactionAnchor) {
          newest = allMessages[i]
          break
        }
      }
      if (newest) {
        pendingManualCompactionRef.current = false
        const anchorId = newest.id
        setManualFlashAnchorId(anchorId)
        // Defer scroll one frame so the anchor element has mounted.
        requestAnimationFrame(() => {
          const el = anchorElementsRef.current.get(anchorId)
          if (el) {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' })
          }
        })
        const timer = window.setTimeout(() => {
          setManualFlashAnchorId((curr) => (curr === anchorId ? null : curr))
        }, 1500)
        return () => window.clearTimeout(timer)
      }
    }
    return undefined
  }, [allMessages])
  useEffect(() => {
    // Failure cleanup: if a manual compaction was pending and the
    // in-progress flag went true→false without a new anchor landing,
    // the rollup failed. Clear the marker so the next manual click
    // can fire its own cue cleanly.
    const prev = prevCompactingRef.current
    prevCompactingRef.current = compactionInProgress
    if (prev && !compactionInProgress && pendingManualCompactionRef.current) {
      pendingManualCompactionRef.current = false
    }
  }, [compactionInProgress])

  const onManualCompact = useCallback(
    (conversationId: string) => {
      pendingManualCompactionRef.current = true
      dispatch(manualCompactionRequested({ conversationId }))
    },
    [dispatch],
  )

  return {
    manualCompactionCutAvailable,
    manualFlashAnchorId,
    registerAnchorElement,
    onManualCompact,
  }
}
