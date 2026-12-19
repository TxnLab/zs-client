// Mount-once component installing the non-Redux journal sources:
//   - TanStack Router route-change subscription.
//   - Diagnostics-discoverability toggle subscription.
//   - Global `window.onerror` + `unhandledrejection` capture.

import { useEffect, useRef } from 'react'
import { useRouter, useRouterState } from '@tanstack/react-router'

import { recordJournalEvent } from './journal'
import { installGlobalErrorCapture } from './global-error-capture'

const DISCOVERABILITY_CHANGE_EVENT = 'zs:diagnostics-discoverability-changed'
const DISCOVERABILITY_STORAGE_KEY = 'hayai:diagnostics-discoverability'

export function JournalMount(): null {
  const router = useRouter()
  const location = useRouterState({ select: (s) => s.location })
  const prevPathRef = useRef<string | null>(null)

  // Route changes — record path-only transitions (no query, no hash).
  // The initial render of any route also fires this, so the journal
  // carries a `route:initial` event when the app boots.
  useEffect(() => {
    void router
    const next = location.pathname
    const prev = prevPathRef.current
    if (prev === next) return
    recordJournalEvent({
      category: 'route',
      type: prev === null ? 'route:initial' : 'route:change',
      conversationId: null,
      payload: { from: prev, to: next },
    })
    prevPathRef.current = next
  }, [router, location.pathname])

  // Diagnostics-discoverability toggle. Same-tab dispatches fire the
  // custom event; cross-tab changes fire `storage`. Both are journaled.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const readToggle = (): boolean => {
      try {
        return localStorage.getItem(DISCOVERABILITY_STORAGE_KEY) === '1'
      } catch {
        return false
      }
    }
    const onChange = (): void => {
      recordJournalEvent({
        category: 'dev-controls',
        type: 'dev-controls:diagnostics-discoverability',
        conversationId: null,
        payload: { on: readToggle() },
      })
    }
    const onStorage = (e: StorageEvent): void => {
      if (e.key === DISCOVERABILITY_STORAGE_KEY) onChange()
    }
    window.addEventListener(DISCOVERABILITY_CHANGE_EVENT, onChange)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(DISCOVERABILITY_CHANGE_EVENT, onChange)
      window.removeEventListener('storage', onStorage)
    }
  }, [])

  // Global JS error capture — install once.
  useEffect(() => {
    return installGlobalErrorCapture()
  }, [])

  return null
}
