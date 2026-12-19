// Fires when a "start a new chat" entry point wants the composer textarea
// focused. The two call sites — the sidebar New Chat button and the
// Cm/Ctrl+Shift+O hotkey — dispatch this after navigating to /chat/new;
// the composer in chat-view subscribes and calls `.focus()`. Auth-driven
// navigation to /chat/new does NOT dispatch, so post-login the empty-state
// seat opens unfocused.
export const FOCUS_COMPOSER_EVENT = 'zs:focus-composer'

export function requestComposerFocus(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event(FOCUS_COMPOSER_EVENT))
}
