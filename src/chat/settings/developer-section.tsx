import { Switch } from '@/components/ui/switch'
import {
  setDiagnosticsDiscoverable,
  useDiagnosticsDiscoverable,
} from '../../diagnostics/discoverability'
import { Fieldset, SettingRow } from './setting-row'

// Settings → Developer: the toggle for "Help us debug" discoverability.
// Shown only when `diagnosticsEnabled()`.
export function DeveloperSection() {
  const on = useDiagnosticsDiscoverable()
  return (
    <section data-testid="settings-developer-section" className="flex flex-col gap-3">
      <Fieldset title="Diagnostics">
        <SettingRow
          inline
          label={'Show "Help us debug"'}
          description="Adds a sidebar entry and a Cmd/Ctrl+Shift+D shortcut to /debug. The route stays reachable by URL even when this is off."
        >
          <Switch
            checked={on}
            onCheckedChange={(value) => setDiagnosticsDiscoverable(value === true)}
            data-testid="settings-diagnostics-toggle"
            aria-label='Show "Help us debug"'
          />
        </SettingRow>
      </Fieldset>
    </section>
  )
}
