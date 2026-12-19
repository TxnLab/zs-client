// The "ZeroSignal" tab in the TanStack devtools panel (`src/routes/__root.tsx`).
//
// The devtools shell mounts above every provider the controls need (the store,
// the onboarding context) and above the chat view's own state, so the tab only
// offers an element. The chat view portals its dev panel into it
// (`DevPanelPortal` in `dev-panel.tsx`), which keeps every control inside the
// tree it reads from. Dev only: the root registers the tab behind the
// `import.meta.env.DEV` literal.
import { useCallback, useSyncExternalStore } from 'react'

let host: HTMLElement | null = null
const listeners = new Set<() => void>()

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange)
  return () => listeners.delete(onChange)
}

export function registerDevPanelHost(el: HTMLElement | null): void {
  if (host === el) return
  host = el
  for (const l of listeners) l()
}

export function useDevPanelHost(): HTMLElement | null {
  return useSyncExternalStore(
    subscribe,
    () => host,
    () => null,
  )
}

export function ZeroSignalDevtoolsTab() {
  const ref = useCallback((el: HTMLDivElement | null) => registerDevPanelHost(el), [])
  return (
    <div className="h-full overflow-auto bg-background p-4 text-sm text-foreground">
      <div ref={ref} />
      <p className="text-xs text-muted-foreground [:not(:empty)+&]:hidden">
        Open a chat to use these controls.
      </p>
    </div>
  )
}
