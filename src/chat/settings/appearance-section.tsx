import { useState } from 'react'
import { Monitor, Moon, Sun } from 'lucide-react'

import { Switch } from '@/components/ui/switch'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { getThemePreference, setThemePreference, type ThemePreference } from '../../lib/theme'
import { setConcealTitles, useConcealTitles } from '../../lib/conceal-titles'
import { SettingRow } from './setting-row'
import { VersionRow } from './version-row'

export function AppearanceSection() {
  const [pref, setPref] = useState<ThemePreference>(() => getThemePreference())
  const conceal = useConcealTitles()
  const onChange = (next: string) => {
    // ToggleGroup `type="single"` emits '' on a click that would
    // deselect; ignore it so the group is no-deselect.
    if (next !== 'system' && next !== 'light' && next !== 'dark') return
    setThemePreference(next)
    setPref(next)
  }
  return (
    <section data-testid="settings-appearance-section" className="flex flex-col gap-5">
      <VersionRow />
      {/* Appearance heading hidden for now: alone under Version it clutters the
          pane and reads as confusing. Restore <Fieldset title="Appearance"> (in
          place of this div, which mirrors Fieldset's row spacing) once the
          category has more than one settings group. */}
      <div className="flex flex-col gap-4">
        <SettingRow label="Theme" description="Follows your device unless you choose otherwise.">
          <ToggleGroup
            type="single"
            value={pref}
            onValueChange={onChange}
            variant="outline"
            spacing={1}
            data-testid="settings-appearance-toggle"
            className="w-fit"
          >
            <ToggleGroupItem value="system" aria-label="System theme">
              <Monitor />
              <span>System</span>
            </ToggleGroupItem>
            <ToggleGroupItem value="light" aria-label="Light theme">
              <Sun />
              <span>Light</span>
            </ToggleGroupItem>
            <ToggleGroupItem value="dark" aria-label="Dark theme">
              <Moon />
              <span>Dark</span>
            </ToggleGroupItem>
          </ToggleGroup>
        </SettingRow>
        <SettingRow
          inline
          label="Conceal chat titles in sidebar"
          description="Blurs titles of inactive chats to keep your history private."
        >
          <Switch
            checked={conceal}
            onCheckedChange={(value) => setConcealTitles(value === true)}
            data-testid="settings-conceal-titles-toggle"
            aria-label="Conceal chat titles in sidebar"
          />
        </SettingRow>
      </div>
    </section>
  )
}
