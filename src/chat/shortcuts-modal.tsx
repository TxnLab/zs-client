import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { diagnosticsEnabled } from '../diagnostics/enabled'
import { useDiagnosticsDiscoverable } from '../diagnostics/discoverability'
import { SHORTCUT_GROUPS, shortcutLabel, shortcutsByGroup } from './shortcuts'

// Suppress Radix's auto-focus-first-element on open (matches
// SettingsModal): the list is read-only, so there's nothing to focus.
// Focus enters on first Tab, keeping keyboard access reachable.
const preventAutoFocus = (event: Event) => event.preventDefault()

// Shared keycap styling, matching the sidebar / actions-menu hints.
const KEYCAP =
  'shrink-0 rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 font-sans text-xs leading-none text-foreground/70'

/**
 * The keyboard-shortcuts help popup. Controlled by the chat surface,
 * which opens it on `⌘/` / `?` (see `./shortcuts` + `chat-view.tsx`) and
 * from the sidebar profile menu. Lists every shortcut from the registry,
 * grouped by section; the Developer group only appears when the
 * diagnostics surface is discoverable, so we never advertise a hidden
 * route.
 */
export function ShortcutsModal({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  // Call the hook unconditionally (Rules of Hooks), then gate on the
  // build-time availability flag.
  const diagnosticsDiscoverable = useDiagnosticsDiscoverable()
  const showDeveloper = diagnosticsEnabled() && diagnosticsDiscoverable
  const groups = SHORTCUT_GROUPS.filter((g) => g !== 'Developer' || showDeveloper)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onOpenAutoFocus={preventAutoFocus}
        className="sm:max-w-lg"
        data-testid="shortcuts-modal"
      >
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>
            Press <kbd className={KEYCAP}>{shortcutLabel('shortcutsHelp')}</kbd> anytime to reopen
            this list.
          </DialogDescription>
        </DialogHeader>

        <div className="-mr-2 flex max-h-[60vh] flex-col gap-5 overflow-y-auto pr-2">
          {groups.map((group) => (
            <section key={group} aria-label={group}>
              <h3 className="mb-1 px-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                {group}
              </h3>
              <ul className="flex flex-col">
                {shortcutsByGroup(group).map((s) => (
                  <li
                    key={s.id}
                    className="flex items-center justify-between gap-4 rounded-md px-1 py-1.5"
                  >
                    <span className="text-sm text-foreground">{s.description}</span>
                    <kbd className={KEYCAP}>{s.label}</kbd>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}
