import { Fragment } from 'react'
import { Copy, EllipsisVertical, ExternalLink, X } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useCopyToClipboard } from '../hooks/use-copy-to-clipboard'

/**
 * The passkey trouble surface, in two registers.
 *
 * `failure` is a tile under whichever passkey button was tapped: reactive,
 * inset, 8px below the pill and matched to its width. Proximity plus matched
 * width is the whole attachment — no shared edge, no negative margins — which
 * is why it reads identically in the cyan slot and the outline slot with no
 * per-slot styling.
 *
 * `notice` is a band flush to the card's edges: advisory, dismissible, above
 * both buttons. That edge-to-edge geometry is the register tell — the tile is
 * inset and belongs to a button, the band spans the card and belongs to the
 * page. It carries no destructive ink for the same reason.
 *
 * Governing principle: one sentence, one action. The label says what happened,
 * the sentence says what to do next, and the remedy is a real button when the
 * remedy is a tap.
 *
 */
type PasskeyTileProps =
  | {
      register?: 'failure'
      label: string
      lead?: string
      sentence?: string
      /**
       * The raw `String(err)`. Always rendered, never behind a tap: the error
       * name and ceremony tag that lead it are what make a passkey failure
       * diagnosable from a phone screenshot, and they survive the two-line
       * clamp. The full text stays in the DOM for anyone reading the page
       * rather than a picture of it.
       */
      raw: string
      /** Retrying as-is cannot work — tints the hairline. */
      terminal?: boolean
      action?: 'copy-link'
      /**
       * The advisory band is on screen above this tile. Both surfaces give
       * ground rather than either hiding: the band keeps the ⋮ remedy and
       * drops its Copy link, and the tile drops its sentence and keeps the
       * one Copy link, next to the failure the user just hit. Net effect is
       * that each is stated exactly once.
       *
       * Only a sentence that names the same control the band names yields.
       * A steer with a different remedy — the PRF verdict, say — is not
       * redundant with the band, carries no Copy link of its own, and would
       * leave the user nothing actionable if it gave way.
       */
      noticeVisible?: boolean
      className?: string
    }
  | {
      register: 'notice'
      sentence: string
      action?: 'copy-link'
      onDismiss: () => void
      compact?: boolean
      className?: string
    }

export function PasskeyTile(props: PasskeyTileProps) {
  if (props.register === 'notice') {
    const { sentence, action, onDismiss, compact = false, className } = props
    return (
      <div
        className={cn(
          // Full-bleed to the card's 26px padding. No live region: the band is
          // present on first paint and never appears in response to an action.
          '-mx-6.5 flex items-start border-y border-border bg-[color-mix(in_srgb,var(--muted)_55%,transparent)] px-6.5 text-left dark:bg-[color-mix(in_srgb,var(--muted)_40%,transparent)]',
          compact ? 'gap-[9px] py-2.5' : 'gap-[11px] py-3.5',
          className,
        )}
      >
        <ExternalLink
          aria-hidden="true"
          className={cn(
            'mt-[3px] shrink-0 text-muted-foreground',
            compact ? 'size-[15px]' : 'size-4',
          )}
        />
        <div className="min-w-0 flex-1">
          <p
            className={cn(
              compact
                ? 'text-[12.5px] leading-[1.4] text-[color-mix(in_srgb,var(--foreground)_80%,transparent)]'
                : 'text-[13.5px] leading-[1.55] text-[color-mix(in_srgb,var(--foreground)_88%,transparent)]',
            )}
          >
            <MenuChipText sentence={sentence} labelled compact={compact} />
          </p>
          {action === 'copy-link' && !compact ? <CopyPageLinkButton className="mt-2.5" /> : null}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Dismiss"
          onClick={onDismiss}
          className={cn('-mt-1 -mr-1 shrink-0', compact && '-mt-[3px] size-[26px]')}
        >
          <X className={cn(compact && 'size-3.5')} />
        </Button>
      </div>
    )
  }

  const {
    label,
    lead,
    sentence,
    raw,
    terminal = false,
    action,
    noticeVisible = false,
    className,
  } = props
  const redundantWithNotice =
    noticeVisible && sentence !== undefined && sentence.includes(MENU_GLYPH)
  const showSentence = sentence !== undefined && !redundantWithNotice

  return (
    <div
      className={cn(
        'mt-2 rounded-[14px] border px-3.25 pt-2.75 pb-3 text-left',
        'bg-[color-mix(in_srgb,var(--muted)_55%,transparent)] dark:bg-[color-mix(in_srgb,var(--muted)_40%,transparent)]',
        // Red lives on the label, not the edge: a user who merely dismissed the
        // passkey sheet must not be handed a bordered red box.
        terminal
          ? 'border-[color-mix(in_srgb,var(--destructive)_22%,var(--border))] dark:border-[color-mix(in_srgb,var(--destructive)_26%,var(--border))]'
          : 'border-border',
        className,
      )}
    >
      {/* The alert wraps the text only. The copy button flips its own label,
          and a control inside a live region re-announces the whole block on
          every flip. */}
      <div role="alert">
        <p className="text-[13.5px] leading-[1.35] font-semibold text-destructive">{label}</p>
        {showSentence ? (
          <p className="mt-1.5 text-[13px] leading-[1.5] text-[color-mix(in_srgb,var(--foreground)_82%,transparent)]">
            {lead ? <span className="font-semibold text-foreground">{lead} </span> : null}
            <MenuChipText sentence={sentence} />
          </p>
        ) : null}
        <p className="mt-2 line-clamp-2 font-mono text-[11px] leading-[1.45] wrap-break-word text-muted-foreground">
          {raw}
        </p>
      </div>
      {action === 'copy-link' ? (
        <div className="mt-2.5 flex gap-2">
          <CopyPageLinkButton />
        </div>
      ) : null}
    </div>
  )
}

