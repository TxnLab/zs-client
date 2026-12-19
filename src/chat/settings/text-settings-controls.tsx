import { useEffect, useRef } from 'react'

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Slider } from '@/components/ui/slider'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  TEMPERATURE_RANGE,
  TOP_P_RANGE,
  setTemperature,
  setTopP,
  useTemperature,
  useTopP,
} from '../../stream/text-generation-params'
import { Fieldset, ModeRow, ModeValueMeta, SettingRow } from './setting-row'

// Host-agnostic text-generation controls — the "Sampling" setting, shared by
// the Settings "Text" category and the composer's generation-settings popover.
//
// Temperature and Top P shape the SAME sampling distribution, so they should
// not both be set (OpenAI's own guidance). The control is a single
// mode-reveal: pick "Model default", "Temperature", or "Top P". Model default
// sends neither param (both `null` on the wire) — the honest empty state,
// since operators don't expose each model's real defaults, so there is no
// number to show. Picking Temperature or Top P reveals that one slider and
// sends only that param.
//
// The mode is DERIVED from the store (no new persistence): `temperature` set →
// Temperature, `topP` set → Top P, neither → Model default. Mutual exclusion
// is enforced in `pick()`. Bound to stream/text-generation-params.ts.

type SamplingMode = 'default' | 'temperature' | 'topP'

const SAMPLING_MODES: { value: SamplingMode; label: string }[] = [
  { value: 'default', label: 'Model default' },
  { value: 'temperature', label: 'Temperature' },
  { value: 'topP', label: 'Top P' },
]

// Full descriptions for the roomy Settings pane.
const SAMPLING_DESC: Record<SamplingMode, string> = {
  default:
    "The model's own defaults apply — no sampling value is sent. Temperature and Top P shape the same choice, so set at most one.",
  temperature: 'Higher is more random; lower is more focused and deterministic.',
  topP: 'The model samples only the most-likely tokens whose probabilities sum to this value.',
}

// Trimmed default-state line for the narrow composer popover.
const SAMPLING_DEFAULT_DESC_COMPACT = "The model's own defaults apply — no sampling value is sent."

