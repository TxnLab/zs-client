import { SystemPromptControls } from './system-prompt-controls'
import { TextSettingsControls } from './text-settings-controls'

// Settings → Text. The user-editable system prompt (global + platform context)
// leads, above the shared TextSettingsControls ("Sampling" mode-reveal). The
// Sampling controls own their own Fieldset in pane mode — the conditional "Sent
// with every request" aside depends on the active mode, which lives inside the
// controls — so the section is category chrome plus the prompt block. The same
// Sampling controls render compactly in the composer's generation-settings
// popover. See stream/text-generation-params.ts and
export function TextSettingsSection() {
  return (
    <section data-testid="settings-text-section" className="flex flex-col gap-6">
      <SystemPromptControls />
      <TextSettingsControls />
    </section>
  )
}
