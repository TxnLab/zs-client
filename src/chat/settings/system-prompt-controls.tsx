import { useEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'

import { Textarea } from '@/components/ui/textarea'
import { Switch } from '@/components/ui/switch'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { cn } from '@/lib/utils'

import { loadGlobalUserPrompt, saveGlobalUserPrompt } from '../../state/user-prompt/store'
import {
  setPlatformLayerEnabled,
  usePlatformLayerEnabled,
} from '../../stream/platform-layer-toggle'
import { useDocsToolEnabled } from '../../stream/docs-tool-toggle'
import {
  ZEROSIGNAL_PLATFORM_SECTION,
  ZEROSIGNAL_PLATFORM_SECTION_WITH_DOCS,
  renderActiveModelSection,
} from '../../state/conversation/platform-context'
import { getActiveOperatorBinding } from '../../operators/active-binding'
import { Fieldset, SettingRow } from './setting-row'

// The user-editable system prompt + platform-context controls, rendered in
// Settings → Text above Sampling. Edits the profile-global user prompt (the
// encrypted default that rides as `<user_instructions>`, unless a per-
// conversation override from the composer replaces it), plus the platform-layer
// toggle and — tucked behind a disclosure so the pane stays light — the verbatim
// text ZeroSignal injects (inspectability).

function WireBlock({ text, muted = false }: { text: string; muted?: boolean }) {
  return (
    <pre
      className={cn(
        'max-w-full overflow-x-auto rounded-lg border border-input bg-input/20 px-3 py-2.5',
        'text-[11.5px] leading-normal whitespace-pre-wrap',
        muted ? 'text-muted-foreground/50' : 'text-muted-foreground',
      )}
    >
      {text}
    </pre>
  )
}

export function SystemPromptControls() {
  const platformEnabled = usePlatformLayerEnabled()
  const docsToolEnabled = useDocsToolEnabled()
  const [prompt, setPrompt] = useState('')
  const [loaded, setLoaded] = useState(false)
  const savedRef = useRef('')

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const value = await loadGlobalUserPrompt()
      if (cancelled) return
      setPrompt(value)
      savedRef.current = value
      setLoaded(true)
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const commit = () => {
    if (!loaded) return
    if (prompt === savedRef.current) return
    savedRef.current = prompt
    void saveGlobalUserPrompt(prompt).catch((err) => {
      console.error('[zs/user-prompt] failed to save global prompt', err)
    })
  }

  const binding = getActiveOperatorBinding()
  const activeModelSample = binding ? renderActiveModelSection(binding) : null
  // Show the platform variant actually in effect: the docs-aware one when the
  // zerosignal_docs tool would be offered this turn (toggle on + a tool-capable
  // active model — same predicate as the send path), else the base variant.
  const docsToolOffered = docsToolEnabled && binding?.modelInfo?.toolUse !== false
  const platformText = docsToolOffered
    ? ZEROSIGNAL_PLATFORM_SECTION_WITH_DOCS
    : ZEROSIGNAL_PLATFORM_SECTION

  return (
    <>
      <Fieldset title="System prompt" aside="Encrypted on this device">
        <SettingRow
          label="Global"
          labelFor="global-user-prompt"
          description="Sent with every new chat. Override it for a single chat from the composer."
        >
          <Textarea
            id="global-user-prompt"
            data-testid="global-user-prompt-input"
            className="min-h-32"
            placeholder="Give the model standing instructions — role, tone, preferences…"
            value={prompt}
            disabled={!loaded}
            onChange={(e) => setPrompt(e.target.value)}
            onBlur={commit}
          />
        </SettingRow>
      </Fieldset>

      <Fieldset title="Platform context">
        <SettingRow
          inline
          label="Send platform context"
          description="Lets the model answer questions about ZeroSignal. Model details always ride."
        >
          <Switch
            checked={platformEnabled}
            onCheckedChange={(v) => setPlatformLayerEnabled(v === true)}
            data-testid="settings-platform-layer-toggle"
            aria-label="Send platform context"
          />
        </SettingRow>

        <Collapsible className="flex flex-col gap-3">
          <CollapsibleTrigger
            data-testid="inspectability-disclosure"
            className="group flex items-center gap-1.5 self-start text-[12.5px] font-medium text-muted-foreground hover:text-foreground"
          >
            <ChevronDown
              className="size-3.5 transition-transform group-data-[state=open]:rotate-180"
              aria-hidden="true"
            />
            Show what ZeroSignal sends
          </CollapsibleTrigger>
          <CollapsibleContent className="flex flex-col gap-3">
            <WireBlock text={platformText} muted={!platformEnabled} />
            {activeModelSample ? (
              <WireBlock text={activeModelSample} />
            ) : (
              <p className="text-[12px] leading-normal text-muted-foreground">
                Start a chat to see the active-model context.
              </p>
            )}
          </CollapsibleContent>
        </Collapsible>
      </Fieldset>
    </>
  )
}
