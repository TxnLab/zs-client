import { SlidersHorizontal } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Separator } from '@/components/ui/separator'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import {
  DEFAULT_MAX_IMAGES_PER_REQUEST,
  setMaxImagesPerRequest,
  useMaxImagesPerRequest,
} from '../stream/image-tool-budget'
import { setWebSearchEnabled, useWebSearchEnabled } from '../stream/web-search-toggle'
import { setDocsToolEnabled, useDocsToolEnabled } from '../stream/docs-tool-toggle'
import { setTemperature, setTopP, useTemperature, useTopP } from '../stream/text-generation-params'
import { setReasoningEffort, useReasoningEffort } from '../stream/reasoning-effort'
import { ImageToolsControls } from './settings/image-tools-section'
import {
  DocsToolControls,
  WebSearchControls,
  type WebSearchOffInChat,
} from './settings/web-tools-section'
import { TextSettingsControls } from './settings/text-settings-controls'
import { ReasoningControls } from './settings/reasoning-controls'
import { ConversationSystemPromptControl } from './composer-system-prompt-control'

// Composer generation-settings trigger + popover. A ghost icon button in the
// composer's left control group opens a popover showing the settings that
// correspond to the selected model's capabilities. Reuses the same
// host-agnostic controls the Settings modal renders, so the two surfaces stay
// in sync (both read/write the same per-profile keyed storage).
//
// The composer derives capability flags from the selected model (Auto mode
// renders no trigger at all — that surface gets its own settings affordance
// later — so the composer gates on autoMode before mounting this component):
//   - `showWebSearch`  — a chat (/v1/responses) turn whose model supports tools
//     and whose operator advertises an outbound-web tool.
//   - `showImageTools` — a chat turn whose model offers the in-loop
//     zs_image_generation / zs_image_edit tools (the per-request image budget).
//   - `showText`       — Temperature / Top P, which apply to any text/stream turn.
// All three are chat-path concerns: a dedicated image-output model (served via
// /v1/images/*, e.g. zimage) uses none of them — its image count is fixed at
// n=1 and it runs no tool loop or sampling knobs — so the composer passes
// `disabled` and the trigger is inert rather than showing settings that do
// nothing. Tools lead; Sampling (advanced) sits last.
export function ComposerSettingsPopover({
  showText,
  showWebSearch,
  showImageTools,
  showReasoning = false,
  reasoningEfforts,
  reasoningDefaultEffort,
  showDocsTool = false,
  showUserPrompt = false,
  pendingUserPrompt,
  webSearchOffInChat = null,
  disabled = false,
  className,
}: {
  showText: boolean
  showWebSearch: boolean
  showImageTools: boolean
  /** Why the Web search row's tools won't ride this turn despite the switch —
   *  the connectors exfiltration rule (connectors/guardrails.ts). */
  webSearchOffInChat?: WebSearchOffInChat | null
  /** The bound model advertises a reasoning capability with an effort taxonomy
   *  (`modelInfo.reasoning.allowedEfforts`), so the popover offers a depth
   *  selector. */
  showReasoning?: boolean
  /** The model's advertised effort options — required (non-empty) when
   *  `showReasoning`. */
  reasoningEfforts?: string[]
  /** The model's advertised default depth, if any — annotates the "Auto" option. */
  reasoningDefaultEffort?: string
  /** Client-executed docs retrieval — shown on a chat turn whose model supports
   *  tools (no operator advertisement needed, it's on-device). */
  showDocsTool?: boolean
  /** The per-conversation system-prompt override editor (chat path). Its empty
   *  state falls back to the global prompt. */
  showUserPrompt?: boolean
  /** On a brand-new chat (no conversation yet), the composer owns the override
   *  draft here and seeds it onto the conversation at first send. Absent for an
   *  existing conversation (the control reads/writes the stored override). */
  pendingUserPrompt?: { value: string; onChange: (value: string) => void }
  /** No applicable settings for the selected model — render the trigger inert
   *  (greyed) instead of hiding it, so its neighbours (the model picker) don't
   *  shift. */
  disabled?: boolean
  /** Merged onto the trigger button — lets the composer strip tune the
   *  trigger's spacing against its neighbours. */
  className?: string
}) {
  // Inert state: a disabled native button swallows pointer events, so the
  // Tooltip trigger rides a span wrapper (standard pattern) to keep the "why"
  // hoverable. No Popover — there is nothing to open.
  if (disabled) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className={cn('inline-flex', className)}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Settings"
              disabled
              data-testid="composer-settings-trigger"
              className="rounded-full text-muted-foreground"
            >
              <SlidersHorizontal className="size-4" aria-hidden="true" />
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={2}>
          No settings for this model
        </TooltipContent>
      </Tooltip>
    )
  }

  const showTools = showWebSearch || showImageTools || showDocsTool
  return (
    <SettingsPopover
      showText={showText}
      showWebSearch={showWebSearch}
      showImageTools={showImageTools}
      showReasoning={showReasoning}
      reasoningEfforts={reasoningEfforts}
      reasoningDefaultEffort={reasoningDefaultEffort}
      showDocsTool={showDocsTool}
      showUserPrompt={showUserPrompt}
      pendingUserPrompt={pendingUserPrompt}
      webSearchOffInChat={webSearchOffInChat}
      showTools={showTools}
      className={className}
    />
  )
}

