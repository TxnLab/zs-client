import { useCallback, useRef } from 'react'

import { cn } from '@/lib/utils'
import { formatUsdDown, formatUsdExact, parseUsdAmount } from '../amount'

// The ruler under the approval sheet's amount: it ends at the most the account
// can give, with a notch where the app asked, so the limit is seen and not
// only read. It is a second way to fill the field above it and nothing more.
// It holds no amount of its own: a drag writes text into the field, and
// Approve reads the field.

const CENT = 10_000n

// A tick every seven pixels or so on the narrowest sheet; closer and the
// ruler reads as a grey bar.
const MAX_TICKS = 56

export interface AmountScaleRange {
  /** The lowest amount a drag can reach, in USDC base units. */
  lo: bigint
  /** The ruler's end: the limit as the sheet writes it, so a drag to the end is an amount Approve takes. */
  hi: bigint
  /** One small tick, and one step of a drag or an arrow key. */
  step: bigint
  /** One tall tick. */
  major: bigint
}

/**
 * The ruler for an account that can give up to `max` to a card holding `held`.
 * null when there is nothing to choose between: the account can give no more
 * than the card holds, or less than one step.
 */
export function amountScaleRange(held: bigint, max: bigint): AmountScaleRange | null {
  // "Up to" is the limit rounded down, and the ruler ends at the same figure.
  // From ten million dollars up it is not an amount the field can take, so
  // there is no ruler either.
  const hi = parseUsdAmount(formatUsdDown(max))
  if (hi === null || hi <= 0n) return null
  // 1, 2 or 5 of a power of ten, from a cent up: the smallest that keeps the
  // ticks apart. Sub-cent steps are amounts nobody means to pick.
  let step = CENT
  let lead = 1n
  for (let decade = CENT; hi / step > BigInt(MAX_TICKS); ) {
    if (lead === 1n) lead = 2n
    else if (lead === 2n) lead = 5n
    else {
      lead = 1n
      decade *= 10n
    }
    step = lead * decade
  }
  // A new card starts one step up: an account with nothing in it pays for
  // nothing, and the field still takes a typed 0.
  const lo = held > 0n ? held : step
  if (hi <= lo) return null
  return { lo, hi, step, major: lead === 2n ? step * 5n : step * 10n }
}

/** The amount a point on the ruler stands for: the nearest step, or an end. */
export function snapToScale(raw: bigint, r: AmountScaleRange): bigint {
  if (raw <= r.lo) return r.lo
  if (raw >= r.hi) return r.hi
  const stepped = ((raw + r.step / 2n) / r.step) * r.step
  if (stepped >= r.hi) return r.hi
  // The end is rarely on a step; past halfway to it, the end is nearer.
  if (r.hi - raw < raw - stepped) return r.hi
  return stepped < r.lo ? r.lo : stepped
}

/**
 * What the app asked for, when it is worth a mark on the ruler: an amount this
 * approval can give. Under what the card holds, or over the limit, the mark
 * would sit where no drag reaches; the caption still names the figure.
 */
export function askedMark(cap: bigint | null, held: bigint, max: bigint): bigint | null {
  return cap !== null && cap > 0n && cap >= held && cap <= max ? cap : null
}

/** How far along the ruler an amount sits, as a percentage. */
function along(amount: bigint, r: AmountScaleRange): number {
  const clamped = amount < 0n ? 0n : amount > r.hi ? r.hi : amount
  return Number((clamped * 100_000n) / r.hi) / 1_000
}

/**
 * The ruler before the account has been read: the same height and line, with
 * no needle and no amounts, so the sheet does not jump when the real one
 * replaces it. Its ticks stand for nothing yet, which is why it is one even
 * run of them and takes no pointer or key.
 */
export function AmountScaleLoading({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      data-testid="amount-scale-loading"
      className={cn('relative h-10 shrink-0 animate-pulse', className)}
    >
      {Array.from({ length: 51 }, (_, i) => (
        <span
          key={i}
          className={cn(
            'absolute bottom-0 w-px',
            i % 10 === 0 ? 'bg-foreground/30 h-3.5' : 'bg-foreground/15 h-1.75',
          )}
          style={{ left: `${i * 2}%` }}
        />
      ))}
      <span className="bg-foreground/15 absolute inset-x-0 bottom-0 h-px" />
    </div>
  )
}

