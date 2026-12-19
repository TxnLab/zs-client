import { Check } from 'lucide-react'

import { BucketHandoff } from './bucket-handoff'

// Screen 8 — the payoff, and the entry point for every device after this one.
// The handoff component carries its own passkey gate and timed hide; this is
// the frame around it.

export function DoneScreen({
  /**
   * Bucket only, and not because a folder has no second device — it is that a
   * folder's second device is set up by the sync client that owns it, and there
   * is nothing here we could hand over. A bucket's whole configuration fits in
   * one string, which is the only reason this affordance exists.
   */
  handoff = true,
}: {
  handoff?: boolean
}) {
  return (
    <>
      <div className="flex items-start gap-3.5">
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground shadow-[0_0_0_6px_var(--zs-glow-faint)]">
          <Check aria-hidden className="size-5 [stroke-width:3]" />
        </span>
        <div className="flex flex-col gap-1">
          <h2 className="font-heading text-[22px] leading-tight font-bold tracking-[-0.02em]">
            Connected
          </h2>
          <p className="text-sm leading-[1.5] text-muted-foreground">
            Your history is being copied across now — it appears as it arrives.
          </p>
        </div>
      </div>

      {handoff ? (
        <BucketHandoff />
      ) : (
        <p className="text-[13px] leading-snug text-muted-foreground">
          Your sync app carries the encrypted files to your other computers. Set this up there the
          same way, pointing at the same folder.
        </p>
      )}
    </>
  )
}
