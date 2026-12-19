// The chat view's developer controls, shown in the "ZeroSignal" devtools tab
// (`devtools-host.tsx`) instead of above the thread. Dev only: the chat view
// renders it behind the `import.meta.env.DEV` literal, so a build drops it.
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'

import type { ErrorBucket, ErrorPayload } from '../../stream/error-catalog'
import { useDevPanelHost } from './devtools-host'
import {
  DevErrorInjector,
  DevErrorStatePreview,
  DevPanelSection,
  DevRequestInspector,
  DevTerminalInjector,
} from './error-tools'
import { DevOnboardingReset } from './onboarding-reset'

export function DevPanelPortal({
  contextMeter,
  error,
  errorBucket,
  errorSurfaceVisible,
  onDismissError,
}: {
  contextMeter: ReactNode
  error: ErrorPayload | null
  errorBucket: ErrorBucket | null
  errorSurfaceVisible: boolean
  onDismissError: () => void
}) {
  const host = useDevPanelHost()
  if (host === null) return null
  return createPortal(
    <div data-testid="dev-panel" className="grid max-w-3xl">
      <DevPanelSection title="Context window">
        {contextMeter ?? <p className="text-xs text-muted-foreground">No model selected.</p>}
      </DevPanelSection>
      <DevPanelSection title="Inject a server error">
        <DevErrorInjector />
      </DevPanelSection>
      <DevPanelSection title="End the running stream">
        <DevTerminalInjector />
      </DevPanelSection>
      <DevPanelSection title="Error state">
        <DevErrorStatePreview
          payload={error}
          bucket={errorBucket}
          surfaceVisible={errorSurfaceVisible}
          onDismiss={onDismissError}
        />
      </DevPanelSection>
      <DevPanelSection title="Last /v1/responses request">
        <DevRequestInspector />
      </DevPanelSection>
      <DevPanelSection title="Onboarding">
        <DevOnboardingReset />
      </DevPanelSection>
    </div>,
    host,
  )
}
