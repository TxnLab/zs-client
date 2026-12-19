import { BookText, Globe } from 'lucide-react'

import { setDocsToolEnabled, useDocsToolEnabled } from '../../stream/docs-tool-toggle'
import { setWebSearchEnabled, useWebSearchEnabled } from '../../stream/web-search-toggle'
import { Fieldset, ToolToggleRow } from './setting-row'
import { ImageToolsControls } from './image-tools-section'

// Host-agnostic Web search control — an on/off Switch, no config dropdown yet
// (a future search-provider picker drops into ToolToggleRow's control slot,
// mirroring the image count). Gates the operator's outbound-web built-in tools
// (zs_web_search / zs_web_read / zs_image_search) together; off keeps queries
// and URLs off the wire on a passthrough operator. Backed by
// stream/web-search-toggle.ts. Uses the live hook so the composer popover and
// the Settings pane stay in sync when both are open.
const WEB_SEARCH_DESC = 'Let the model search the web and open links when the operator supports it.'

/** Why web search is held off in this chat by the connectors taint rule
 *  (connectors/guardrails.ts): it used connectors, or has some on now. */
export interface WebSearchOffInChat {
  reason: 'used' | 'on'
  onNewChat: () => void
}

// `offInChat` swaps the switch for "Off in this chat" while the connectors rule
// holds the tools off, so the row doesn't read as on-but-ignored. The
// switch stays the user's own setting, untouched by the rule, and comes back in
// other chats. Literal-flag gated so the copy folds out of builds without
// connectors.
export function WebSearchControls({
  offInChat = null,
}: { offInChat?: WebSearchOffInChat | null } = {}) {
  const enabled = useWebSearchEnabled()
  const held = enabled ? offInChat : null
  return (
    <>
      <ToolToggleRow
        icon={<Globe />}
        label="Web search"
        description={
          import.meta.env.VITE_ZS_CONNECTORS === '1' && held ? undefined : WEB_SEARCH_DESC
        }
        checked={enabled}
        onCheckedChange={(on) => setWebSearchEnabled(on)}
        switchTestId="settings-web-search-toggle"
        ariaLabel="Web search"
        status={
          import.meta.env.VITE_ZS_CONNECTORS === '1' && held ? (
            <span data-testid="web-search-status">Off in this chat</span>
          ) : undefined
        }
      />
      {import.meta.env.VITE_ZS_CONNECTORS === '1' && held ? (
        <p className="-mt-1 text-xs text-muted-foreground" data-testid="web-search-held-note">
          {held.reason === 'used' ? (
            <>
              This chat used connectors.{' '}
              <button
                type="button"
                className="text-foreground underline underline-offset-2"
                onClick={held.onNewChat}
              >
                New chat
              </button>
            </>
          ) : (
            'Connectors are on in this chat.'
          )}
        </p>
      ) : null}
    </>
  )
}

// Local, on-device docs retrieval — no outbound traffic. When on (default), a
// tool-capable model can call `zerosignal_docs` to look up ZeroSignal platform
// documentation (a bundled BM25 corpus) and the platform system-prompt section
// points at it. Turning it off suppresses both the tool and the pointer, and
// with it the possible extra paid retrieval round. Backed by
// stream/docs-tool-toggle.ts.
const DOCS_TOOL_DESC =
  'Let the model look up ZeroSignal help docs on-device to answer questions about the app.'

export function DocsToolControls() {
  const enabled = useDocsToolEnabled()
  return (
    <ToolToggleRow
      icon={<BookText />}
      label="ZeroSignal docs"
      description={DOCS_TOOL_DESC}
      checked={enabled}
      onCheckedChange={(on) => setDocsToolEnabled(on)}
      switchTestId="settings-docs-tool-toggle"
      ariaLabel="ZeroSignal docs"
    />
  )
}

// Settings → Tools. Groups the web-search, image-generation, and docs toggles so
// they read as one related family (the same set the composer settings popover
// shows). Reset lives only on the composer popover, not here.
export function ToolsSection() {
  return (
    <section data-testid="settings-tools-section" className="flex flex-col gap-5">
      <Fieldset title="Web">
        <WebSearchControls />
      </Fieldset>
      <Fieldset title="Generation">
        <ImageToolsControls />
      </Fieldset>
      <Fieldset title="Docs">
        <DocsToolControls />
      </Fieldset>
    </section>
  )
}
