import { useEffect, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'

import { cn } from '@/lib/utils'

/**
 * Desktop flyout detail card for the model picker — the hover/keyboard
 * *preview* surface that floats beside the single-pane dialog (chosen
 * over a persistent two-pane rail).
 *
 * Rendered as an absolutely-positioned child of the Radix
 * `DialogContent` (which is `position: fixed`, so it's the containing
 * block): being inside the dialog keeps Radix's focus trap and
 * outside-interaction dismissal treating the flyout as part of the
 * dialog — clicking an operator row in it is never an outside-dismiss.
 * It is never focused programmatically; its interactive children
 * (favorite star, operator picks) sit at the end of the dialog's
 * natural Tab order.
 */

export type FlyoutSide = 'right' | 'left' | 'overlap'

const FLYOUT_WIDTH = 320
// Width + the 14px gutter between dialog edge and card.
const FLYOUT_FOOTPRINT = FLYOUT_WIDTH + 14

/**
 * Edge policy: prefer the right side, mirror to the
 * left when the right lacks room, and on narrow desktop viewports
 * (≈860–1150px) pin to the viewport's right edge, allowed to overlap
 * the dialog. The overlap offset is computed in dialog-local
 * coordinates because `DialogContent`'s transform makes it the
 * containing block for descendants — a naive `position: fixed` child
 * would resolve against the dialog, not the viewport.
 *
 * `overlapLeft` mirrors that last branch to the viewport's LEFT edge, and it
 * exists because of what the right edge covers. Neither side fits below ~1164px
 * (a 480px dialog plus a 334px footprint), so every coarse-pointer tablet in the
 * 860–1163px band overlaps — and the strip the card then lands on is the
 * dialog's right edge, which is exactly where the rows' detail chevrons and the
 * dialog's own close button are. On a mouse that is harmless: the card closes as
 * soon as the pointer leaves. A tap-opened card does not, so occluding the
 * chevron would leave it with no dismissal at all. The left edge covers the
 * family tiles instead, which nothing needs to reach while a card is open.
 */
export function useFlyoutPlacement(
  anchorRef: RefObject<HTMLElement | null>,
  visible: boolean,
  overlapLeft = false,
): { side: FlyoutSide; overlapStyle: CSSProperties | undefined } {
  const [side, setSide] = useState<FlyoutSide>('right')
  const [overlapStyle, setOverlapStyle] = useState<CSSProperties | undefined>(undefined)

  useEffect(() => {
    if (!visible) return
    const measure = () => {
      const rect = anchorRef.current?.getBoundingClientRect()
      if (!rect || rect.width === 0) {
        // jsdom / pre-layout: keep the default side.
        setSide('right')
        setOverlapStyle(undefined)
        return
      }
      if (rect.right + FLYOUT_FOOTPRINT <= window.innerWidth - 8) {
        setSide('right')
        setOverlapStyle(undefined)
      } else if (rect.left - FLYOUT_FOOTPRINT >= 8) {
        setSide('left')
        setOverlapStyle(undefined)
      } else {
        setSide('overlap')
        setOverlapStyle({
          left: overlapLeft ? 16 - rect.left : window.innerWidth - 16 - FLYOUT_WIDTH - rect.left,
          top: Math.max(0, (rect.height - Math.min(rect.height, 600)) / 2),
        })
      }
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [anchorRef, visible, overlapLeft])

  return { side, overlapStyle }
}

export function ModelPickerFlyout({
  side,
  overlapStyle,
  onMouseEnter,
  onMouseLeave,
  children,
}: {
  side: FlyoutSide
  overlapStyle: CSSProperties | undefined
  /** Cancels the owner's close-grace timer — the card must stay open
   *  while the pointer is over it so its interactive children (favorite
   *  star, operator picks) are actually reachable. */
  onMouseEnter?: () => void
  onMouseLeave?: () => void
  children: ReactNode
}) {
  return (
    <div
      data-testid="model-picker-flyout"
      data-side={side}
      role="region"
      aria-label="Model details"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      style={side === 'overlap' ? overlapStyle : undefined}
      className={cn(
        // Elevation + a soft cyan glow behind the card (dark only). Layered on box-shadow so it isn't clipped
        // by the card's own overflow-y-auto the way a positioned glow would be.
        'absolute top-0 z-50 max-h-[min(600px,calc(100dvh-48px))] w-80 overflow-y-auto rounded-2xl bg-popover p-4 text-popover-foreground ring-1 ring-foreground/10 shadow-[0_25px_50px_-12px_rgba(0,0,0,0.5)] dark:shadow-[0_25px_50px_-12px_rgba(0,0,0,0.5),0_0_44px_-6px_color-mix(in_oklch,var(--zs-accent)_28%,transparent)]',
        // Transform-only entrance nudge on the brand ease — deliberately
        // no opacity-from-0 anywhere in the picker. Reduced-motion is
        // gated inside the keyframe classes (src/styles.css).
        side === 'left' ? 'mp-fly-in-left' : 'mp-fly-in',
        side === 'right' && 'left-full ml-3.5',
        side === 'left' && 'right-full mr-3.5',
      )}
    >
      {children}
    </div>
  )
}