export function TextSettingsControls({ compact = false }: { compact?: boolean }) {
  const temperature = useTemperature()
  const topP = useTopP()

  // Session memory of the last dialed-in values, so toggling to Model default
  // and back restores the value instead of snapping to the init default. Not
  // persisted: choosing Model default writes `null` to the store; the live
  // value lives here for the lifetime of this control.
  const last = useRef<{ temperature: number | null; topP: number | null }>({
    temperature: null,
    topP: null,
  })

  const mode: SamplingMode =
    temperature !== null ? 'temperature' : topP !== null ? 'topP' : 'default'

  // One-time migration of legacy stores that have BOTH params set (possible
  // before the mutual-exclusion rule). Temperature wins; Top P is released
  // (its value kept in session memory so the user can switch to it).
  useEffect(() => {
    if (temperature !== null && topP !== null) {
      last.current.topP = topP
      setTopP(null)
    }
    // Run once on mount — the migration is a one-shot reconciliation. The
    // store helpers are module-level and `temperature`/`topP` are read once
    // intentionally, so an empty dep array is correct here.
  }, [])

  const pick = (next: SamplingMode) => {
    if (next === mode) return
    // Remember whatever is currently dialed in before switching away.
    if (temperature !== null) last.current.temperature = temperature
    if (topP !== null) last.current.topP = topP
    setTemperature(
      next === 'temperature' ? (last.current.temperature ?? TEMPERATURE_RANGE.default) : null,
    )
    setTopP(next === 'topP' ? (last.current.topP ?? TOP_P_RANGE.default) : null)
  }

  const value = mode === 'temperature' ? temperature : mode === 'topP' ? topP : null

  const slider =
    mode === 'temperature' ? (
      <ParamSlider
        testId="temperature"
        label="Temperature"
        range={TEMPERATURE_RANGE}
        value={temperature ?? TEMPERATURE_RANGE.default}
        onChange={setTemperature}
      />
    ) : mode === 'topP' ? (
      <ParamSlider
        testId="top-p"
        label="Top P"
        range={TOP_P_RANGE}
        value={topP ?? TOP_P_RANGE.default}
        onChange={setTopP}
      />
    ) : null

  const valueMeta = (spread: boolean) =>
    value !== null ? (
      <ModeValueMeta
        value={value}
        format={formatValue}
        onClear={() => pick('default')}
        testIdPrefix="text-settings-sampling"
        spread={spread}
      />
    ) : null

  // Narrow composer popover: the three-option segmented control doesn't fit,
  // so the mode picker sits inline with the "Sampling" label as a compact
  // Select. When a mode is active, the value + clear action frame the slider
  // (sitting directly above it) rather than floating in the header detached
  // from the control they belong to.
  if (compact) {
    return (
      <div data-testid="text-settings-controls">
        <SettingRow
          label="Sampling"
          meta={<ModeSelect mode={mode} onPick={pick} />}
          description={mode === 'default' ? SAMPLING_DEFAULT_DESC_COMPACT : undefined}
        >
          {mode !== 'default' ? (
            <div className="flex flex-col gap-1.5">
              {valueMeta(true)}
              {slider}
            </div>
          ) : null}
        </SettingRow>
      </div>
    )
  }

  // Settings pane: segmented picker in the row header, full descriptions, and
  // the "Sent with every request" aside only while a mode is active (Model
  // default sends nothing, so the aside would be false).
  return (
    <div data-testid="text-settings-controls">
      <Fieldset title="Sampling" aside={mode !== 'default' ? 'Sent with every request' : undefined}>
        <ModeRow
          picker={
            <ToggleGroup
              type="single"
              value={mode}
              onValueChange={(v) => {
                // type="single" emits '' on a click that would deselect;
                // ignore it so the group is no-deselect.
                if (v) pick(v as SamplingMode)
              }}
              variant="outline"
              spacing={1}
              data-testid="text-settings-mode-toggle"
              className="w-fit"
            >
              {SAMPLING_MODES.map((m) => (
                <ToggleGroupItem
                  key={m.value}
                  value={m.value}
                  data-testid={`text-settings-mode-${m.value}`}
                  aria-label={m.label}
                >
                  {m.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          }
          meta={valueMeta(false)}
          control={slider}
          description={SAMPLING_DESC[mode]}
        />
      </Fieldset>
    </div>
  )
}

function ModeSelect({
  mode,
  onPick,
}: {
  mode: SamplingMode
  onPick: (mode: SamplingMode) => void
}) {
  return (
    <Select value={mode} onValueChange={(v) => onPick(v as SamplingMode)}>
      {/* w-fit: the trigger sizes to the selection and sits inline beside the
          "Sampling" label. Its right edge is anchored by the row's
          justify-between, so resizing only moves the left edge. */}
      <SelectTrigger data-testid="text-settings-mode-select">
        <SelectValue />
      </SelectTrigger>
      {/* popper + end-align: the menu drops below the trigger and anchors to
          its (stable) right edge, growing left into the popover rather than
          off the right side. Default item-aligned would re-anchor it over the
          selected row, opening up or down depending on the choice. */}
      <SelectContent position="popper" align="end">
        {SAMPLING_MODES.map((m) => (
          <SelectItem key={m.value} value={m.value}>
            {m.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

interface ParamRange {
  min: number
  max: number
  step: number
  default: number
}

function ParamSlider({
  testId,
  label,
  range,
  value,
  onChange,
}: {
  testId: string
  label: string
  range: ParamRange
  value: number
  onChange: (value: number) => void
}) {
  return (
    <Slider
      aria-label={label}
      data-testid={`text-settings-${testId}-slider`}
      min={range.min}
      max={range.max}
      step={range.step}
      value={[value]}
      onValueChange={(next) => onChange(roundToStep(next[0], range))}
    />
  )
}

// Trim float noise from the slider's value to the control's step granularity
// (e.g. 0.30000000000000004 → 0.3) before display and storage.
function roundToStep(value: number, range: ParamRange): number {
  const decimals = (String(range.step).split('.')[1] ?? '').length
  return Number(value.toFixed(decimals))
}

function formatValue(value: number): string {
  return value.toFixed(1)
}
