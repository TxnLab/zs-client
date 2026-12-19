import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import { Link, useRouter } from '@tanstack/react-router'
import {
  BookOpen,
  Check,
  ChevronsUpDown,
  CircleUserRound,
  Copy,
  Download,
  Eye,
  EyeOff,
  Keyboard,
  Loader2,
  LogOut,
  MoreHorizontal,
  PanelLeft,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Rocket,
  Scale,
  Search,
  Settings as SettingsIcon,
  ShieldCheck,
  Trash2,
  Wallet,
  Wrench,
  X,
} from 'lucide-react'

import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebar,
} from '@/components/ui/sidebar'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  conversationDeleted,
  conversationPinned,
  conversationRenamed,
  conversationUnpinned,
  selectCompactionInProgressByConversation,
  selectCompletedSinceLastViewByConversation,
  selectConversationsByUpdatedAtDesc,
  selectCurrentConversationId,
  selectHydrationStatus,
  selectPinnedConversations,
  selectStreamingMessageIdByConversation,
  selectUnpinnedConversationsByUpdatedAtDesc,
  type Conversation,
} from '../state/conversation/slice'
import { requestComposerFocus } from './composer-focus-signal'
import { IS_MAC, shortcutLabel } from './shortcuts'
import { DeleteConversationDialog } from './delete-conversation-dialog'
// Statically imported, rendered only under a literal `import.meta.env.DEV`
// branch, the same shape as the chat-view dev panels.
// NOT `React.lazy`: a top-level dynamic import is unconditional, so Rollup would
// emit an orphan chunk into `dist/` instead of eliminating the module.
import { CloseTestAccountDialog } from './dev/close-test-account-dialog'
import { ExportConversationDialog } from './export-conversation-dialog'
import { exportConversationAsMarkdown } from './export-conversation-markdown'
import { useCodec } from '../state/provider'
import { MarketingLink } from '@/components/marketing-link'
import { NetworkBadge } from '@/components/network-badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Skeleton } from '@/components/ui/skeleton'
import { useSession } from '../auth/session-provider'
import { useLogout } from '../auth/use-logout'
import { diagnosticsEnabled } from '../diagnostics/enabled'
import { useDiagnosticsDiscoverable } from '../diagnostics/discoverability'
import { useAccountBalance } from '../funding/use-account-balance'
import { usePayer } from '../rail/payer'
import { solanaIsTestMoney, TestMoneyTag } from '../rail/rail-choice'
import { useFreeQuota } from '../funding/use-free-quota'
import { useOnboarding } from '../onboarding/onboarding-context'
import { useAutoMode, useSelectedModel } from '../operators/catalog'
import { formatUsdcAmount } from '../funding/balances'
import { getLastSeenAlgoUSDPrice } from '../funding/algo-price'
import { deriveReservedMicroUsdc } from '../funding/spendable'
import { resolveFreeQuotaApplies } from './free-quota-applies'
import { useAffordability } from './model-affordability'
import { ProfileAvatar } from './profile-avatar'
import { ZeroSignalGlyph, ZeroSignalWordmark } from '@/components/zerosignal-logo'
import { abbreviateAddress } from '@/lib/address'
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard'
import { useConcealTitles, setConcealTitles } from '@/lib/conceal-titles'
import { docsUrl } from '@/lib/docs'
import { COMMUNITY_URL, X_URL } from '@/lib/links'
import { cn } from '@/lib/utils'
import { DiscordIcon } from '@/components/discord-icon'
import { XIcon } from '@/components/x-icon'
import type { AppDispatch, RootState } from '../state/store'
import type { SettingsCategoryId } from './settings/categories'

// Platform-aware labels for the chat-surface global hotkeys, sourced
// from the shortcuts registry (`./shortcuts`) so they can't drift from
// the popup or the actual bindings. Module-level eval is safe: the
// sidebar is gated behind the warm-start ready check in ChatViewLayout
// and never renders during SSR, so the server-side fallback never paints
// and no hydration mismatch occurs.
const SEARCH_SHORTCUT_LABEL = shortcutLabel('search')
const NEW_CHAT_SHORTCUT_LABEL = shortcutLabel('newChat')
const SETTINGS_SHORTCUT_LABEL = shortcutLabel('settings')
const TOGGLE_SIDEBAR_SHORTCUT_LABEL = shortcutLabel('toggleSidebar')

// Placeholder row widths for the hydrating-history skeleton. Varied
// so the stack reads as a list of titles rather than a uniform block.
const HISTORY_SKELETON_WIDTHS = ['w-4/5', 'w-3/5', 'w-11/12', 'w-1/2', 'w-3/4', 'w-2/3']

// Shown under CHATS while the conversation list hydrates from IndexedDB.
// The sidebar mounts as soon as the session key resolves (warm-start),
// which is independent of the async IDB read — so without this the
// "Your chats will appear here." empty state flashes for returning
// users before their stored conversations land. Decorative + inert.
function ConversationListSkeleton() {
  return (
    <div
      className="flex flex-col gap-1 py-1"
      data-testid="conversation-list-skeleton"
      aria-hidden="true"
    >
      {HISTORY_SKELETON_WIDTHS.map((w, i) => (
        <div key={i} className="flex h-8 items-center px-2">
          <Skeleton className={cn('h-3.5 rounded-md', w)} />
        </div>
      ))}
    </div>
  )
}

