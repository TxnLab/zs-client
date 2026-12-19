import type { ModelInfo } from '../stream/operator-details'
import { deriveCapabilityChips } from './model-detail'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

// The composer's capability cluster: a quiet row of icon-only glyphs in the
// dead space between the model pill and the send button. Icon-only at rest;
// hovering a single glyph reveals a tooltip naming that one capability (the
// natural icon → tooltip expectation), and only the hovered glyph brightens.
// Reads the SAME already-resolved selected-model `ModelInfo` the picker
// derives from — no new data source. Capabilities lead, maturity
// classifications (nsfw, uncensored) trail; capped at five inline glyphs.
//
// Relies on an ancestor `TooltipProvider` (the composer strip supplies one so
// its attach / settings buttons and these glyphs share a single hover delay).

// Inline glyph cap — capabilities first, classifications trail, so an
// over-cap model drops classifications before capabilities (slice order).
const CLUSTER_MAX = 5

export function ComposerCapabilityCluster({
  modelInfo,
  modelId,
}: {
  modelInfo: ModelInfo | null
  modelId: string | null
}) {
  const chips = deriveCapabilityChips(modelInfo)
  // No fixed model (Auto mode) or nothing to show → the strip is identical to
  // today. The `< sm` space-based hide is handled by the wrapper's Tailwind
  // class below; this early return is the content-based hide.
  if (!modelId || chips.length === 0) return null

  const visible = chips.slice(0, CLUSTER_MAX)
  // The row carries an aggregate label for assistive tech (its children are
  // presentational under role="img"); sighted users get the per-glyph tooltips.
  const ariaLabel = `Model capabilities: ${visible.map((c) => c.label).join(', ')}`

  return (
    <div
      role="img"
      aria-label={ariaLabel}
      data-testid="composer-capability-cluster"
      className={cn(
        // `flex-none` so the cluster never shrinks — the pill keeps width
        // priority. Hidden below `sm` (640px); the dead space it lives in
        // disappears on narrow viewports, so it collapses out entirely.
        'ml-2.5 hidden flex-none items-center gap-1.5 sm:flex',
        // Subdued vs the ghost icon-buttons to their left: these read as
        // quiet metadata, not controls.
        'text-muted-foreground/60',
        // Gentle one-shot enter — the model probe resolves async, so the
        // glyphs fade/rise in on first appearance rather than popping. No
        // replay on model switch (the cluster stays mounted); motion-safe.
        'animate-in fade-in-0 slide-in-from-bottom-1 duration-200 ease-out motion-reduce:animate-none',
      )}
    >
      {visible.map((chip) => {
        const Icon = chip.icon
        if (!Icon) return null
        return (
          <Tooltip key={chip.key}>
            <TooltipTrigger asChild>
              {/* Only the hovered glyph brightens to full muted. */}
              <span className="inline-flex items-center transition-colors hover:text-muted-foreground">
                <Icon className="size-3.5" aria-hidden="true" />
              </span>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={6} arrow={false}>
              {chip.label}
            </TooltipContent>
          </Tooltip>
        )
      })}
    </div>
  )
}
