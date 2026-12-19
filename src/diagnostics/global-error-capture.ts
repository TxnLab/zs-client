// Installs `window.onerror` and `unhandledrejection` listeners that
// push `js-error` events onto the journal store. The captured stack
// is the raw (minified, when applicable) stack at capture time —
// browsers symbolicate against the sourcemaps that ship under the
// same `VITE_ZS_DIAGNOSTICS` gate.

import { recordJournalEvent } from './journal'

let installed = false

export function installGlobalErrorCapture(): () => void {
  if (typeof window === 'undefined') return () => {}
  if (installed) return () => {}
  installed = true

  const onError = (e: ErrorEvent): void => {
    const err = e.error
    const message = err instanceof Error ? err.message : (e.message ?? 'window error')
    const stack = err instanceof Error ? err.stack : undefined
    recordJournalEvent({
      category: 'js-error',
      type: 'js-error:exception',
      conversationId: null,
      payload: {
        message,
        source: e.filename ?? null,
        lineno: e.lineno ?? null,
        colno: e.colno ?? null,
      },
      stack,
    })
  }

  const onRejection = (e: PromiseRejectionEvent): void => {
    const reason = e.reason
    const message = reason instanceof Error ? reason.message : String(reason ?? 'rejected')
    const stack = reason instanceof Error ? reason.stack : undefined
    recordJournalEvent({
      category: 'js-error',
      type: 'js-error:unhandled-rejection',
      conversationId: null,
      payload: { message },
      stack,
    })
  }

  window.addEventListener('error', onError)
  window.addEventListener('unhandledrejection', onRejection)

  return () => {
    window.removeEventListener('error', onError)
    window.removeEventListener('unhandledrejection', onRejection)
    installed = false
  }
}
