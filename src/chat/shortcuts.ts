// Single source of truth for the app's keyboard shortcuts.
//
// This module owns the *vocabulary and the display labels*, not the
// wiring: the actual key handlers still live with their features (the
// global chat keydown in `chat-view.tsx`, the sidebar toggle in
// `components/ui/sidebar.tsx`, the per-conversation actions in
// `active-conversation-actions-menu.tsx`, the dev shortcut in
// `diagnostics/keyboard-shortcut.tsx`). Everything that *shows* a
// shortcut — the help popup (`shortcuts-modal.tsx`), the sidebar keycap
// hints, the actions-menu keycaps — reads its label from here, so the
// displayed bindings can never silently drift apart.
//
// When you add or rebind a shortcut, update the entry here and the popup
// updates for free.

// One platform check for the whole app. Prefer the historical
// `navigator.platform` signal, falling back to the UA string for
// engines that have emptied it (and covering iPadOS, which reports
// "MacIntel"). SSR-safe: returns false when there's no navigator.
export const IS_MAC =
  typeof navigator !== 'undefined' &&
  /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent)

export type ShortcutGroup = 'General' | 'Chat' | 'Composer' | 'Developer'

export type ShortcutId =
  | 'search'
  | 'newChat'
  | 'settings'
  | 'modelPicker'
  | 'toggleSidebar'
  | 'shortcutsHelp'
  | 'concealTitles'
  | 'pin'
  | 'rename'
  | 'export'
  | 'branch'
  | 'delete'
  | 'send'
  | 'newline'
  | 'promptHistory'
  | 'cancel'
  | 'diagnostics'

export interface Shortcut {
  id: ShortcutId
  group: ShortcutGroup
  /** Human-readable action, shown in the help popup. */
  description: string
  /** Platform-resolved label rendered verbatim inside a `<kbd>`, e.g.
   *  `⌘K` on macOS, `Ctrl+K` elsewhere. */
  label: string
}

// Ordered rendering order for the help popup's sections.
export const SHORTCUT_GROUPS = ['General', 'Chat', 'Composer', 'Developer'] as const

// Brevity for the label ternaries below.
const M = IS_MAC

export const SHORTCUTS: readonly Shortcut[] = [
  { id: 'search', group: 'General', description: 'Search chats', label: M ? '⌘K' : 'Ctrl+K' },
  { id: 'newChat', group: 'General', description: 'New chat', label: M ? '⌘⇧O' : 'Ctrl+Shift+O' },
  { id: 'settings', group: 'General', description: 'Open settings', label: M ? '⌘,' : 'Ctrl+,' },
  {
    id: 'modelPicker',
    group: 'General',
    description: 'Toggle model picker',
    label: M ? '⌘⇧M' : 'Ctrl+Shift+M',
  },
  {
    id: 'toggleSidebar',
    group: 'General',
    description: 'Toggle sidebar',
    label: M ? '⌘.' : 'Ctrl+.',
  },
  {
    id: 'shortcutsHelp',
    group: 'General',
    description: 'Show keyboard shortcuts',
    label: M ? '⌘/' : 'Ctrl+/',
  },
  {
    id: 'concealTitles',
    group: 'General',
    description: 'Conceal chat titles',
    label: M ? '⌘⇧H' : 'Ctrl+Shift+H',
  },

  {
    id: 'pin',
    group: 'Chat',
    description: 'Pin or unpin chat',
    label: M ? '⌘⇧P' : 'Ctrl+Shift+P',
  },
  { id: 'rename', group: 'Chat', description: 'Rename chat', label: 'F2' },
  {
    id: 'export',
    group: 'Chat',
    description: 'Export chat',
    label: M ? '⌘⇧S' : 'Ctrl+Shift+S',
  },
  {
    id: 'branch',
    group: 'Chat',
    description: 'Branch to a new chat',
    label: M ? '⌘⇧B' : 'Ctrl+Shift+B',
  },
  {
    id: 'delete',
    group: 'Chat',
    description: 'Delete chat',
    label: M ? '⌘⌫' : 'Ctrl+Del',
  },

  { id: 'send', group: 'Composer', description: 'Send message', label: 'Enter' },
  {
    id: 'newline',
    group: 'Composer',
    description: 'New line',
    label: M ? '⇧Enter' : 'Shift+Enter',
  },
  {
    id: 'promptHistory',
    group: 'Composer',
    description: 'Previous / next prompt',
    label: '↑ ↓',
  },
  { id: 'cancel', group: 'Composer', description: 'Stop streaming / cancel edit', label: 'Esc' },

  {
    id: 'diagnostics',
    group: 'Developer',
    description: 'Open diagnostics',
    label: M ? '⌘⇧D' : 'Ctrl+Shift+D',
  },
]

const BY_ID = new Map<ShortcutId, Shortcut>(SHORTCUTS.map((s) => [s.id, s]))

/** The platform-resolved `<kbd>` label for a shortcut, e.g. `⌘K`. */
export function shortcutLabel(id: ShortcutId): string {
  const s = BY_ID.get(id)
  // ShortcutId is a closed union kept in sync with SHORTCUTS, so this is
  // a should-never-happen guard rather than a real runtime branch.
  if (!s) throw new Error(`Unknown shortcut id: ${id}`)
  return s.label
}

/** Shortcuts in a group, in declaration order. */
export function shortcutsByGroup(group: ShortcutGroup): Shortcut[] {
  return SHORTCUTS.filter((s) => s.group === group)
}

function isEditableTarget(el: Element | null): boolean {
  return (
    el instanceof HTMLElement &&
    (el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')
  )
}

/**
 * Whether a keydown should open (toggle) the shortcuts-help popup.
 *
 * `⌘/` (or `Ctrl+/`) fires anywhere — the modifier keeps it clear of
 * typing. A bare `?` fires only when focus is NOT in a text field, so it
 * types normally in the composer and only acts as the help key when the
 * user isn't editing (mirrors GitHub / Gmail / Linear).
 */
export function isShortcutsHelpChord(
  e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey'>,
  activeElement: Element | null,
): boolean {
  if ((e.metaKey || e.ctrlKey) && e.key === '/') return true
  if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key === '?') {
    return !isEditableTarget(activeElement)
  }
  return false
}