export function ConversationSidebar({
  onOpenSettings,
  onOpenFunding,
  onOpenSearch,
  onOpenShortcuts,
}: {
  /** Open the settings menu. Pass a category id to drill directly
   *  into it (used by the profile menu's "Account settings" entry);
   *  omit it to land on the default category / category list. */
  onOpenSettings: (initial?: SettingsCategoryId) => void
  onOpenFunding: () => void
  onOpenSearch: () => void
  /** Open the keyboard-shortcuts help popup (profile-menu entry). */
  onOpenShortcuts: () => void
}) {
  const dispatch = useDispatch<AppDispatch>()
  const router = useRouter()
  const session = useSession()
  const codec = useCodec()
  const { loggingOut, logout } = useLogout()
  // Full list feeds the `length === 0` guards, select-all, and bulk-delete
  // (which span pinned + unpinned). The split lists drive the normal-mode
  // PINNED / CHATS sections.
  const conversations = useSelector(selectConversationsByUpdatedAtDesc)
  const pinnedConversations = useSelector(selectPinnedConversations)
  const unpinnedConversations = useSelector(selectUnpinnedConversationsByUpdatedAtDesc)
  const currentId = useSelector(selectCurrentConversationId)
  // Chat history is still landing while hydration is idle/loading. Gate
  // the empty state on this so it doesn't flash before IDB resolves.
  const hydrationStatus = useSelector(selectHydrationStatus)
  const historyHydrating = hydrationStatus === 'idle' || hydrationStatus === 'loading'
  // Tester-diagnostics discoverability: build-time gate × user-toggle.
  const diagnosticsDiscoverable = useDiagnosticsDiscoverable()
  const showDiagnostics = diagnosticsEnabled() && diagnosticsDiscoverable
  // On mobile the sidebar is rendered as an overlay sheet; any
  // navigation or modal-opening interaction should dismiss it so the
  // resulting surface (chat thread, settings dialog, funding dialog)
  // is unobstructed. `setOpenMobile(false)` is a no-op on desktop.
  const { setOpenMobile, isMobile, toggleSidebar } = useSidebar()
  // Privacy: blur inactive conversation titles against shoulder-surfers /
  // screenshots. Not viewport-gated — a phone held in public is at least as
  // exposed as a laptop, and the CHATS-header eye is in the mobile drawer
  // too. Touch has no `:hover`, so the per-row peek there is opening that
  // row's kebab (see `menuOpen` below).
  const conceal = useConcealTitles()

  const [selectMode, setSelectMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [confirmState, setConfirmState] = useState<
    { mode: 'single'; id: string; title: string } | { mode: 'bulk'; ids: string[] } | null
  >(null)
  // Pending single-conversation Markdown export awaiting the one-time
  // plaintext warning confirm.
  // `title` is the raw conversation title (null when untitled) — the
  // serializer / filename apply their own "Conversation" fallback.
  const [exportState, setExportState] = useState<{ id: string; title: string | null } | null>(null)
  // True while the confirmed export is decrypting + serializing. Keeps the
  // dialog open with a disabled, spinning action button so a long
  // conversation doesn't look unresponsive.
  const [exporting, setExporting] = useState(false)
  // Per-export "Include images" toggle (default off → readable placeholder;
  // on → inline base64 embed). Reset to off each time the dialog opens.
  const [exportIncludeImages, setExportIncludeImages] = useState(false)
  // Local-dev-only test-account close-out (see the DEV-gated menu item below).
  const [closeoutOpen, setCloseoutOpen] = useState(false)
  // The session context value is a fresh object literal every render, so the
  // signer has to hang off the stable `session.sign` callback.
  const closeoutSigner = useMemo(() => ({ sign: session.sign }), [session.sign])

  const exitSelectMode = useCallback(() => {
    setSelectMode(false)
    setSelectedIds(new Set())
  }, [])

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const enterSelectMode = useCallback(() => {
    setSelectMode(true)
    setSelectedIds(new Set())
  }, [])

  const enterSelectAllMode = useCallback(() => {
    setSelectMode(true)
    setSelectedIds(new Set(conversations.map((c) => c.id)))
  }, [conversations])

  const openBulkConfirm = useCallback(() => {
    if (selectedIds.size === 0) return
    setConfirmState({ mode: 'bulk', ids: Array.from(selectedIds) })
  }, [selectedIds])

  // New Chat navigates to /chat/new — the empty-state seat is the
  // canonical entry point. From /chat/new the navigation is a pure no-op
  // (TanStack Router collapses same-URL navigates), so no explicit guard
  // is needed.
  const onNew = useCallback(() => {
    void router.navigate({ to: '/chat/new' }).then(() => {
      requestAnimationFrame(requestComposerFocus)
    })
    setOpenMobile(false)
  }, [router, setOpenMobile])

  // Conversation row click navigates to /chat/$id; the route layer
  // becomes the source of truth for `currentConversationId`. The
  // <Chat conversationId> mount-side effect dispatches
  // `switchConversation` to lazy-load messages, so this stays a pure
  // navigation.
  const onSelect = useCallback(
    (id: string) => {
      void router.navigate({ to: '/chat/$id', params: { id } })
      setOpenMobile(false)
    },
    [router, setOpenMobile],
  )

  const onDelete = useCallback(
    (id: string, title: string, bypass: boolean) => {
      // Power-user bypass: Cmd-click on macOS, Ctrl-click elsewhere deletes
      // immediately without the confirm dialog. Dispatches without navigating
      // — the established behavior; the route layer handles the dangling
      // active route.
      if (bypass) {
        dispatch(conversationDeleted({ id }))
        return
      }
      setConfirmState({ mode: 'single', id, title })
    },
    [dispatch],
  )

  const onExport = useCallback((id: string, title: string | null) => {
    setExportIncludeImages(false)
    setExportState({ id, title })
  }, [])

  const handleExportConfirm = useCallback(() => {
    if (!exportState || exporting) return
    const { id, title } = exportState
    // Keep the dialog open and disabled while the work runs; close it when
    // done. A decrypt-level failure on a single record is tolerated inside
    // loadMessagesForConversation, so the only failures that surface here
    // are unexpected — log rather than block the UI.
    setExporting(true)
    void exportConversationAsMarkdown(codec, { id, title }, { includeImages: exportIncludeImages })
      .catch((err) => {
        console.error('[zs/export] failed to export conversation as Markdown', err)
      })
      .finally(() => {
        setExporting(false)
        setExportState(null)
      })
  }, [codec, exportState, exporting, exportIncludeImages])

  const handleConfirm = useCallback(() => {
    if (!confirmState) return
    if (confirmState.mode === 'single') {
      dispatch(conversationDeleted({ id: confirmState.id }))
    } else {
      for (const id of confirmState.ids) {
        dispatch(conversationDeleted({ id }))
      }
      setSelectMode(false)
      setSelectedIds(new Set())
    }
    setConfirmState(null)
  }, [confirmState, dispatch])

  // The paying account: the passkey's Solana account on that rail. The free
  // allowance is the Algorand app's, so it reads nothing on Solana.
  const { rail, address: payerAddress } = usePayer()
  const onSolana = rail === 'solana'
  const testMoney = onSolana && solanaIsTestMoney()
  const algorandAddress = rail === 'algorand' ? payerAddress : null
  // Truncated for display only — always copy the full untruncated address.
  const truncatedAddress = payerAddress ? abbreviateAddress(payerAddress) : ''
  const { copied: addressCopied, copy: copyAddress } = useCopyToClipboard(payerAddress ?? null)
  const { usdcBaseUnits, usdcOptedIn } = useAccountBalance(payerAddress, rail)
  const freeQuota = useFreeQuota(algorandAddress)
  const sel = useSelectedModel()
  const autoMode = useAutoMode()
  const afford = useAffordability()

  // The displayed balance is SPENDABLE, not raw — the number every gate already
  // reads, so the chip and the locks agree by construction. `afford` is the one
  // spendable derivation on this surface; do not re-derive it from
  // `usdcBaseUnits` here. Raw survives only in the profile menu's breakdown line
  // below.
  const spendableMicroUsdc = afford.spendableMicroUsdc
  const formattedSpendable = spendableMicroUsdc != null ? formatUsdcAmount(spendableMicroUsdc) : '—'
  const formattedRaw = usdcBaseUnits != null ? formatUsdcAmount(usdcBaseUnits) : '—'
  // Collapse rule for the menu line: at $0 raw the two amounts are identical, so
  // one is printed. Never "$0.00 · $0.00 spendable".
  const balanceCollapsed = usdcBaseUnits != null && usdcBaseUnits === spendableMicroUsdc
  // The reserve disclosed as `min(raw, reserve)` — a $0.07 account has $0.07
  // held back, never the floor constant. The deposit modal is the canonical
  // home of the full explanation; this tooltip is the pointer to it.
  //
  // `null` at $0 — where the collapsed branch drops the "spendable" label
  // outright, so nothing renders this anyway. A free-trial user has nothing
  // reserved and has never paid a fee, so the carve-out is a concept they don't
  // need; the deposit modal suppresses its breakdown on the same condition.
  // Solana holds nothing back, so its balance always collapses to one figure.
  const reservedTooltip =
    !onSolana && usdcBaseUnits != null && usdcBaseUnits > 0n
      ? `${formatUsdcAmount(deriveReservedMicroUsdc(usdcBaseUnits, getLastSeenAlgoUSDPrice()))} is kept aside for network fees. See Balance & funds.`
      : null

  // Remaining FREE-message allowance, shown inline (accent text) next to the
  // balance. Whether the count applies is `resolveFreeQuotaApplies` — the same
  // predicate the composer's proactive allowance card uses, so the two surfaces
  // can never disagree about whether the next send burns allowance. The arms
  // (free-model-only account, funded-on-a-free-pick, funded + Auto, unresolved
  // selection) and the load-bearing opt-in are documented there.
  //
  // Hidden entirely when the allowance itself is unknown. Lives on the sidebar
  // row ONLY — the menu header carries the raw/spendable breakdown instead.
  const showFreeQuota =
    freeQuota != null &&
    resolveFreeQuotaApplies({
      afford,
      usdcOptedIn,
      autoMode,
      selectedModelInfo: sel.modelInfo,
    })
  const freeQuotaLabel = freeQuota ? `${freeQuota.remaining} / ${freeQuota.limit} free` : ''

  // Second, always-available route back into an unfinished onboarding flow.
  // The composer's peeking card used to be the ONLY caller of `restore()` in
  // the app, so any state that dropped it (a wedged notice channel, or an
  // account provisioned for free models but never funded) stranded the user
  // with no way to reopen the modal. Inert outside the provider — the hook
  // returns `active: false` — so tests mounting the sidebar alone are
  // unaffected.
  const { active: onboardingActive, restore: restoreOnboarding } = useOnboarding()

  return (
    <Sidebar collapsible="icon" aria-label="Chats" className="border-(--zs-line)">
      {/*
       * Subtle brand wash — a single faint, heavily-blurred glow near the
       * top of the rail, dialed below the /migrate intensity. Decorative
       * only: it sits behind content via -z-10 within the sidebar-inner's
       * isolated stacking context, and is desktop-only (the mobile sheet
       * renders a different tree).
       */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -top-32 -left-16 -z-10 hidden size-64 rounded-full bg-(--zs-glow-faint) blur-[72px] dark:lg:block"
      />
      <SidebarHeader className="px-3 pt-2.5 group-data-[collapsible=icon]:px-2">
        <div className="flex items-center justify-between gap-2 px-3 py-2 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:gap-0 group-data-[collapsible=icon]:px-0 group-data-[collapsible=icon]:py-1.5">
          <div className="flex max-w-52.5 items-center gap-2.5 overflow-hidden opacity-100 transition-[max-width,opacity] duration-150 ease-out group-data-[collapsible=icon]:max-w-0 group-data-[collapsible=icon]:opacity-0 group-data-[collapsible=icon]:duration-0">
            <Link
              to="/chat"
              aria-label="ZeroSignal home"
              onClick={() => setOpenMobile(false)}
              className="flex shrink-0 items-center text-sidebar-foreground"
            >
              <ZeroSignalWordmark className="h-6.5 w-auto shrink-0" />
            </Link>
            <NetworkBadge className="shrink-0" />
          </div>
          <Tooltip>
            <TooltipTrigger asChild>
              <SidebarTrigger className="-mr-3 rounded-lg border-0 group-data-[collapsible=icon]:hidden [--radius:0.625rem] text-sidebar-foreground/60 hover:bg-sidebar-accent-hover hover:text-sidebar-accent-foreground dark:hover:bg-sidebar-accent-hover dark:hover:text-sidebar-accent-foreground" />
            </TooltipTrigger>
            <TooltipContent
              side="right"
              align="center"
              sideOffset={4}
              arrow={false}
              hidden={isMobile}
            >
              Close sidebar
              <kbd className="ml-1 font-sans opacity-60">{TOGGLE_SIDEBAR_SHORTCUT_LABEL}</kbd>
            </TooltipContent>
          </Tooltip>
          {/*
           * Collapsed rail: the ZeroSignal logomark stands in for the
           * header lockup, crossfading to the panel icon on hover/focus to
           * signal that activating it expands the sidebar. Click toggles
           * like the expanded trigger; shown only in the icon rail.
           */}
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={toggleSidebar}
                aria-label="Open sidebar"
                className="group/rail-toggle relative hidden size-9 items-center justify-center rounded-lg text-sidebar-foreground transition-colors group-data-[collapsible=icon]:flex hover:bg-sidebar-accent-hover hover:text-sidebar-accent-foreground"
              >
                <ZeroSignalGlyph className="h-6.5 w-auto transition-opacity duration-150 group-hover/rail-toggle:opacity-0 group-focus-visible/rail-toggle:opacity-0" />
                <PanelLeft className="absolute inset-0 m-auto size-5 text-sidebar-accent-foreground opacity-0 transition-opacity duration-150 group-hover/rail-toggle:opacity-100 group-focus-visible/rail-toggle:opacity-100" />
              </button>
            </TooltipTrigger>
            <TooltipContent
              side="right"
              align="center"
              sideOffset={4}
              arrow={false}
              hidden={isMobile}
            >
              Open sidebar
              <kbd className="ml-1 font-sans opacity-60">{TOGGLE_SIDEBAR_SHORTCUT_LABEL}</kbd>
            </TooltipContent>
          </Tooltip>
        </div>
      </SidebarHeader>

      <SidebarGroup className="px-3 group-data-[collapsible=icon]:px-2">
        <SidebarMenu className="group-data-[collapsible=icon]:items-center">
          <SidebarMenuItem className="flex h-9 items-center">
            <SidebarMenuButton
              onClick={onNew}
              aria-label="New Chat"
              tooltip={{
                children: (
                  <>
                    New Chat
                    <kbd className="ml-1 font-sans opacity-60">{NEW_CHAT_SHORTCUT_LABEL}</kbd>
                  </>
                ),
              }}
            >
              <Plus />
              <span className="flex-1 whitespace-nowrap transition-opacity duration-150 group-data-[collapsible=icon]:opacity-0">
                New Chat
              </span>
              <kbd
                aria-hidden="true"
                className="ml-auto rounded border border-sidebar-border bg-background px-1.5 py-0.5 font-sans text-xs leading-none text-sidebar-foreground/70 opacity-0 group-hover/menu-button:opacity-100 group-focus-visible/menu-button:opacity-100 group-data-[collapsible=icon]:hidden dark:border-sidebar-border/60 dark:bg-muted/40 dark:text-sidebar-foreground/60"
              >
                {NEW_CHAT_SHORTCUT_LABEL}
              </kbd>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem className="flex h-9 items-center">
            <SidebarMenuButton
              onClick={() => {
                onOpenSearch()
                setOpenMobile(false)
              }}
              aria-label="Search"
              tooltip={{
                children: (
                  <>
                    Search
                    <kbd className="ml-1 font-sans opacity-60">{SEARCH_SHORTCUT_LABEL}</kbd>
                  </>
                ),
              }}
            >
              <Search />
              <span className="flex-1 whitespace-nowrap transition-opacity duration-150 group-data-[collapsible=icon]:opacity-0">
                Search
              </span>
              <kbd
                aria-hidden="true"
                className="ml-auto rounded border border-sidebar-border bg-background px-1.5 py-0.5 font-sans text-xs leading-none text-sidebar-foreground/70 opacity-0 group-hover/menu-button:opacity-100 group-focus-visible/menu-button:opacity-100 group-data-[collapsible=icon]:hidden dark:border-sidebar-border/60 dark:bg-muted/40 dark:text-sidebar-foreground/60"
              >
                {SEARCH_SHORTCUT_LABEL}
              </kbd>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem className="flex h-9 items-center">
            <SidebarMenuButton
              onClick={() => {
                onOpenSettings()
                setOpenMobile(false)
              }}
              aria-label="Settings"
              data-testid="sidebar-settings-button"
              tooltip={{
                children: (
                  <>
                    Settings
                    <kbd className="ml-1 font-sans opacity-60">{SETTINGS_SHORTCUT_LABEL}</kbd>
                  </>
                ),
              }}
            >
              <SettingsIcon />
              <span className="flex-1 whitespace-nowrap transition-opacity duration-150 group-data-[collapsible=icon]:opacity-0">
                Settings
              </span>
              <kbd
                aria-hidden="true"
                className="ml-auto rounded border border-sidebar-border bg-background px-1.5 py-0.5 font-sans text-xs leading-none text-sidebar-foreground/70 opacity-0 group-hover/menu-button:opacity-100 group-focus-visible/menu-button:opacity-100 group-data-[collapsible=icon]:hidden dark:border-sidebar-border/60 dark:bg-muted/40 dark:text-sidebar-foreground/60"
              >
                {SETTINGS_SHORTCUT_LABEL}
              </kbd>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarGroup>
      <SidebarContent className="mt-2">
        {/*
         * Pinned conversations are lifted out of the history list into
         * their own section above CHATS, ordered newest-pin-first. Hidden
         * in select mode, where everything collapses into one flat
         * selectable list under CHATS.
         */}
        {!selectMode && pinnedConversations.length > 0 && (
          <SidebarGroup className="px-3 group-data-[collapsible=icon]:hidden [--radius:0.625rem]">
            <div className="sticky top-0 z-10 -mx-3 -mt-2 flex items-center bg-sidebar px-3 py-1">
              <SidebarGroupLabel className="text-xs font-medium tracking-wide text-sidebar-foreground/50 uppercase">
                Pinned
              </SidebarGroupLabel>
            </div>
            <SidebarMenu aria-label="Pinned chats">
              {pinnedConversations.map((c) => (
                <ConversationRow
                  key={c.id}
                  conversation={c}
                  isCurrent={c.id === currentId}
                  conceal={conceal}
                  selectMode={selectMode}
                  selected={selectedIds.has(c.id)}
                  onSelect={onSelect}
                  onDelete={onDelete}
                  onExport={onExport}
                  onToggleSelect={toggleSelect}
                />
              ))}
            </SidebarMenu>
          </SidebarGroup>
        )}
        <SidebarGroup className="px-3 group-data-[collapsible=icon]:hidden [--radius:0.625rem]">
          <div className="sticky top-0 z-10 -mx-3 -mt-2 flex items-center justify-between bg-sidebar px-3 py-1 pr-1">
            <SidebarGroupLabel className="text-xs font-medium tracking-wide text-sidebar-foreground/50 uppercase">
              CHATS
            </SidebarGroupLabel>
            {selectMode ? (
              <div className="flex items-center gap-1">
                {selectedIds.size > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Delete ${selectedIds.size} selected chat${selectedIds.size === 1 ? '' : 's'}`}
                    onClick={openBulkConfirm}
                    className="text-destructive hover:bg-destructive hover:text-white"
                  >
                    <Trash2 />
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={exitSelectMode}
                  aria-label="Cancel selection"
                  className="text-sidebar-foreground/70 hover:text-sidebar-foreground"
                >
                  Cancel
                </Button>
              </div>
            ) : (
              <div className="flex items-center">
                {/*
                 * Privacy quick-toggle — the "someone just walked up"
                 * affordance, so it's a one-tap icon rather than an item
                 * behind the "…". Flips the account-wide conceal-titles
                 * preference (the Settings → Appearance switch and ⌘⇧H are
                 * the same control). Not gated on `conversations.length`:
                 * the preference outlives an empty list.
                 */}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={conceal ? 'Show chat titles' : 'Conceal chat titles'}
                      aria-pressed={conceal}
                      onClick={() => setConcealTitles(!conceal)}
                      data-testid="chat-list-conceal-titles"
                      className="text-sidebar-foreground/50 hover:bg-sidebar-accent-hover hover:text-sidebar-foreground"
                    >
                      {conceal ? <Eye /> : <EyeOff />}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" align="center" sideOffset={4} hidden={isMobile}>
                    {conceal ? 'Show chat titles' : 'Conceal chat titles'}
                    <kbd className="ml-1 font-sans opacity-60">
                      {shortcutLabel('concealTitles')}
                    </kbd>
                  </TooltipContent>
                </Tooltip>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label="Chat list actions"
                      disabled={conversations.length === 0}
                      className="text-sidebar-foreground/50 hover:bg-sidebar-accent-hover hover:text-sidebar-foreground"
                    >
                      <MoreHorizontal />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    // In the < lg flyout the sidebar is a narrow left-anchored
                    // panel, so opening right would spill onto the backdrop —
                    // keep it left there and open right in the fixed sidebar.
                    align={isMobile ? 'end' : 'start'}
                    sideOffset={4}
                    className="min-w-48"
                  >
                    <DropdownMenuItem
                      onSelect={enterSelectMode}
                      disabled={conversations.length === 0}
                    >
                      <Trash2 />
                      <span>Select to Delete</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={enterSelectAllMode}
                      disabled={conversations.length === 0}
                    >
                      <Check />
                      <span>Select all to Delete</span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            )}
          </div>
          {conversations.length === 0 ? (
            historyHydrating ? (
              // History is still hydrating from IDB — show placeholder rows
              // rather than the empty state, which would otherwise flash for
              // returning users before their conversations land.
              <ConversationListSkeleton />
            ) : (
              // No conversations at all (none pinned either — the pinned section
              // is hidden in that case, so this is the only thing under CHATS).
              // No icon/card chrome: a calm line, plus the on-brand privacy truth
              // as quieter substance, so it reads intentional rather than sparse.
              <div className="px-3 pt-6 text-center">
                <p className="text-xs leading-relaxed text-sidebar-foreground/55">
                  Your chats will appear here.
                </p>
                <p className="mt-1 text-xs leading-relaxed text-sidebar-foreground/35">
                  Stored privately on this device.
                </p>
              </div>
            )
          ) : (
            <SidebarMenu aria-label="Chat list">
              {(selectMode ? conversations : unpinnedConversations).map((c) => (
                <ConversationRow
                  key={c.id}
                  conversation={c}
                  isCurrent={c.id === currentId}
                  conceal={conceal}
                  selectMode={selectMode}
                  selected={selectedIds.has(c.id)}
                  onSelect={onSelect}
                  onDelete={onDelete}
                  onExport={onExport}
                  onToggleSelect={toggleSelect}
                />
              ))}
            </SidebarMenu>
          )}
        </SidebarGroup>
      </SidebarContent>

      <SidebarFooter className="px-3 group-data-[collapsible=icon]:px-2">
        <SidebarMenu className="group-data-[collapsible=icon]:items-center">
          {showDiagnostics ? (
            <SidebarMenuItem>
              <SidebarMenuButton
                onClick={() => {
                  void router.navigate({ to: '/debug' })
                  setOpenMobile(false)
                }}
                aria-label="Help us debug"
                tooltip={{ children: 'Help us debug' }}
                data-testid="sidebar-diagnostics-entry"
                className="text-sidebar-foreground/70 hover:text-sidebar-foreground"
              >
                <Wrench />
                <span className="flex-1 whitespace-nowrap transition-opacity duration-150 group-data-[collapsible=icon]:opacity-0">
                  Help us debug
                </span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ) : null}
          <SidebarMenuItem>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <SidebarMenuButton
                  size="lg"
                  aria-label="Open profile menu"
                  className="transition-[width,height,padding,margin] duration-150 ease-out data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground group-data-[collapsible=icon]:-mx-2 group-data-[collapsible=icon]:size-12! group-data-[collapsible=icon]:cursor-pointer group-data-[collapsible=icon]:rounded-none group-data-[collapsible=icon]:px-2.5! group-data-[collapsible=icon]:hover:bg-transparent group-data-[collapsible=icon]:data-[state=open]:bg-transparent"
                >
                  <ProfileAvatar address={payerAddress} />
                  <div className="flex min-w-0 flex-1 flex-col items-start leading-tight group-data-[collapsible=icon]:hidden">
                    <span className="w-full truncate font-mono text-sm">
                      {truncatedAddress || 'Account'}
                    </span>
                    <span className="flex items-center gap-1.5 text-[11px] tabular-nums text-sidebar-foreground/60">
                      {/* The amount never truncates; the counter is the flexible
                          element. $0.00 stays a normal muted amount — no red, no
                          amber, no badge. The cyan counter beside it is what
                          carries the meaning. */}
                      <span className="shrink-0" data-testid="sidebar-balance">
                        {formattedSpendable}
                      </span>
                      {testMoney && (
                        <>
                          <span aria-hidden="true" className="shrink-0 opacity-55">
                            ·
                          </span>
                          <TestMoneyTag
                            className="min-w-0 truncate"
                            data-testid="sidebar-test-money"
                          />
                        </>
                      )}
                      {showFreeQuota && (
                        <>
                          <span aria-hidden="true" className="shrink-0 opacity-55">
                            ·
                          </span>
                          <span
                            className="min-w-0 truncate font-medium text-(--zs-accent)"
                            data-testid="sidebar-free-quota"
                          >
                            {freeQuotaLabel}
                          </span>
                        </>
                      )}
                    </span>
                  </div>
                  <ChevronsUpDown className="ml-auto opacity-60 group-data-[collapsible=icon]:hidden" />
                </SidebarMenuButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="start" sideOffset={4} className="min-w-56">
                <DropdownMenuLabel className="flex items-center gap-2 px-3 py-2 font-normal">
                  <ProfileAvatar address={payerAddress} />
                  <div className="flex min-w-0 flex-1 flex-col items-start leading-tight">
                    <span className="flex w-full items-center gap-1">
                      <span className="min-w-0 truncate font-mono text-sm text-foreground">
                        {truncatedAddress || 'Account'}
                      </span>
                      {/* One-tap copy of the FULL address, beside its truncated
                          display. A plain button in the label, not a menu item,
                          so selecting it doesn't close the menu — the Copied
                          flash stays visible where the user clicked. Like the
                          "spendable" tooltip below, label contents sit outside
                          Radix's roving tabindex, so this is a pointer
                          affordance; the keyboard path to the same copy is
                          Account settings → Copy address, one item down. */}
                      {payerAddress ? (
                        <button
                          type="button"
                          onClick={() => void copyAddress()}
                          aria-label="Copy address"
                          data-testid="sidebar-copy-address"
                          className="grid size-5 shrink-0 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                        >
                          {addressCopied ? (
                            <Check className="size-3.5" aria-hidden />
                          ) : (
                            <Copy className="size-3.5" aria-hidden />
                          )}
                        </button>
                      ) : null}
                    </span>
                    {/* Both amounts on one line, spendable emphasized — the raw
                        figure survives HERE and in the deposit breakdown, and
                        nowhere else. No free counter: it lives on the sidebar
                        row, one click away. */}
                    <span
                      className="flex items-center gap-1.5 text-[11px] tabular-nums text-muted-foreground"
                      data-testid="menu-balance"
                    >
                      {usdcBaseUnits == null ? (
                        '—'
                      ) : balanceCollapsed ? (
                        // $0: one amount, bare. "spendable" exists to mark the
                        // SECOND figure as the one that can be spent — with only
                        // one on screen it labels a distinction that isn't there,
                        // and there is no reserve to explain behind it either.
                        <>
                          <span className="font-medium text-foreground">{formattedSpendable}</span>
                          {testMoney && (
                            <>
                              <span aria-hidden="true" className="opacity-55">
                                ·
                              </span>
                              <TestMoneyTag data-testid="menu-test-money" />
                            </>
                          )}
                        </>
                      ) : (
                        <>
                          <span>{formattedRaw}</span>
                          <span aria-hidden="true" className="opacity-55">
                            ·
                          </span>
                          <span className="inline-flex items-baseline gap-1">
                            <span className="font-medium text-foreground">
                              {formattedSpendable}
                            </span>
                            {/* Pointer affordance only, deliberately. Radix's
                                menu runs a roving tabindex over menu ITEMS, so
                                a label's contents are outside both the arrow
                                ring and the Tab order — verified in-browser, not
                                assumed. No tabIndex here: an unreachable tab
                                stop would claim a keyboard path that does not
                                exist. Nothing is keyboard-inaccessible as a
                                result — "Balance & funds" sits one arrow-press
                                below and is the canonical home of this
                                explanation, with the full breakdown. */}
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span className="cursor-help underline decoration-dotted decoration-[color-mix(in_srgb,var(--foreground)_35%,transparent)] underline-offset-[3px] text-[color-mix(in_srgb,var(--foreground)_62%,transparent)] hover:text-foreground">
                                  spendable
                                </span>
                              </TooltipTrigger>
                              {/* 250px per the design board — narrower than
                                  TooltipContent's default `max-w-xs` (320px),
                                  which let this one sentence run nearly the
                                  width of the rail. */}
                              <TooltipContent side="top" className="max-w-62.5">
                                {reservedTooltip}
                              </TooltipContent>
                            </Tooltip>
                          </span>
                        </>
                      )}
                    </span>
                  </div>
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                {onboardingActive && (
                  <DropdownMenuItem
                    onSelect={() => {
                      setOpenMobile(false)
                      restoreOnboarding()
                    }}
                    data-testid="profile-menu-finish-setup"
                  >
                    <Rocket />
                    <span>Finish setup</span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  onSelect={() => {
                    setOpenMobile(false)
                    onOpenFunding()
                  }}
                >
                  <Wallet />
                  <span>Balance &amp; funds</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => {
                    setOpenMobile(false)
                    onOpenSettings('account')
                  }}
                  data-testid="profile-menu-account-settings"
                >
                  <CircleUserRound />
                  <span>Account settings</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={() => {
                    setOpenMobile(false)
                    onOpenShortcuts()
                  }}
                  data-testid="profile-menu-shortcuts"
                >
                  <Keyboard />
                  <span>Keyboard shortcuts</span>
                  <DropdownMenuShortcut>{shortcutLabel('shortcutsHelp')}</DropdownMenuShortcut>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                {docsUrl('home') && (
                  <DropdownMenuItem asChild onSelect={() => setOpenMobile(false)}>
                    <a href={docsUrl('home')!} target="_blank" rel="noopener noreferrer">
                      <BookOpen />
                      <span>Help &amp; docs</span>
                    </a>
                  </DropdownMenuItem>
                )}
                {COMMUNITY_URL && (
                  <DropdownMenuItem asChild onSelect={() => setOpenMobile(false)}>
                    <a href={COMMUNITY_URL} target="_blank" rel="noopener noreferrer">
                      <DiscordIcon />
                      <span>Join our Discord</span>
                    </a>
                  </DropdownMenuItem>
                )}
                {X_URL && (
                  <DropdownMenuItem asChild onSelect={() => setOpenMobile(false)}>
                    <a href={X_URL} target="_blank" rel="noopener noreferrer">
                      <XIcon />
                      <span>Follow us on X</span>
                    </a>
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem asChild onSelect={() => setOpenMobile(false)}>
                  <MarketingLink to="/terms" target="_blank" rel="noopener noreferrer">
                    <Scale />
                    <span>Terms of Service</span>
                  </MarketingLink>
                </DropdownMenuItem>
                <DropdownMenuItem asChild onSelect={() => setOpenMobile(false)}>
                  <MarketingLink to="/privacy-policy" target="_blank" rel="noopener noreferrer">
                    <ShieldCheck />
                    <span>Privacy Policy</span>
                  </MarketingLink>
                </DropdownMenuItem>
                {/*
                 * The bare `import.meta.env.DEV` literal is what drops the
                 * close-out module graph from production (`pnpm run
                 * verify:dce`); a runtime gate would not.
                 */}
                {import.meta.env.DEV && session.credentialId && session.address && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      data-testid="profile-menu-close-test-account"
                      onSelect={(e) => {
                        e.preventDefault()
                        setOpenMobile(false)
                        setCloseoutOpen(true)
                      }}
                    >
                      <Trash2 />
                      <span>Close test account…</span>
                    </DropdownMenuItem>
                  </>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={(e) => {
                    e.preventDefault()
                    void logout()
                  }}
                  disabled={loggingOut}
                >
                  <LogOut />
                  <span>{loggingOut ? 'Logging out…' : 'Log out'}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
      <DeleteConversationDialog
        open={confirmState !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmState(null)
        }}
        mode={confirmState?.mode ?? 'single'}
        count={confirmState?.mode === 'bulk' ? confirmState.ids.length : 1}
        title={confirmState?.mode === 'single' ? confirmState.title : undefined}
        onConfirm={handleConfirm}
      />
      <ExportConversationDialog
        open={exportState !== null}
        onOpenChange={(open) => {
          // Ignore close requests (Escape / Cancel) while the export is in
          // flight so the spinner can't be dismissed mid-work.
          if (!open && !exporting) setExportState(null)
        }}
        exporting={exporting}
        includeImages={exportIncludeImages}
        onIncludeImagesChange={setExportIncludeImages}
        onConfirm={handleExportConfirm}
      />
      {/*
       * Literal-first DEV gate again — see the menu item above. Both call sites
       * must lead with the literal for Rollup to drop the whole dev module graph.
       */}
      {import.meta.env.DEV && closeoutOpen && session.credentialId && session.address && (
        <CloseTestAccountDialog
          open={closeoutOpen}
          onOpenChange={setCloseoutOpen}
          sourceAddress={session.address}
          credentialId={session.credentialId}
          signer={closeoutSigner}
          onFinished={logout}
        />
      )}
    </Sidebar>
  )
}

function ConversationRow({
  conversation,
  isCurrent,
  conceal,
  selectMode,
  selected,
  onSelect,
  onDelete,
  onExport,
  onToggleSelect,
}: {
  conversation: Conversation
  isCurrent: boolean
  conceal: boolean
  selectMode: boolean
  selected: boolean
  onSelect: (id: string) => void
  onDelete: (id: string, title: string, bypass: boolean) => void
  onExport: (id: string, title: string | null) => void
  onToggleSelect: (id: string) => void
}) {
  const dispatch = useDispatch<AppDispatch>()
  const [editing, setEditing] = useState(false)
  // Drives the kebab action menu's open state so the trigger can stay
  // visible (not hover-revealed) while the menu is open.
  const [menuOpen, setMenuOpen] = useState(false)
  const [draft, setDraft] = useState(conversation.title ?? '')
  const inputRef = useRef<HTMLInputElement>(null)
  // Tracks whether the kebab menu's current interaction is keyboard-driven,
  // so `onCloseAutoFocus` can preserve Radix's focus-return for keyboard
  // users (focus belongs back on the trigger) while suppressing it for
  // pointer users (where a focus-stuck trigger reads as a stuck hover).
  // Pointer-down on the trigger or inside the menu sets false; any key
  // press flips it true.
  const menuKeyboardRef = useRef(false)
  // Stashes the confirm-bypass modifier from a delete control's `onClick` so
  // the dropdown item's `onSelect` (which carries no modifier state) can read
  // it. Radix composes the user `onClick` before firing `onSelect`.
  const deleteBypassRef = useRef(false)
  // Parallel-streams sidebar affordances.
  // Per-row
  // selectors keyed by conversation.id so multiple rows can independently
  // reflect their stream lifecycle.
  const streamingMessageId = useSelector((s: RootState) =>
    selectStreamingMessageIdByConversation(s, conversation.id),
  )
  const compactionInProgress = useSelector((s: RootState) =>
    selectCompactionInProgressByConversation(s, conversation.id),
  )
  const completedSinceLastView = useSelector((s: RootState) =>
    selectCompletedSinceLastViewByConversation(s, conversation.id),
  )
  const isStreaming = streamingMessageId !== null
  // Compaction triggers a spinner too — the rollup-summariser doesn't
  // create a `streamingMessageId` (streams into a local var, not a
  // slice message), so without this the user gets no sidebar signal
  // that a non-active conversation is mid-compaction. Disjoint from
  // streaming in practice: auto-compaction fires before the user
  // submission's stream, manual-compaction runs without an active
  // stream.
  const isCompacting = compactionInProgress && !isStreaming
  // Guard against any race between `currentConversationSet` (clear) and
  // `streamTerminated` (set) — the reducer-level check should mean
  // `completedSinceLastView` is always false on the current row, but
  // belt-and-braces guard the render too.
  const showCompletionDot = completedSinceLastView && !isCurrent
  // Whether the idle activity affordance (spinner / dot at right-2) is shown —
  // the title reserves a little right padding to clear it. Mirrors the slot's
  // own render guard below.
  const hasActivitySlot =
    !selectMode && !isCurrent && !menuOpen && (isStreaming || isCompacting || showCompletionDot)

  // Entering select mode while a row is mid-rename should drop the
  // edit affordance — the row is no longer interactable as a chat
  // surface and the input would steal taps meant for the checkbox.
  useEffect(() => {
    if (selectMode && editing) setEditing(false)
  }, [selectMode, editing])

  // Autofocus + select-all when entering edit mode. Re-syncs the
  // draft to the current title on every enter so opening edit, typing,
  // cancelling, and re-opening starts from the persisted value. Only
  // depends on `editing` — mid-edit title changes (which shouldn't
  // happen, the user is the only writer) intentionally don't clobber
  // the in-flight draft.
  useEffect(() => {
    if (!editing) return
    setDraft(conversation.title ?? '')
    queueMicrotask(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
  }, [editing, conversation.title])

  const displayTitle = conversation.title ?? 'New chat'

  // Held clear while the row's menu is open: focus moves into the portaled
  // menu, `:hover` lapses, and the title would re-blur under it.
  const blurred = conceal && !isCurrent && !selectMode && !menuOpen

  const commit = useCallback(() => {
    const next = draft.trim()
    const normalized = next.length > 0 ? next : null
    if (normalized !== conversation.title) {
      dispatch(conversationRenamed({ id: conversation.id, title: normalized }))
    }
    setEditing(false)
  }, [dispatch, draft, conversation.id, conversation.title])

  const cancel = useCallback(() => {
    setEditing(false)
  }, [])

  if (editing && !selectMode) {
    return (
      <SidebarMenuItem>
        <div
          data-testid={`conversation-row-edit-${conversation.id}`}
          className="flex h-9 items-center gap-0.5 rounded-lg bg-sidebar-accent pr-1 pl-3 text-sidebar-accent-foreground"
        >
          <input
            ref={inputRef}
            data-testid={`conversation-rename-input-${conversation.id}`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commit()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                cancel()
              }
            }}
            onBlur={() => {
              // Defer so an explicit Cancel mousedown can preempt the
              // blur-commit. The cancel button uses preventDefault on
              // mousedown to avoid stealing focus first, but the input
              // still fires blur — guard with a microtask check.
              queueMicrotask(() => {
                // If still editing after the microtask, no other handler
                // intervened — commit.
                if (inputRef.current && document.activeElement !== inputRef.current) {
                  commit()
                }
              })
            }}
            aria-label="Rename chat"
            className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-sidebar-foreground/40"
            placeholder={displayTitle}
          />
          <button
            type="button"
            // Prevent the input blur from firing before this click —
            // otherwise blur-commit would run first and the cancel
            // click would be a no-op on already-closed state.
            onMouseDown={(e) => e.preventDefault()}
            onClick={cancel}
            aria-label="Cancel rename"
            data-testid={`conversation-rename-cancel-${conversation.id}`}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-sidebar-foreground/70 hover:bg-sidebar-accent-hover hover:text-sidebar-accent-foreground"
          >
            <X className="size-4" />
          </button>
          <button
            type="button"
            // Same posture as cancel — preempt blur so the explicit
            // commit-click runs against the still-mounted input/draft.
            onMouseDown={(e) => e.preventDefault()}
            onClick={commit}
            aria-label="Confirm rename"
            data-testid={`conversation-rename-confirm-${conversation.id}`}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-sidebar-foreground/70 hover:bg-sidebar-accent-hover hover:text-sidebar-accent-foreground"
          >
            <Check className="size-4" />
          </button>
        </div>
      </SidebarMenuItem>
    )
  }

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={isCurrent}
        aria-current={isCurrent ? 'true' : undefined}
        aria-pressed={selectMode ? selected : undefined}
        onClick={() => {
          if (selectMode) onToggleSelect(conversation.id)
          else onSelect(conversation.id)
        }}
        // Room for the controls only while they show. `!` beats the variant's
        // always-on `pr-8`; padding leaves the transition so the title doesn't
        // animate shorter as the cursor sweeps the list.
        className={cn(
          !selectMode &&
            'transition-[width,height] pr-3! group-hover/menu-item:pr-16! group-has-focus-visible/menu-item:pr-16!',
          !selectMode && menuOpen && 'pr-16!',
          // Idle activity indicator (right-2) — hold the title clear of it.
          hasActivitySlot && 'pr-8!',
          // Active row stays at the stronger `accent` even on hover (the
          // explicit `hover:` overrides the variant's lighter hover token);
          // non-active rows use the subtle `accent-hover` on row hover.
          !selectMode && isCurrent
            ? 'group-hover/menu-item:bg-sidebar-accent hover:bg-sidebar-accent'
            : 'group-hover/menu-item:bg-sidebar-accent-hover',
        )}
      >
        {selectMode && (
          <Checkbox
            checked={selected}
            aria-label={`Select chat: ${displayTitle}`}
            // The row's onClick already toggles selection; the checkbox
            // is a visual indicator. Suppress its own click so it
            // doesn't double-toggle.
            onClick={(e) => e.stopPropagation()}
            onCheckedChange={() => onToggleSelect(conversation.id)}
            tabIndex={-1}
          />
        )}
        <span
          data-testid={`conversation-title-${conversation.id}`}
          className={cn(
            'text-sidebar-foreground/60 transition-colors group-hover/menu-item:text-sidebar-accent-foreground group-data-[active=true]/menu-button:text-sidebar-accent-foreground',
            // Visual only: screen readers still get the text. No filter
            // transition, which trailed when sweeping the list; `select-none`
            // stops drag-selecting around the blur.
            blurred && 'blur-sm select-none group-hover/menu-item:blur-none',
          )}
        >
          {displayTitle}
        </span>
      </SidebarMenuButton>
      {/*
       * Per-row activity affordance — right-side margin, only on
       * non-current rows since the composer covers the active row's
       * state. Fades on row hover so the trash hover-reveal has clean
       * territory at the same coordinate. Three disjoint states:
       * streaming (spinner), compacting (same spinner glyph, different
       * sr-only label), completed-since-last-view (dot).
       */}
      {!selectMode &&
        !isCurrent &&
        !menuOpen &&
        (isStreaming || isCompacting || showCompletionDot) && (
          <span
            data-testid={`conversation-activity-slot-${conversation.id}`}
            className="pointer-events-none absolute top-2 right-2 inline-flex size-5 items-center justify-center transition-opacity group-hover/menu-item:opacity-0"
          >
            {isStreaming ? (
              <>
                <Loader2
                  data-testid={`conversation-streaming-indicator-${conversation.id}`}
                  className="size-3.5 animate-spin text-sidebar-foreground/60"
                />
                <span className="sr-only">Streaming response</span>
              </>
            ) : isCompacting ? (
              <>
                <Loader2
                  data-testid={`conversation-compacting-indicator-${conversation.id}`}
                  className="size-3.5 animate-spin text-sidebar-foreground/60"
                />
                <span className="sr-only">Compacting earlier context</span>
              </>
            ) : (
              <>
                <span
                  data-testid={`conversation-completed-dot-${conversation.id}`}
                  className="size-2 rounded-full bg-sidebar-foreground/60"
                />
                <span className="sr-only">New content since last view</span>
              </>
            )}
          </span>
        )}
      {/*
       * Inline quick-delete — a trash affordance sitting left of the kebab
       * (`right-8` vs the kebab's `right-1`) so a chat can be deleted without
       * first opening the menu. Hover-revealed (`showOnHover`) and `lg+` only,
       * matching the kebab. Cmd-click (macOS) / Ctrl-click (other) bypasses
       * the confirm dialog. `e.stopPropagation()` keeps the click off the
       * row's open-navigation.
       */}
      {!selectMode && (
        <SidebarMenuAction
          showOnHover
          aria-label={`Delete chat: ${displayTitle}`}
          data-testid={`conversation-delete-inline-${conversation.id}`}
          onClick={(e) => {
            e.stopPropagation()
            onDelete(conversation.id, displayTitle, IS_MAC ? e.metaKey : e.ctrlKey)
          }}
          className={cn(
            'top-1 right-8 size-7 max-lg:hidden text-sidebar-foreground/50 hover:bg-sidebar-accent-hover hover:text-sidebar-foreground peer-hover/menu-button:text-sidebar-foreground/50 peer-data-[size=default]/menu-button:top-1',
            // Opening the kebab moves focus into the portaled menu, so the
            // `showOnHover` group-hover/focus reveal lapses and this would fade
            // out — leaving a gap where the trash sat. Pin it visible while the
            // menu is open, mirroring the kebab's `aria-expanded` hold.
            // (`!` beats showOnHover's `lg:opacity-0`.)
            menuOpen && 'opacity-100!',
          )}
        >
          <Trash2 />
        </SidebarMenuAction>
      )}
      {/*
       * Hidden below `lg`: hover can't reach it on touch, and a kebab on
       * every row is clutter. The active chat's actions live in the top-right
       * `ActiveConversationActionsMenu` there.
       */}
      {!selectMode && (
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <SidebarMenuAction
              showOnHover
              // Seed the interaction modality: a pointer-opened menu is
              // pointer-driven (suppress focus-return on close); a keyboard-
              // opened one keeps Radix's default focus-return.
              onPointerDown={() => {
                menuKeyboardRef.current = false
              }}
              onKeyDown={() => {
                menuKeyboardRef.current = true
              }}
              aria-label={`Chat actions: ${displayTitle}`}
              data-testid={`conversation-actions-${conversation.id}`}
              // `max-lg:hidden` drops the kebab below `lg`; `peer-hover/menu-
              // button` keeps the icon muted while the row (not the icon
              // itself) is hovered, matching the former inline-action posture.
              className="top-1 right-1 size-7 max-lg:hidden text-sidebar-foreground/50 hover:bg-sidebar-accent-hover hover:text-sidebar-foreground peer-hover/menu-button:text-sidebar-foreground/50 peer-data-[size=default]/menu-button:top-1"
            >
              <MoreHorizontal />
            </SidebarMenuAction>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            sideOffset={4}
            className="min-w-44"
            // Mid-menu keyboard navigation (arrows / Enter / Esc) flips the
            // modality back to keyboard even if the menu was opened by mouse.
            onKeyDown={() => {
              menuKeyboardRef.current = true
            }}
            // Selecting an item by pointer is a pointer interaction.
            onPointerDown={() => {
              menuKeyboardRef.current = false
            }}
            // Radix returns focus to the trigger on close, and `showOnHover`
            // keeps a focused trigger revealed (group-focus-within) — so a
            // mouse user who opens then closes the menu would see the icon
            // stick until they click away. Suppress the focus-return for
            // pointer interactions so the trigger fades again on un-hover;
            // keep it for keyboard users, where focus belongs on the trigger.
            // (Rename focuses its input via its own effect either way.)
            onCloseAutoFocus={(e) => {
              if (!menuKeyboardRef.current) e.preventDefault()
            }}
          >
            <DropdownMenuItem
              data-testid={`conversation-pin-${conversation.id}`}
              onSelect={() =>
                dispatch(
                  conversation.pinnedAt
                    ? conversationUnpinned({ id: conversation.id })
                    : conversationPinned({ id: conversation.id }),
                )
              }
            >
              {conversation.pinnedAt ? <PinOff /> : <Pin />}
              <span>{conversation.pinnedAt ? 'Unpin' : 'Pin'}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              data-testid={`conversation-rename-${conversation.id}`}
              onSelect={() => setEditing(true)}
            >
              <Pencil />
              <span>Rename</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              data-testid={`conversation-export-${conversation.id}`}
              onSelect={() => onExport(conversation.id, conversation.title)}
            >
              <Download />
              <span>Export</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              data-testid={`conversation-delete-${conversation.id}`}
              // Capture the confirm-bypass modifier on pointer-down/click;
              // `onSelect` (keyboard or pointer) reads it. Keyboard selection
              // leaves it false, so keyboard users still get the dialog.
              onClick={(e) => {
                deleteBypassRef.current = IS_MAC ? e.metaKey : e.ctrlKey
              }}
              onSelect={() => {
                onDelete(conversation.id, displayTitle, deleteBypassRef.current)
                deleteBypassRef.current = false
              }}
            >
              <Trash2 />
              <span>Delete</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </SidebarMenuItem>
  )
}
