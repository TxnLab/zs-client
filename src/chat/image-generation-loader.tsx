import { cn } from '@/lib/utils'

import './image-generation-loader.css'

// Square skeleton with a glowing border that laps the perimeter, shown
// while an assistant image generation request is in flight. Replaces the
// generic <Skeleton> pulse so the wait reads as "something is happening"
// rather than "the layout is empty."
//
// The component is parent-sized — pass width/aspect via `className` (the
// caller already does `aspect-square w-80`). Default radius is 1rem to
// match Tailwind's `rounded-2xl` on the resulting <img>.
//
// `palette` picks the glow colors:
//   - `indigo` (default): blue/purple/cyan
//   - `ember`:            orange/pink/yellow
//   - `forest`:           green/cyan/lime
//   - `mono`:             theme-adaptive grays (dark on light, light on dark)
// For a one-off accent, override --igl-hue-a/b/c inline instead.
export type ImageGenerationLoaderPalette = 'indigo' | 'ember' | 'forest' | 'mono'

export function ImageGenerationLoader({
  className,
  palette = 'mono',
  progress,
  previewSrc,
  ...rest
}: React.ComponentProps<'div'> & {
  palette?: ImageGenerationLoaderPalette
  // Determinate progress as a 0..1 fraction (operator sampling steps). When
  // provided, a centered percentage + a thin bottom fill are layered over the
  // ambient glow; omitted (the pre-first-frame / no-signal case) leaves the
  // loader indeterminate. Clamped on render.
  progress?: number
  // Latest intermediate render (a `data:` URL for a latent preview). When
  // present it fills the card behind the glow + progress so the image is seen
  // resolving as it generates. Omitted leaves the plain skeleton.
  previewSrc?: string
}) {
  const hasProgress = typeof progress === 'number' && Number.isFinite(progress)
  const pct = hasProgress ? Math.min(100, Math.max(0, Math.round(progress * 100))) : 0
  return (
    <div className={cn('igl-root', className)} data-palette={palette} {...rest}>
      <div className="igl-card" />
      {previewSrc && <img className="igl-preview" src={previewSrc} alt="" aria-hidden="true" />}
      <div className="igl-ring" />
      <div className="igl-inner-light" />
      {hasProgress && (
        <div className="igl-progress" aria-hidden="true">
          <span className="igl-progress-pct">{pct}%</span>
          <div className="igl-progress-track">
            <div className="igl-progress-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>
      )}
    </div>
  )
}
