import { useEffect, useRef } from 'react'
import { ImagePlus } from 'lucide-react'

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  DEFAULT_MAX_IMAGES_PER_REQUEST,
  MAX_IMAGES_PER_REQUEST_PRESETS,
  formatMaxImagesLabel,
  setMaxImagesPerRequest,
  useMaxImagesPerRequest,
} from '../../stream/image-tool-budget'
import { ToolToggleRow } from './setting-row'

// Host-agnostic image-tool controls — an on/off Switch with the per-request
// count tucked behind the row's chevron — so both the Settings "Tools" pane and
// the composer's settings popover render the same control, reading as a sibling
// of the Web search toggle (see ToolToggleRow). The single global per-request
// image budget (max_n) backs the zs_image_generation / zs_image_edit built-in
// tools: off ⇔ budget 0 (tools suppressed, no extra escrow, and the low-balance
// reserve zeroes its image term); on ⇔ a positive count. Storage semantics are
// unchanged (0 = off) — a UI reshape over stream/image-tool-budget.ts. Reads the
// live hook so a Reset (or the Settings pane) stays in sync with the composer.
const IMAGE_BUDGET_DESC = 'Create or edit images mid-chat, up to the per-request limit you set.'

// The count dropdown offers only the positive presets — 0 ("Off") is the Switch.
const COUNT_PRESETS = MAX_IMAGES_PER_REQUEST_PRESETS.filter((n) => n > 0)

export function ImageToolsControls({ compact = false }: { compact?: boolean }) {
  const maxImages = useMaxImagesPerRequest()
  const enabled = maxImages > 0
  // Remember the last positive count so toggling off → on restores the user's
  // prior choice rather than snapping back to the default every time.
  const lastNonZero = useRef<number>(enabled ? maxImages : DEFAULT_MAX_IMAGES_PER_REQUEST)
  useEffect(() => {
    if (maxImages > 0) lastNonZero.current = maxImages
  }, [maxImages])

  const onToggle = (on: boolean) => setMaxImagesPerRequest(on ? lastNonZero.current : 0)
  const onCount = (next: string) => {
    const parsed = Number.parseInt(next, 10)
    if (!Number.isFinite(parsed)) return
    setMaxImagesPerRequest(parsed)
  }

  // The "Images per request" sub-label already names the unit, so the compact
  // popover options drop the repetition — just the count.
  const optionLabel = (n: number) => (compact ? String(n) : formatMaxImagesLabel(n))
  const countSelect = (
    <Select value={String(enabled ? maxImages : lastNonZero.current)} onValueChange={onCount}>
      <SelectTrigger data-testid="settings-image-tools-select">
        <SelectValue />
      </SelectTrigger>
      <SelectContent
        position={compact ? 'popper' : 'item-aligned'}
        align={compact ? 'end' : 'center'}
      >
        {COUNT_PRESETS.map((n) => (
          <SelectItem key={n} value={String(n)}>
            {optionLabel(n)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )

  return (
    <ToolToggleRow
      icon={<ImagePlus />}
      label="Image generation"
      description={IMAGE_BUDGET_DESC}
      checked={enabled}
      onCheckedChange={onToggle}
      switchTestId="settings-image-tools-toggle"
      ariaLabel="Image generation"
      controlLabel="Images per request"
      control={countSelect}
    />
  )
}
