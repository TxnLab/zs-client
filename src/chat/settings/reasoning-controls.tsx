import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { setReasoningEffort, useReasoningEffort } from '../../stream/reasoning-effort'
import { SettingRow } from './setting-row'

// Composer-popover control for the bound model's reasoning depth. Rendered only
// when the operator advertises a reasoning capability with an effort taxonomy
// (chat-view derives `showReasoning` from `modelInfo.reasoning`), so `efforts`
// is always non-empty here. Bound to stream/reasoning-effort.ts.
//
// "Auto" (the store's `null`) sends no `reasoning.effort` — the model reasons at
// its backend default depth. Any other option sends that effort; the pipeline
// re-validates against the bound model's advertised set before it goes on the
// wire, so a value carried over from a different model is treated as Auto rather
// than sent and rejected.

// Radix Select values must be non-empty, so the "no effort sent" choice rides a
// sentinel that maps to the store's `null`.
const AUTO_VALUE = '__auto__'

function labelFor(effort: string): string {
  return effort.charAt(0).toUpperCase() + effort.slice(1)
}

export function ReasoningControls({
  efforts,
  defaultEffort,
}: {
  efforts: string[]
  /** The operator's advertised default depth, if any — annotates "Auto" so the
   *  user knows what "no effort sent" resolves to on this model. */
  defaultEffort?: string
}) {
  const stored = useReasoningEffort()
  // Display the stored effort only when it's valid for THIS model; otherwise
  // fall back to Auto (the store keeps the value so switching back to a
  // compatible model restores it — session-memory parity with sampling).
  const active = stored !== null && efforts.includes(stored) ? stored : AUTO_VALUE

  const autoLabel = defaultEffort ? `Auto (${defaultEffort})` : 'Auto'

  return (
    <div data-testid="reasoning-controls">
      <SettingRow
        label="Reasoning effort"
        meta={
          <Select
            value={active}
            onValueChange={(v) => setReasoningEffort(v === AUTO_VALUE ? null : v)}
          >
            <SelectTrigger data-testid="reasoning-effort-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" align="end">
              <SelectItem value={AUTO_VALUE}>{autoLabel}</SelectItem>
              {efforts.map((e) => (
                <SelectItem key={e} value={e}>
                  {labelFor(e)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
        description={
          active === AUTO_VALUE
            ? "The model's default reasoning depth applies — no effort is sent."
            : undefined
        }
      />
    </div>
  )
}
