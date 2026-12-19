// One automatic retry after a vendor's rate limit, never a loop: a vendor that
// is still limiting after the wait it asked for gets one clear failure to the
// model (chat-connectors.ts), which then answers without it. Shared by the
// MCP runtime and Google Drive; import-free, so neither chunk pulls in the
// other's code.

/** The wait when the vendor names none (or CORS hides the header, which it
 *  often does: Retry-After isn't a safelisted response header). */
export const RATE_LIMIT_DEFAULT_WAIT_SEC = 2
/** A longer wait than this isn't retried: the turn answers without the vendor. */
export const RATE_LIMIT_MAX_WAIT_SEC = 10

/** Seconds from a Retry-After header (delta-seconds or an HTTP date), or null. */
export function parseRetryAfter(value: string | null, nowMs: number = Date.now()): number | null {
  if (value === null) return null
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  const at = Date.parse(trimmed)
  if (Number.isNaN(at)) return null
  return Math.max(0, Math.ceil((at - nowMs) / 1000))
}

/** The wait before the one retry, in ms, or null when it isn't worth waiting. */
export function retryWaitMs(retryAfterSec: number | null): number | null {
  const sec = retryAfterSec ?? RATE_LIMIT_DEFAULT_WAIT_SEC
  return sec <= RATE_LIMIT_MAX_WAIT_SEC ? sec * 1000 : null
}

/** Sleeps `ms`, rejecting with an AbortError if the turn is stopped first. */
export function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  const aborted = () => new DOMException('aborted', 'AbortError')
  if (signal?.aborted) return Promise.reject(aborted())
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(aborted())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
