import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import { cn } from '@/lib/utils'

// Something that happened to the conversation rather than to one reply (a
// compaction, web search going off, an edit about to replace what follows): a
// centred label between two hairlines, sitting between turns. The hairlines
// give way before the label wraps; only a phone, too narrow for the longest
// label on one line, lets it wrap.
export function ThreadEventRow({
  children,
  className,
  ...rest
}: ComponentPropsWithoutRef<'div'> & { children: ReactNode }) {
  return (
    <div
      className={cn('flex items-center gap-3 text-[12.5px] text-muted-foreground', className)}
      {...rest}
    >
      <span aria-hidden="true" className="h-px min-w-0 flex-1 bg-border" />
      <span className="min-w-0 text-center sm:whitespace-nowrap">{children}</span>
      <span aria-hidden="true" className="h-px min-w-0 flex-1 bg-border" />
    </div>
  )
}
