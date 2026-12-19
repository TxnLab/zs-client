import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import { useParams, useRouter } from '@tanstack/react-router'
import { Download, MoreHorizontal, Pencil, Pin, PinOff, Split, Trash2 } from 'lucide-react'

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  conversationDeleted,
  conversationPinned,
  conversationRenamed,
  conversationUnpinned,
  conversationSelectors,
  selectMessagesForConversation,
} from '../state/conversation/slice'
import { forkConversation } from '../state/conversation/actions'
import { requestComposerFocus } from './composer-focus-signal'
import { IS_MAC, shortcutLabel } from './shortcuts'
import { DeleteConversationDialog } from './delete-conversation-dialog'
import { ExportConversationDialog } from './export-conversation-dialog'
import { exportConversationAsMarkdown } from './export-conversation-markdown'
import { RenameConversationDialog } from './rename-conversation-dialog'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useCodec } from '../state/provider'
import type { AppDispatch, RootState } from '../state/store'

// Active-conversation action shortcut labels, sourced from the shortcuts
// registry (`./shortcuts`) so they stay in lockstep with the help popup.
// These bindings dodge the app's existing hotkeys (⌘K search / ⌘, settings
// / ⌘⇧O new chat / ⌘. sidebar) and common browser bindings. Rename uses F2
// (the OS-standard rename key); the rest are ⌘⇧-letter combos, except
// Delete which mirrors Finder's ⌘⌫ move-to-trash.
const PIN_SHORTCUT_LABEL = shortcutLabel('pin')
const RENAME_SHORTCUT_LABEL = shortcutLabel('rename')
const EXPORT_SHORTCUT_LABEL = shortcutLabel('export')
const BRANCH_SHORTCUT_LABEL = shortcutLabel('branch')
const DELETE_SHORTCUT_LABEL = shortcutLabel('delete')

// Right-aligned shortcut hint, styled as a soft keycap to match the sidebar's
// New Chat / Search / Settings hints. Hidden below `lg` — touch users are
// unlikely to have a keyboard, and this menu is their only path to the actions.
//
// Color is a *translucent* foreground rather than a solid gray: against the
// dark menu it reads neutral, and when the Delete row lights up red on hover
// the row background bleeds through, tinting the keycap red — no destructive
// special-case, and no gray-on-red clash. Locked with `!` so the parent item's
// `focus:**:text-accent-foreground` rule can't recolor it opaque on hover.
function MenuShortcut({ children }: { children: ReactNode }) {
  return (
    <kbd className="ml-auto rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 font-sans text-xs leading-none text-foreground/55! max-lg:hidden">
      {children}
    </kbd>
  )
}

