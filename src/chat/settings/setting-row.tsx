import type { ReactNode } from 'react'

import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'

// Shared Settings grammar. Every pane is generated from these three
// primitives — a Fieldset groups 2–4 related SettingRows under a small
// sentence-case heading, each row is either a block (control under a
// header line) or an inline boolean (Switch on the right), and any
// overridable value renders its current state through ValueMeta. Reference
// theme tokens via utilities; no monospace anywhere.

export function Fieldset({
  title,
  aside,
  children,
  ...rest
}: {
  title: string
  /** A quiet sentence-case guarantee on the heading's right (never a
   *  slogan), e.g. "Stored only on this device". A node for the rare aside
   *  that is a state, not a guarantee. */
  aside?: ReactNode
  children: ReactNode
} & React.ComponentProps<'section'>) {
  return (
    <section className="flex flex-col gap-3.5" {...rest}>
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-[13px] leading-none font-semibold text-foreground">{title}</h3>
        {aside ? (
          <span className="text-right text-[11.5px] leading-none text-muted-foreground">
            {aside}
          </span>
        ) : null}
      </div>
      <div className="flex flex-col gap-4">{children}</div>
    </section>
  )
}

export function SettingRow({
  label,
  description,
  meta,
  inline = false,
  centerControl = false,
  labelFor,
  children,
  ...rest
}: {
  label: ReactNode
  /** Muted, one-idea-per-sentence; capped near 58ch for readability. */
  description?: ReactNode
  /** Right-aligned value/reset on the header line (block rows only). */
  meta?: ReactNode
  /** Booleans only: label + description left, control (a Switch) right. */
  inline?: boolean
  /** Inline rows only: vertically centre the control against the label +
   *  description (a Button beside a two-line label) instead of top-aligning
   *  it with the label (a Switch). */
  centerControl?: boolean
  /** When set, the label becomes a real <label htmlFor> for the control. */
  labelFor?: string
  children?: ReactNode
} & React.ComponentProps<'div'>) {
  const LabelTag = labelFor ? 'label' : 'span'
  const labelEl = (
    <LabelTag
      {...(labelFor ? { htmlFor: labelFor } : {})}
      className="text-sm font-medium text-foreground"
    >
      {label}
    </LabelTag>
  )
  const descEl = description ? (
    <span className="max-w-[58ch] text-[12.5px] leading-[1.55] text-muted-foreground">
      {description}
    </span>
  ) : null

  if (inline) {
    return (
      <div
        className={cn('flex justify-between gap-4', centerControl ? 'items-center' : 'items-start')}
        {...rest}
      >
        <div className="flex min-w-0 flex-col gap-0.5">
          {labelEl}
          {descEl}
        </div>
        <div className={cn('shrink-0', !centerControl && 'pt-0.5')}>{children}</div>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2" {...rest}>
      <div className="flex min-h-7 items-center justify-between gap-2">
        {labelEl}
        {meta ?? null}
      </div>
      {children}
      {descEl}
    </div>
  )
}

// Standardized value + reset. `value` of null/undefined means unset: the
// row shows the (dimmed) default plus a "Default" tag and no Reset.
// A set value shows in foreground weight-500 with a quiet ghost "Reset".
export function ValueMeta<T>({
  value,
  defaultValue,
  format,
  onReset,
  testIdPrefix,
}: {
  value: T | null | undefined
  defaultValue: T
  format?: (value: T) => string
  onReset: () => void
  /** Emits `${prefix}-value`, `${prefix}-default`, `${prefix}-reset`. */
  testIdPrefix?: string
}) {
  const isSet = value !== null && value !== undefined
  const shown = (isSet ? value : defaultValue) as T
  const text = format ? format(shown) : String(shown)
  return (
    <div className="flex items-center gap-2">
      <span
        data-testid={testIdPrefix ? `${testIdPrefix}-value` : undefined}
        className={cn(
          'text-sm tabular-nums',
          isSet ? 'font-medium text-foreground' : 'text-muted-foreground',
        )}
      >
        {text}
        {!isSet ? (
          <span
            data-testid={testIdPrefix ? `${testIdPrefix}-default` : undefined}
            className="ml-1.5 text-xs"
          >
            Default
          </span>
        ) : null}
      </span>
      {isSet ? (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={onReset}
          data-testid={testIdPrefix ? `${testIdPrefix}-reset` : undefined}
          className="text-muted-foreground hover:text-foreground"
        >
          Reset
        </Button>
      ) : null}
    </div>
  )
}

// Toggle-with-optional-config row: a leading icon, an on/off Switch on the
// header line, and — for the features with extra configuration — an always-
// visible config control that sits dimmed and inert while the feature is off.
// This is the shared grammar for the composer's "Tools" family so Web search
// and Image generation read as siblings: each is an icon + switch, and the ones
// with extra config (the image count today; a web-search provider later) show
// it inline beneath the label.
//
// The config is ALWAYS mounted (dimmed, not hidden, while off) so the row's
// height never changes: the composer popover opens upward, anchored at its
// bottom edge, so any height change — whether from toggling the switch or from
// expand/collapse — would grow the popover upward and slide the switch out from
// under the cursor. Keeping the control always visible sidesteps that entirely.
export function ToolToggleRow({
  icon,
  label,
  description,
  checked,
  onCheckedChange,
  switchTestId,
  ariaLabel,
  controlLabel,
  control,
  status,
  ...rest
}: {
  /** Replaces the Switch with a quiet status when the setting is held off
   *  from outside (e.g. "Off in this chat"), so the row doesn't read as
   *  on-but-ignored. The user's own value is untouched. */
  status?: ReactNode
  /** Small leading glyph (auto-sized to ~1rem, muted). */
  icon?: ReactNode
  label: ReactNode
  description?: ReactNode
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  switchTestId?: string
  /** Accessible name for the Switch (defaults to the string label). */
  ariaLabel?: string
  /** Muted sub-label beside the config control, e.g. "Images per request". */
  controlLabel?: ReactNode
  /** The config control shown inline (dimmed while off). Omit for a bare toggle. */
  control?: ReactNode
} & React.ComponentProps<'div'>) {
  const labelText = typeof label === 'string' ? label : undefined

  return (
    <div className="flex flex-col gap-2" {...rest}>
      <div className="flex min-h-7 items-center gap-2.5">
        {icon ? (
          <span
            aria-hidden="true"
            className="shrink-0 text-muted-foreground [&_svg]:size-[1.05rem]"
          >
            {icon}
          </span>
        ) : null}
        <span className="flex-1 text-sm font-medium text-foreground">{label}</span>
        {status ? (
          <span className="text-[12.5px] text-muted-foreground">{status}</span>
        ) : (
          <Switch
            checked={checked}
            onCheckedChange={(value) => onCheckedChange(value === true)}
            data-testid={switchTestId}
            aria-label={ariaLabel ?? labelText}
          />
        )}
      </div>
      {control ? (
        <div
          className={cn(
            'flex items-center justify-between gap-2 transition-opacity',
            // Dimmed while off (space held, no shift on toggle). `inert` (below)
            // is what actually blocks focus + pointer and hides the subtree from
            // assistive tech — this class only handles the visual dimming.
            !checked && 'opacity-40',
          )}
          // React 19 native `inert`: removes the config control (a tabbable
          // SelectTrigger) from the tab order AND the accessibility tree while
          // off, so a keyboard/AT user can't reach a control the row presents as
          // absent. Replaces the old aria-hidden + pointer-events-none pair,
          // which hid it from AT but left it focusable.
          inert={!checked}
        >
          {controlLabel ? (
            <span className="text-[13px] text-muted-foreground">{controlLabel}</span>
          ) : (
            <span />
          )}
          {control}
        </div>
      ) : null}
      {description ? (
        <span className="max-w-[58ch] text-[12.5px] leading-[1.55] text-muted-foreground">
          {description}
        </span>
      ) : null}
    </div>
  )
}

// Mode-reveal row: a mutually-exclusive mode picker occupies the header's
// label slot, the value meta keeps its place on the right, and the revealed
// control + description swap with the mode. Use this when exclusive
// parameters share one knob and no honest default number exists to display
// (the unset state is a named mode, not a fabricated value). Today's sole
// consumer is Text → Sampling. See [[text-generation-params]].
export function ModeRow({
  picker,
  meta,
  control,
  description,
  ...rest
}: {
  /** The mutually-exclusive mode selector (segmented control or select). */
  picker: ReactNode
  /** Right-aligned value + clear-to-default, shown only while a mode is set. */
  meta?: ReactNode
  /** The control the active mode reveals (e.g. a slider); null in the
   *  "no mode" state. */
  control?: ReactNode
  description?: ReactNode
} & React.ComponentProps<'div'>) {
  return (
    <div className="flex flex-col gap-2.5" {...rest}>
      {/* Center + wrap: the picker is taller than a text label, and at
          tighter widths the meta drops below it rather than colliding. */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2.5">
        {picker}
        {meta ?? null}
      </div>
      {control}
      {description ? (
        <span className="max-w-[58ch] text-[12.5px] leading-[1.55] text-muted-foreground">
          {description}
        </span>
      ) : null}
    </div>
  )
}

// The mode-reveal counterpart to ValueMeta: an always-set value (no "Default"
// tag, since the unset state is its own mode) plus a quiet action naming
// where clearing returns — "Use model default" rather than "Reset".
export function ModeValueMeta({
  value,
  format,
  clearLabel = 'Use model default',
  onClear,
  testIdPrefix,
  spread = false,
}: {
  value: number
  format?: (value: number) => string
  clearLabel?: string
  onClear: () => void
  /** Emits `${prefix}-value`, `${prefix}-clear`. */
  testIdPrefix?: string
  /** Stretch to full width, value left / action right — used when the meta
   *  sits above its control (framing a slider) rather than inline in a row
   *  header. */
  spread?: boolean
}) {
  return (
    <div className={cn('flex items-center', spread ? 'w-full justify-between' : 'gap-2')}>
      <span
        data-testid={testIdPrefix ? `${testIdPrefix}-value` : undefined}
        className="text-sm font-medium tabular-nums text-foreground"
      >
        {format ? format(value) : String(value)}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={onClear}
        data-testid={testIdPrefix ? `${testIdPrefix}-clear` : undefined}
        className="text-muted-foreground hover:text-foreground"
      >
        {clearLabel}
      </Button>
    </div>
  )
}
