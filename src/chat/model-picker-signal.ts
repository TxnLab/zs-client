// Fires when a global entry point wants to toggle the model picker
// open/closed. The only call site today is the Cmd/Ctrl+Shift+M hotkey in
// ChatViewLayout — which lives in the layout, a PARENT of the routed
// <Chat> subtree where the picker actually renders — so the two are
// decoupled through a window event rather than a shared ref. This mirrors
// composer-focus-signal.ts. When no picker is mounted (a non-chat route,
// or the picker is disabled mid-stream) the dispatch is a harmless no-op.
export const TOGGLE_MODEL_PICKER_EVENT = 'zs:toggle-model-picker'

export function requestModelPickerToggle(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event(TOGGLE_MODEL_PICKER_EVENT))
}