/** The control X draws beside its URL pill, and the hinge of the stacked rule. */
const MENU_GLYPH = '⋮'

/**
 * Renders a sentence with each `⋮` swapped for an inline chip.
 *
 * The strings in webauthn.ts keep the bare character so tests, screenshots and
 * copy reviews stay greppable; the chip is a render-time concern. X
 * draws ⋮ beside its URL pill on both platforms, so the instruction points at a
 * control the user can actually see, and the chip is what makes it look like
 * one rather than like punctuation. `→` stays a character — it is direction,
 * not a control.
 *
 * `labelled` because the chip's accessible treatment depends on the sentence
 * around it: the failure sentences already say "Tap its menu ⋮", where a
 * screen reader announcing "menu" again would stutter, while the band's "Tap ⋮
 * → Open in browser" has no other word for it.
 */
export function MenuChipText({
  sentence,
  labelled = false,
  compact = false,
}: {
  sentence: string
  labelled?: boolean
  compact?: boolean
}) {
  const parts = sentence.split(MENU_GLYPH)
  return (
    <>
      {parts.map((part, i) => (
        <Fragment key={i}>
          {i > 0 ? (
            <span
              data-slot="menu-chip"
              aria-hidden={labelled ? undefined : 'true'}
              className={cn(
                'mx-px inline-flex items-center justify-center rounded-[5px] align-[-3px] shadow-[inset_0_0_0_1px_var(--border)]',
                'bg-[color-mix(in_srgb,var(--foreground)_10%,transparent)]',
                compact ? 'h-[18px] w-4' : 'h-[19px] w-[17px]',
              )}
            >
              {labelled ? <span className="sr-only">menu</span> : null}
              <EllipsisVertical
                aria-hidden="true"
                className={cn('text-foreground', compact ? 'size-[11px]' : 'size-3')}
              />
            </span>
          ) : null}
          {part}
        </Fragment>
      ))}
    </>
  )
}

/**
 * Copies the current page URL. Best-effort: when the clipboard API is
 * unavailable (insecure context, denied permission, an embedded browser
 * without it) the click silently does nothing — the sentence already names the
 * menu item, so the user still has a path.
 *
 * `location.href`, not a rebuilt URL: on /sync the credential fragment has
 * already been stripped from the address before anything renders, so the
 * clipboard never receives the bucket secret. Do not reconstruct it here.
 */
export function CopyPageLinkButton({ className }: { className?: string }) {
  const href = typeof window === 'undefined' ? null : window.location.href
  const { copied, copy } = useCopyToClipboard(href)
  return (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      onClick={() => void copy()}
      className={cn('gap-1.5 text-[13px]', className)}
    >
      <Copy className="size-3.5" aria-hidden="true" />
      {copied ? 'Copied' : 'Copy link'}
    </Button>
  )
}