// Split from the exported component so the setting hooks (Reset applicability)
// run only on the interactive path — the `disabled` early-return above renders
// no popover and must not call hooks conditionally.
function SettingsPopover({
  showText,
  showWebSearch,
  showImageTools,
  showReasoning,
  reasoningEfforts,
  reasoningDefaultEffort,
  showDocsTool,
  showUserPrompt,
  pendingUserPrompt,
  webSearchOffInChat,
  showTools,
  className,
}: {
  showText: boolean
  showWebSearch: boolean
  showImageTools: boolean
  webSearchOffInChat: WebSearchOffInChat | null
  showReasoning: boolean
  reasoningEfforts?: string[]
  reasoningDefaultEffort?: string
  showDocsTool: boolean
  showUserPrompt: boolean
  pendingUserPrompt?: { value: string; onChange: (value: string) => void }
  showTools: boolean
  className?: string
}) {
  const webEnabled = useWebSearchEnabled()
  const docsEnabled = useDocsToolEnabled()
  const maxImages = useMaxImagesPerRequest()
  const temperature = useTemperature()
  const topP = useTopP()
  const reasoningEffort = useReasoningEffort()

  // Reset is offered only when a SHOWN setting sits off its default, and clears
  // just those: web search + docs tool back on, image budget back to the default
  // count, sampling to model default, reasoning effort back to Auto. The
  // controls read the same stores via hooks, so they reflect the reset
  // immediately.
  //
  // Reasoning gates on the stored effort being APPLICABLE to the bound model
  // (advertised in `reasoningEfforts`), matching what ReasoningControls shows:
  // a value carried over from a different model renders as Auto, so it must not
  // light up Reset. The stale value is intentionally left in the store (it's
  // restored when the user switches back to a compatible model — the same
  // session-memory behaviour as sampling), so this is a display-consistency
  // gate, not a data-clearing one.
  const canReset =
    (showWebSearch && !webEnabled) ||
    (showDocsTool && !docsEnabled) ||
    (showImageTools && maxImages !== DEFAULT_MAX_IMAGES_PER_REQUEST) ||
    (showText && (temperature !== null || topP !== null)) ||
    (showReasoning &&
      reasoningEffort !== null &&
      (reasoningEfforts?.includes(reasoningEffort) ?? false))
  const onReset = () => {
    if (showWebSearch) setWebSearchEnabled(true)
    if (showDocsTool) setDocsToolEnabled(true)
    if (showImageTools) setMaxImagesPerRequest(DEFAULT_MAX_IMAGES_PER_REQUEST)
    if (showText) {
      setTemperature(null)
      setTopP(null)
    }
    if (showReasoning) setReasoningEffort(null)
  }

  return (
    <Popover>
      {/* Tooltip + Popover share the one trigger button (both asChild compose
          onto it). Relies on an ancestor TooltipProvider — the composer strip
          supplies one. */}
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Settings"
              data-testid="composer-settings-trigger"
              className={cn('rounded-full text-muted-foreground hover:text-foreground', className)}
            >
              <SlidersHorizontal className="size-4" aria-hidden="true" />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={2}>
          Settings
        </TooltipContent>
      </Tooltip>
      {/* Opens upward by default — the composer sits low in the viewport, so
          there's more room above. Radix flips it back down on collision. A
          defined border + extra offset lift it off the composer surface it
          now floats over (the popover's faint default ring blends into the
          near-black composer in dark mode). Scoped here so other popovers keep
          the lighter ring. `max-h` + scroll keeps a many-section popover from
          overflowing short viewports (headroom for future settings too). */}
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        data-testid="composer-settings-popover"
        className="max-h-[min(70vh,32rem)] w-80 overflow-y-auto border border-border"
      >
        {/* A neutral umbrella title in every modality — each section heads
            itself ("Sampling" / "Web search" / "Image generation") so the
            title never doubles as a section label. Tools lead; Sampling
            (advanced, rarely touched) sits last. Reset appears only when a
            shown setting is off its default. */}
        <div className="flex items-center justify-between gap-2">
          <PopoverTitle className="font-heading">Settings</PopoverTitle>
          {canReset ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={onReset}
              data-testid="composer-settings-reset"
              className="-mr-1 h-auto px-1.5 py-0.5 text-muted-foreground hover:text-foreground"
            >
              Reset
            </Button>
          ) : null}
        </div>
        <div className="flex flex-col gap-5">
          {/* Order: Tools → System prompt → Sampling. Separators only between
              adjacent groups that are both present. */}
          {showWebSearch ? <WebSearchControls offInChat={webSearchOffInChat} /> : null}
          {showImageTools ? <ImageToolsControls compact /> : null}
          {showDocsTool ? <DocsToolControls /> : null}
          {showUserPrompt && showTools ? <Separator /> : null}
          {showUserPrompt ? <ConversationSystemPromptControl pending={pendingUserPrompt} /> : null}
          {/* Reasoning + Sampling are one "generation" group — a single
              separator fronts them, and they sit together with no divider
              between. */}
          {(showReasoning || showText) && (showTools || showUserPrompt) ? <Separator /> : null}
          {showReasoning ? (
            <ReasoningControls
              efforts={reasoningEfforts ?? []}
              defaultEffort={reasoningDefaultEffort}
            />
          ) : null}
          {showText ? <TextSettingsControls compact /> : null}
        </div>
      </PopoverContent>
    </Popover>
  )
}
