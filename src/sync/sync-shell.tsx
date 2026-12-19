/**
 * The two-pane frame every `/sync` screen renders inside: the rail, a
 * back-chevron header, a 600px content column, and a bottom-right primary.
 * Modelled on `AccountMoveView`'s shell, at the 340px rail width this design
 * specifies.
 *
 * **Bounded, not full-bleed.** The frames were composed at roughly 1100×750 —
 * a modal-sized composition — so stretching the same two panes across a 2000px
 * display leaves a sliver of rail beside an island of cards in a void. The
 * composition is the design; the container is what was missing.
 *
 * That composition now has two containers, and they are deliberately identical
 * inside: a centered card on the `/sync` route, and a `Dialog` opened from
 * Settings. `SHELL_BOX` is the one place their dimensions are written, because
 * the whole point is that the wizard cannot tell which one it is in — the
 * `@container` sits on the inner wrapper, so the `@max-[1023px]` collapse fires
 * on the BOX's width in both, rather than on the window's.
 */
import { ChevronLeft } from 'lucide-react'

import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

import { SyncRail } from './sync-rail'
import type { SyncLane, SyncStepId } from './constants'

/** Which frame the wizard is mounted in. Identical inside; different chrome. */
export type SyncContainer = 'page' | 'dialog'

/**
 * The dimensions both containers share.
 *
 * Fixed height rather than height-to-content: the dialog cannot grow the page,
 * so its content pane has to scroll internally — and if the route card grew
 * while the dialog scrolled, the same screen would lay out differently in the
 * two, which is exactly the drift this constant exists to prevent.
 *
 * Exported because the dialog's `DialogContent` wears it: that element is owned
 * by `SyncSetupProvider`, one level above the wizard, so it survives a step
 * change — see the note on the dialog branch below.
 */
export const SHELL_BOX =
  'w-full max-w-[min(calc(100%-2rem),1040px)] h-[min(720px,calc(100dvh-2rem))] overflow-hidden rounded-2xl'

export function SyncShell({
  lane,
  step,
  title,
  titleClassName,
  onBack,
  children,
  footer,
  container = 'page',
  centerContent = false,
}: {
  lane: SyncLane | null
  step: SyncStepId
  /** The step heading. Absent on the first screen, which leads with the rail's. */
  title?: string
  /**
   * Extra classes on the heading row. The lane-choice screen uses it to show a
   * heading only below the collapse, where the rail's own heading is gone and
   * the pane would otherwise open with no title at all.
   */
  titleClassName?: string
  /**
   * Centre the content block in the pane instead of hanging it from the top.
   *
   * For the lane choice, which is three cards and a disclosure inside a pane
   * sized for the longest screen in the flow — left at the top it opened on
   * 250px of empty pane below it. An auto margin rather than `justify-center`:
   * when the content is taller than the pane the margins resolve to zero and it
   * scrolls, where centring would clip its top out of the scroll area.
   */
  centerContent?: boolean
  /** Absent on the first screen and on Done, which have nothing behind them. */
  onBack?: () => void
  children: React.ReactNode
  /** The bottom-right primary, and anything that sits beside it. */
  footer?: React.ReactNode
  container?: SyncContainer
}) {
  const inner = (
    <div className="@container relative size-full">
      <div className="relative grid h-full grid-cols-[340px_1fr] @max-[1023px]:grid-cols-1 @max-[1023px]:grid-rows-[auto_minmax(0,1fr)]">
        {/* Clipped to the box by its `overflow-hidden`, in both containers. */}
        <div
          aria-hidden
          className="pointer-events-none absolute top-[-340px] right-[-300px] z-0 size-[820px] rounded-full bg-(--zs-glow-faint) blur-[150px] @max-[1023px]:hidden"
        />
        <div
          aria-hidden
          className="pointer-events-none absolute top-[-200px] left-1/2 z-0 hidden h-[480px] w-[560px] -translate-x-1/2 rounded-full bg-(--zs-glow-faint) blur-[130px] @max-[1023px]:block"
        />

        <SyncRail lane={lane} step={step} />

        <main className="relative z-10 flex min-h-0 min-w-0 flex-col overflow-y-auto">
          <div className="mx-auto flex w-full max-w-[600px] flex-1 flex-col px-15 pt-11 pb-10 @max-[1023px]:px-[22px] @max-[1023px]:pt-6">
            {title ? (
              <div className={cn('mb-6 flex items-center gap-2', titleClassName)}>
                {onBack ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label="Back"
                    data-testid="sync-back"
                    onClick={onBack}
                    className="-ml-1.5 size-7 shrink-0 rounded-full text-muted-foreground [&_svg]:size-5"
                  >
                    <ChevronLeft aria-hidden />
                  </Button>
                ) : null}
                <h2 className="font-heading text-[22px] leading-tight font-bold tracking-[-0.02em]">
                  {title}
                </h2>
              </div>
            ) : null}

            <div className={cn('flex flex-col gap-[22px]', centerContent && 'my-auto')}>
              {children}
            </div>

            {footer ? (
              <div className="mt-auto flex flex-wrap items-center justify-end gap-3 pt-8 @max-[1023px]:pt-6">
                {footer}
              </div>
            ) : null}
          </div>
        </main>
      </div>
    </div>
  )

  // In a dialog this renders the box's CONTENTS and nothing else. The
  // `DialogContent` around it belongs to `SyncSetupProvider`, deliberately:
  //
  // every screen is a separate `SyncShell` call, so a `DialogContent` rendered
  // here is unmounted and remounted on every step. That is visible as the
  // dialog vanishing and reopening between screens — and it does worse than
  // look bad. Radix keeps a stack of dismissable layers and marks all but the
  // topmost `pointer-events: none`; a layer that remounts mid-interaction can
  // land below the stale one, at which point the close button and the overlay
  // stop responding to clicks and Escape is delivered to a layer that is no
  // longer on screen. The dialog becomes a trap.
  if (container === 'dialog') return inner

  // No padding on the centering wrapper: `SHELL_BOX`'s own
  // `calc(100%-2rem)` is the inset, and adding `p-4` here would apply it twice
  // — making the route card narrower than the dialog at the same viewport,
  // which is the one thing these two must not do.
  return (
    <div className="flex min-h-dvh items-center justify-center bg-background">
      <div className={cn(SHELL_BOX, 'bg-background shadow-2xl ring-1 ring-foreground/10')}>
        {inner}
      </div>
    </div>
  )
}
