import { useEffect, useState, type ReactNode } from 'react'
import { AlertCircle, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

// Subscribes to a wall-clock cooldown that ends at `until` (absolute ms).
// Returns the remaining seconds (rounded up so the user sees an integer
// countdown that hits 0 only at the moment the cooldown clears), or 0 when
// no cooldown is active. Ticks once per second; the listener clears itself
// the moment `until` passes so the parent doesn't keep paying for renders.
// Visibility changes reseed from the live clock so a backgrounded tab
// catches up instantly when focused.
export function useRetryCountdown(until: number | undefined): number {
  const [, force] = useState(0)
  useEffect(() => {
    if (until === undefined) return
    if (Date.now() >= until) return
    const tick = () => force((n) => n + 1)
    const interval = window.setInterval(tick, 1000)
    const onVisibility = () => tick()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [until])
  if (until === undefined) return 0
  const remainingMs = until - Date.now()
  if (remainingMs <= 0) return 0
  return Math.ceil(remainingMs / 1000)
}

// One shape for every failure the user can act on, whether or not the turn was
// seated: the failure, what to know about it, and the way out, together at the
// end of the turn's body. "Stopped" is not a failure and never uses it.
export function StatusBlock({
  title,
  body = null,
  extra = null,
  onRetry = null,
  retryDisabled = false,
  retryAfterAt,
  onDismiss = null,
  retryTestId,
  dismissTestId,
  className,
  ...rest
}: {
  title: string
  body?: string | null
  /** Below the text: the diagnostics link, when the build offers one. */
  extra?: ReactNode
  onRetry?: (() => void) | null
  /** Retry is shown but can't run yet (another stream is in flight). */
  retryDisabled?: boolean
  /** Retry-After deadline (ms since epoch); counts down on the button. */
  retryAfterAt?: number
  onDismiss?: (() => void) | null
  retryTestId?: string
  dismissTestId?: string
  className?: string
  'data-testid'?: string
  'data-code'?: string
}) {
  const remainingSeconds = useRetryCountdown(retryAfterAt)
  const onCooldown = remainingSeconds > 0
  return (
    <div
      data-cooldown={onCooldown ? 'true' : 'false'}
      className={cn(
        'flex items-start gap-2 rounded-2xl border border-destructive/30 bg-destructive/8 px-3 py-2.5',
        className,
      )}
      {...rest}
    >
      {/* The 4px of vertical padding puts the title's first line on the
          28px action pills' centre line, one line or several; the icon sits
          on the same line. */}
      <AlertCircle aria-hidden="true" className="mt-1.5 size-4 shrink-0 text-destructive" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 py-1">
        <p className="m-0 text-sm font-medium whitespace-pre-wrap text-foreground">{title}</p>
        {body ? (
          <p className="m-0 text-[13px] leading-snug whitespace-pre-wrap text-muted-foreground">
            {body}
          </p>
        ) : null}
        {/* The debug link renders null in builds without diagnostics; :empty keeps its
            spacing from showing then. */}
        <div className="-ml-2 flex empty:hidden">{extra}</div>
      </div>
      {onDismiss || onRetry ? (
        <div className="flex shrink-0 items-center gap-1.5">
          {onDismiss ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid={dismissTestId}
              onClick={onDismiss}
              className="h-7 rounded-full px-2.5 text-[12.5px] font-medium text-muted-foreground hover:text-foreground"
            >
              Dismiss
            </Button>
          ) : null}
          {onRetry ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid={retryTestId}
              onClick={onRetry}
              disabled={retryDisabled || onCooldown}
              aria-live={onCooldown ? 'polite' : undefined}
              className="h-7 gap-1.5 rounded-full px-3 text-[12.5px] font-medium tabular-nums"
            >
              <RefreshCw aria-hidden="true" className="size-3.5" />
              {onCooldown ? `Retry in ${remainingSeconds}s` : 'Retry'}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