export function AmountScale({
  range,
  value,
  asked,
  label,
  disabled = false,
  onChange,
  className,
}: {
  range: AmountScaleRange
  /** The amount the field holds now; null when it is not an amount. */
  value: bigint | null
  /** What the app asked for, marked under the ruler; null when this approval cannot give it. */
  asked: bigint | null
  /** The slider's name; the field above carries the longer one. */
  label: string
  disabled?: boolean
  /** The field's new text. */
  onChange: (amount: string) => void
  className?: string
}) {
  const track = useRef<HTMLDivElement>(null)
  const slider = useRef<HTMLInputElement>(null)

  const shown = value === null ? range.lo : value
  const at = along(shown, range)

  const pick = useCallback((amount: bigint) => onChange(formatUsdExact(amount)), [onChange])

  // The pointer is read against the ruler itself, so the needle lands under
  // it at any width. The range input below keeps the keyboard and assistive
  // technology; its own thumb is not what is dragged.
  const pickAt = useCallback(
    (clientX: number) => {
      const box = track.current?.getBoundingClientRect()
      if (!box || box.width <= 0) return
      const fraction = Math.min(1, Math.max(0, (clientX - box.left) / box.width))
      const raw = (range.hi * BigInt(Math.round(fraction * 100_000))) / 100_000n
      pick(snapToScale(raw, range))
    },
    [pick, range],
  )

  // The input counts in steps, so every value it can hold is one the ruler
  // shows. Its ends are rounded outward and clamped on the way back in, which
  // is how an end that is not on a step is still reached.
  const stepsMin = Number(range.lo / range.step)
  const stepsMax = Number((range.hi + range.step - 1n) / range.step)
  // Only an amount that IS an end sits on the input's end. One between an end
  // and the step beside it sits one in: on the end itself, the arrow key
  // toward that end would change nothing, and the end could not be reached.
  const stepsNow =
    shown >= range.hi
      ? stepsMax
      : shown <= range.lo
        ? stepsMin
        : Math.min(
            stepsMax - 1,
            Math.max(stepsMin + 1, Number((shown + range.step / 2n) / range.step)),
          )

  const ticks: { amount: bigint; major: boolean }[] = []
  for (let amount = 0n; amount <= range.hi; amount += range.step) {
    ticks.push({ amount, major: amount % range.major === 0n })
  }

  return (
    <div
      ref={track}
      data-testid="amount-scale"
      className={cn(
        'relative h-10 shrink-0 touch-pan-y select-none',
        disabled ? 'opacity-60' : 'cursor-ew-resize',
        className,
      )}
      onPointerDown={(e) => {
        if (disabled || e.button !== 0) return
        e.currentTarget.setPointerCapture?.(e.pointerId)
        // Focus stays on the slider, so the arrow keys carry on from a drag.
        slider.current?.focus({ preventScroll: true })
        e.preventDefault()
        pickAt(e.clientX)
      }}
      onPointerMove={(e) => {
        if (disabled || !e.currentTarget.hasPointerCapture?.(e.pointerId)) return
        pickAt(e.clientX)
      }}
    >
      <input
        ref={slider}
        type="range"
        className="peer sr-only"
        aria-label={label}
        // The amount in the field, not the needle's place: a typed amount can
        // sit past either end of the ruler, and it is the one Approve acts on.
        aria-valuetext={value === null ? 'No amount' : `$${formatUsdExact(value)}`}
        min={stepsMin}
        max={stepsMax}
        step={1}
        value={stepsNow}
        disabled={disabled}
        onChange={(e) => {
          const steps = BigInt(Math.round(Number(e.target.value)))
          const amount = steps * range.step
          pick(amount < range.lo ? range.lo : amount > range.hi ? range.hi : amount)
        }}
      />
      {ticks.map(({ amount, major }) => (
        <span
          key={amount.toString()}
          aria-hidden="true"
          className={cn(
            'absolute bottom-0 w-px',
            major ? 'h-3.5' : 'h-1.75',
            amount <= shown ? 'bg-foreground' : major ? 'bg-foreground/45' : 'bg-foreground/25',
          )}
          style={{ left: `${along(amount, range)}%` }}
        />
      ))}
      <span aria-hidden="true" className="bg-foreground/25 absolute inset-x-0 bottom-0 h-px" />
      {asked !== null ? (
        <span
          aria-hidden="true"
          data-testid="amount-scale-asked"
          className="border-b-muted-foreground absolute -bottom-2.25 -ml-[4.5px] size-0 border-x-[4.5px] border-b-[6px] border-x-transparent"
          style={{ left: `${along(asked, range)}%` }}
        />
      ) : null}
      <span
        aria-hidden="true"
        data-testid="amount-scale-needle"
        className="bg-foreground absolute bottom-0 -ml-px h-7.5 w-0.5 rounded-[1px]"
        style={{ left: `${at}%` }}
      />
      <span
        aria-hidden="true"
        className="bg-foreground ring-foreground/15 peer-focus-visible:outline-ring absolute top-0 -ml-1.75 size-3.5 rounded-full ring-4 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-4"
        style={{ left: `${at}%` }}
      />
    </div>
  )
}
