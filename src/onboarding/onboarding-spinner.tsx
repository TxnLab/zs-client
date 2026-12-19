/**
 * A plain, cyan-tinted ring spinner for the onboarding flow's waiting states
 * ("Watching for your deposit…", "Converting to dollars"). Deliberately NOT
 * the chat in-flight turn loader — that predates the design system and clashes
 * with this flow's grammar. A faint neutral track with a single brand-cyan arc.
 */
import { cn } from '@/lib/utils'

export function OnboardingSpinner({
  className,
  'aria-label': ariaLabel = 'Loading',
}: {
  className?: string
  'aria-label'?: string
}) {
  return (
    <span
      role="status"
      aria-label={ariaLabel}
      className={cn(
        'inline-block size-4 animate-spin rounded-full border-2 border-[var(--zs-line)] border-t-[var(--zs-accent)]',
        className,
      )}
    />
  )
}
