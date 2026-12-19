import { cn } from '@/lib/utils'

import { familyForModelId, ModelFamilyGlyph } from './model-family-icon'

/**
 * Assistant message avatar driven by the model id — a per-model-family mark
 * that tells you at a glance which model answered, with a dashed mark for
 * anything unmapped. The marks reuse the project's existing `ModelFamilyGlyph`
 * (the same icons shown in the model picker and composer).
 *
 * A bare 32px --muted disc, no ring or glow: the known mark inked at
 * --foreground/75, the unmapped dashed mark de-emphasized to
 * --muted-foreground. Recessive by design so the response stays front and
 * center. Every color is a token that flips with the `.dark` class.
 */
export function AssistantAvatar({ modelId }: { modelId: string | null }) {
  // Null id and unmatched families both render ModelFamilyGlyph's dashed
  // fallback, sized a touch larger because it's a thin outline.
  const isFallback = !modelId || familyForModelId(modelId) === 'unknown'
  const icon = isFallback ? 22 : 19

  return (
    <span
      aria-hidden="true"
      data-testid="message-avatar"
      data-model-id={modelId ?? undefined}
      className={cn(
        'grid size-8 shrink-0 place-items-center rounded-full bg-muted',
        isFallback ? 'text-muted-foreground' : 'text-foreground/75',
      )}
    >
      <ModelFamilyGlyph modelId={modelId ?? ''} size={icon} />
    </span>
  )
}