// Corner actions menu for the ACTIVE conversation — pin / rename / export /
// delete — anchored in the chat surface's top-right pill (next to New Chat)
// at all sizes. On `< lg` it's the only path to these actions: the per-row
// sidebar kebab menus are suppressed there (always-visible reads as clutter
// on touch, and hover-reveal is unreachable). Renders nothing when there's no
// active conversation (e.g. the /chat/new empty state).
export function ActiveConversationActionsMenu() {
  const dispatch = useDispatch<AppDispatch>()
  const router = useRouter()
  const codec = useCodec()
  // Resolve the conversation from the route's `$id` rather than the async
  // `currentConversationId`. All conversation entities are hydrated at
  // startup, so the route id resolves on the same tick the route commits —
  // the menu appears together with New Chat instead of popping in a frame
  // later, once `currentConversationSet` lands.
  const params = useParams({ strict: false })
  const routeId = typeof params.id === 'string' ? params.id : undefined
  const conversation = useSelector((s: RootState) =>
    routeId ? (conversationSelectors.selectById(s, routeId) ?? null) : null,
  )

  const [menuOpen, setMenuOpen] = useState(false)
  // Snapshot the pinned state when the menu opens, so the Pin/Unpin label
  // doesn't flip to its opposite mid-close: the toggle dispatches instantly
  // but the menu fades out over ~150ms. Refreshed on each open.
  const [pinnedSnapshot, setPinnedSnapshot] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [includeImages, setIncludeImages] = useState(false)
  // Stashes the confirm-bypass modifier from the Delete item's `onClick` so
  // its `onSelect` (no modifier state) can read it. Radix composes the user
  // `onClick` before firing `onSelect`.
  const deleteBypassRef = useRef(false)

  const id = conversation?.id
  const title = conversation?.title ?? null
  const displayTitle = title ?? 'New chat'
  const isPinned = conversation?.pinnedAt != null

  // Tail-fork inputs. `lastAssistantId` is derived inside the selector so the
  // read returns a stable primitive (string | null) rather than a fresh array
  // each render (`selectMessagesForConversation` is unmemoized by design).
  // Fork is disabled while a stream is in flight or the conversation has no
  // assistant message to fork at.
  const streamingMessageId = conversation?.streamingMessageId ?? null
  const lastAssistantId = useSelector((s: RootState) => {
    if (!routeId) return null
    const msgs = selectMessagesForConversation(s, routeId)
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'assistant') return msgs[i].id
    }
    return null
  })
  const forkDisabled = streamingMessageId !== null || lastAssistantId === null

  const handleRename = useCallback(
    (next: string | null) => {
      if (!id) return
      dispatch(conversationRenamed({ id, title: next }))
    },
    [dispatch, id],
  )

  const handleExportConfirm = useCallback(() => {
    if (!id || exporting) return
    // Keep the dialog open + disabled while the work runs; a single-record
    // decrypt failure is tolerated inside the exporter, so any error here is
    // unexpected — log rather than block the UI. Mirrors the sidebar path.
    setExporting(true)
    void exportConversationAsMarkdown(codec, { id, title }, { includeImages })
      .catch((err) => {
        console.error('[zs/export] failed to export conversation as Markdown', err)
      })
      .finally(() => {
        setExporting(false)
        setExportOpen(false)
      })
  }, [codec, id, title, includeImages, exporting])

  // Tail fork — semantically identical to forking at the last assistant
  // message. Same operation as the per-message action row (idx = tail); no
  // separate code path. Pure copy: no stream, no regenerate. Navigates to the
  // fork with an empty, focused composer once the atomic write commits.
  const handleFork = useCallback(() => {
    if (!id || !lastAssistantId) return
    void (async () => {
      const newId = await dispatch(
        forkConversation(codec, { sourceConversationId: id, throughMessageId: lastAssistantId }),
      )
      if (!newId) return
      await router.navigate({ to: '/chat/$id', params: { id: newId } })
      requestAnimationFrame(requestComposerFocus)
    })()
  }, [dispatch, codec, id, lastAssistantId, router])

  const handleDeleteConfirm = useCallback(() => {
    if (!id) return
    dispatch(conversationDeleted({ id }))
    setDeleteOpen(false)
    // The deleted conversation is the active one — its /chat/$id route no
    // longer resolves, so land back on the empty-state seat.
    void router.navigate({ to: '/chat/new' }).then(() => {
      requestAnimationFrame(requestComposerFocus)
    })
  }, [dispatch, id, router])

  // Desktop hotkeys for the active conversation: ⌘⇧P pin/unpin, F2 rename,
  // ⌘⇧S export, ⌘⇧B branch, ⌘⌫ delete. Skipped while an editable element is focused so they
  // don't hijack text editing (notably ⌘⌫ = delete-to-line-start in inputs).
  // No-ops when there's no active conversation (`id` undefined).
  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      if (!id) return
      const active = document.activeElement
      if (
        active instanceof HTMLElement &&
        (active.isContentEditable || active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')
      ) {
        return
      }

      // Rename — F2, no modifier (the OS-standard rename key).
      if (event.key === 'F2' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault()
        setRenameOpen(true)
        return
      }

      const modKey = event.metaKey || event.ctrlKey
      if (!modKey) return

      // Delete — ⌘⌫ (Mac) / Ctrl+Del (other). Opens the confirm dialog.
      if (!event.shiftKey && (event.key === 'Backspace' || event.key === 'Delete')) {
        event.preventDefault()
        setDeleteOpen(true)
        return
      }
      if (!event.shiftKey) return

      const key = event.key.toLowerCase()
      // Pin / Unpin — ⌘⇧P. Toggles off the live pinned state.
      if (key === 'p') {
        event.preventDefault()
        dispatch(isPinned ? conversationUnpinned({ id }) : conversationPinned({ id }))
        return
      }
      // Export — ⌘⇧S. Resets the include-images choice like the menu item.
      if (key === 's') {
        event.preventDefault()
        setIncludeImages(false)
        setExportOpen(true)
        return
      }
      // Branch — ⌘⇧B. Tail-fork to a new chat; no-op when disabled (mid-stream
      // or no assistant message to branch from), matching the menu item.
      if (key === 'b') {
        event.preventDefault()
        if (!forkDisabled) handleFork()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [dispatch, id, isPinned, forkDisabled, handleFork])

  if (!conversation || !id) return null

  return (
    <>
      <DropdownMenu
        open={menuOpen}
        onOpenChange={(o) => {
          if (o) setPinnedSnapshot(isPinned)
          setMenuOpen(o)
        }}
      >
        <DropdownMenuTrigger asChild>
          {/*
            Ghost button — the frosted, fully-rounded pill container (in
            ChatViewLayout) supplies the shared translucent material; this
            just sits inside it next to New Chat.
          */}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Chat actions: ${displayTitle}`}
            data-testid="active-conversation-actions"
            className="rounded-full text-muted-foreground hover:bg-background/70 hover:text-foreground"
          >
            <MoreHorizontal className="size-5" aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          sideOffset={4}
          // `< lg` keeps the current width (hints are hidden there). At `lg+`
          // widen to give the right-aligned hints breathing room from the
          // label — non-Mac needs more for the longer "Ctrl+Shift+…" labels.
          className={cn('min-w-44', IS_MAC ? 'lg:min-w-48' : 'lg:min-w-60')}
        >
          <DropdownMenuItem
            data-testid="active-conversation-pin"
            onSelect={() =>
              dispatch(pinnedSnapshot ? conversationUnpinned({ id }) : conversationPinned({ id }))
            }
          >
            {pinnedSnapshot ? <PinOff /> : <Pin />}
            <span>{pinnedSnapshot ? 'Unpin' : 'Pin'}</span>
            <MenuShortcut>{PIN_SHORTCUT_LABEL}</MenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="active-conversation-rename"
            onSelect={() => setRenameOpen(true)}
          >
            <Pencil />
            <span>Rename</span>
            <MenuShortcut>{RENAME_SHORTCUT_LABEL}</MenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="active-conversation-export"
            onSelect={() => {
              setIncludeImages(false)
              setExportOpen(true)
            }}
          >
            <Download />
            <span>Export</span>
            <MenuShortcut>{EXPORT_SHORTCUT_LABEL}</MenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="active-conversation-fork"
            disabled={forkDisabled}
            onSelect={handleFork}
          >
            {/* rotate-90: stem on the left branching to the right (cf. Cowork). */}
            <Split className="rotate-90" />
            <span>Branch</span>
            <MenuShortcut>{BRANCH_SHORTCUT_LABEL}</MenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            data-testid="active-conversation-delete"
            // Cmd-click (macOS) / Ctrl-click (other) bypasses the confirm
            // dialog — delete immediately. Keyboard selection leaves the ref
            // false, so keyboard users still get the dialog.
            onClick={(e) => {
              deleteBypassRef.current = IS_MAC ? e.metaKey : e.ctrlKey
            }}
            onSelect={() => {
              if (deleteBypassRef.current) {
                deleteBypassRef.current = false
                handleDeleteConfirm()
              } else {
                setDeleteOpen(true)
              }
            }}
          >
            <Trash2 />
            <span>Delete</span>
            <MenuShortcut>{DELETE_SHORTCUT_LABEL}</MenuShortcut>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <RenameConversationDialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        currentTitle={title}
        onSubmit={handleRename}
      />
      <ExportConversationDialog
        open={exportOpen}
        onOpenChange={setExportOpen}
        exporting={exporting}
        includeImages={includeImages}
        onIncludeImagesChange={setIncludeImages}
        onConfirm={handleExportConfirm}
      />
      <DeleteConversationDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        mode="single"
        count={1}
        title={displayTitle}
        onConfirm={handleDeleteConfirm}
      />
    </>
  )
}
