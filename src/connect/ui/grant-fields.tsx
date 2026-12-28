// The fields that set a grant's or a secret's limits, shared by the dialogs of
// the user's own grants. Each holds text or a choice, and its reader (limitOf,
// expiryOf, slotsOf) turns that into what the contract takes.

import { CircleAlert } from 'lucide-react'
import type { ReactNode } from 'react'

import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

import { dateOf } from '../agent-row-copy'
import { parseUsdAmount } from '../amount'
import { NO_LIMIT } from '../grant-plan'

const DAY = 86_400

/** How long from now, in days; 'never'; or 'keep' for the date there is. */
export type ExpiryChoice = '7' | '30' | '90' | '365' | 'never' | 'keep'

const EXPIRY_LABEL: Record<Exclude<ExpiryChoice, 'keep'>, string> = {
  '7': 'In 7 days',
  '30': 'In 30 days',
  '90': 'In 90 days',
  '365': 'In a year',
  never: 'Never',
}

/** Unix seconds for a choice, counted from `nowMs`. `current` is what 'keep' keeps. */
export function expiryOf(choice: ExpiryChoice, current: bigint, nowMs: number): bigint {
  if (choice === 'keep') return current
  if (choice === 'never') return NO_LIMIT
  return BigInt(Math.floor(nowMs / 1000) + Number(choice) * DAY)
}

/**
 * An optional limit in dollars: NO_LIMIT while the field is empty, and null for
 * what is no amount, or is nothing, which the contract takes for no limit's
 * opposite and refuses.
 */
export function limitOf(text: string): bigint | null {
  if (text.trim() === '') return NO_LIMIT
  const amount = parseUsdAmount(text)
  return amount !== null && amount > 0n ? amount : null
}

/** The most requests at once a grant can be made for: about 2.3 ALGO of deposit. */
export const MAX_SLOTS = 20

/** Null for what isn't a whole number from 1 to `max`. */
export function slotsOf(text: string, max: number = MAX_SLOTS): bigint | null {
  if (!/^\d{1,4}$/.test(text.trim())) return null
  const slots = Number(text)
  return slots >= 1 && slots <= max ? BigInt(slots) : null
}

/** A label, its field, and one line under it. */
export function Field({
  id,
  label,
  hint,
  children,
}: {
  id: string
  label: string
  hint?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? (
        <p
          id={`${id}-hint`}
          className="text-muted-foreground text-[12.5px] leading-4.5 tabular-nums"
        >
          {hint}
        </p>
      ) : null}
    </div>
  )
}

export function UsdField({
  id,
  label,
  hint,
  value,
  onChange,
  invalid,
  disabled = false,
  placeholder,
}: {
  id: string
  label: string
  hint?: ReactNode
  value: string
  onChange: (text: string) => void
  invalid: boolean
  disabled?: boolean
  placeholder?: string
}) {
  return (
    <Field id={id} label={label} hint={hint}>
      <div className="relative">
        <span
          aria-hidden="true"
          className="text-muted-foreground pointer-events-none absolute inset-y-0 left-3 flex items-center"
        >
          $
        </span>
        <Input
          id={id}
          className="pl-6 tabular-nums"
          inputMode="decimal"
          autoComplete="off"
          aria-describedby={hint ? `${id}-hint` : undefined}
          aria-invalid={invalid}
          disabled={disabled}
          placeholder={placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
    </Field>
  )
}

export function ExpiryField({
  id,
  label,
  value,
  onChange,
  current,
}: {
  id: string
  label: string
  value: ExpiryChoice
  onChange: (choice: ExpiryChoice) => void
  /** The expiry to offer keeping; absent for something new. */
  current?: bigint
}) {
  const kept = current === undefined ? null : dateOf(current)
  return (
    <Field id={id} label={label}>
      <Select value={value} onValueChange={(next) => onChange(next as ExpiryChoice)}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {current !== undefined ? (
            <SelectItem value="keep">{kept === null ? 'Never' : `On ${kept}`}</SelectItem>
          ) : null}
          {Object.entries(EXPIRY_LABEL)
            // The date there is already says never.
            .filter(([choice]) => !(choice === 'never' && current !== undefined && kept === null))
            .map(([choice, text]) => (
              <SelectItem key={choice} value={choice}>
                {text}
              </SelectItem>
            ))}
        </SelectContent>
      </Select>
    </Field>
  )
}

export function SlotsField({
  id,
  hint,
  value,
  onChange,
  invalid,
  disabled,
}: {
  id: string
  hint: ReactNode
  value: string
  onChange: (text: string) => void
  invalid: boolean
  disabled?: boolean
}) {
  return (
    <Field id={id} label="Requests at once" hint={hint}>
      <Input
        id={id}
        disabled={disabled}
        className="tabular-nums"
        inputMode="numeric"
        autoComplete="off"
        aria-describedby={`${id}-hint`}
        aria-invalid={invalid}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  )
}

export function ErrorLine({ children, urgent }: { children: string; urgent: boolean }) {
  return (
    <p
      role={urgent ? 'alert' : undefined}
      className="text-destructive flex gap-2 text-[13.5px] leading-4.75"
    >
      <CircleAlert className="mt-px size-4 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  )
}
