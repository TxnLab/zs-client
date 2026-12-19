import { useState } from 'react'

import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  getInactivityPosture,
  setInactivityPosture,
  type InactivityPosture,
} from '../../auth/inactivity-posture'
import {
  INACTIVITY_DURATION_PRESETS_MS,
  formatInactivityDurationLabel,
  getInactivityDurationMs,
  setInactivityDurationMs,
} from '../../auth/inactivity-duration'
import { Fieldset, SettingRow } from './setting-row'

export function InactivitySection() {
  const [posture, setPosture] = useState<InactivityPosture>(() => getInactivityPosture())
  const [durationMs, setDurationMs] = useState<number>(() => getInactivityDurationMs())
  const onChange = (next: string) => {
    if (next !== 'lock' && next !== 'logout') return
    setInactivityPosture(next)
    setPosture(next)
  }
  const onDurationChange = (next: string) => {
    const parsed = Number.parseInt(next, 10)
    if (!Number.isFinite(parsed)) return
    setInactivityDurationMs(parsed)
    setDurationMs(parsed)
  }
  return (
    <section data-testid="settings-inactivity-section" className="flex flex-col gap-3">
      <Fieldset title="Inactivity">
        <SettingRow
          label="Time out after"
          description="Counted from your last interaction, on this device."
        >
          <Select value={String(durationMs)} onValueChange={onDurationChange}>
            <SelectTrigger data-testid="settings-inactivity-duration-select" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {INACTIVITY_DURATION_PRESETS_MS.map((ms) => (
                <SelectItem key={ms} value={String(ms)}>
                  {formatInactivityDurationLabel(ms)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingRow label="Then">
          <RadioGroup
            value={posture}
            onValueChange={onChange}
            data-testid="settings-inactivity-radio"
            className="gap-3"
          >
            <PostureOption
              value="lock"
              label="Lock the session"
              description="Locks the app but keeps your session on this device. Unlock with your passkey to return exactly where you left off."
            />
            <PostureOption
              value="logout"
              label="End the session"
              description="Fully signs you out and removes the saved session from this device. Your chats stay encrypted here; sign in with your passkey to return to them."
            />
          </RadioGroup>
        </SettingRow>
      </Fieldset>
    </section>
  )
}

function PostureOption({
  value,
  label,
  description,
}: {
  value: InactivityPosture
  label: string
  description: string
}) {
  const id = `inactivity-${value}`
  return (
    <label
      htmlFor={id}
      className="flex cursor-pointer items-start gap-3 rounded-xl border border-border bg-transparent px-3.5 py-3 transition-colors hover:bg-muted/40 has-data-[state=checked]:border-foreground/40 has-data-[state=checked]:bg-muted/40"
    >
      <RadioGroupItem id={id} value={value} className="mt-1" />
      <span className="flex flex-col gap-0.5">
        <span className="text-sm text-foreground">{label}</span>
        <span className="text-[12.5px] leading-[1.55] text-muted-foreground">{description}</span>
      </span>
    </label>
  )
}
