import {
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { useDispatch, useSelector } from 'react-redux'
import {
  modelInfoOffersImageTools,
  servesImageEdit,
  servesImageGen,
} from '../stream/operator-details'
import { ModelPicker } from './model-picker'
import { ComposerSettingsPopover } from './composer-settings-popover'
import { ComposerCapabilityCluster } from './composer-capability-cluster'
import {
  ACTIVE_CHAT_PLACEHOLDER,
  IMAGE_EDIT_PLACEHOLDER,
  IMAGE_GEN_PLACEHOLDER,
  NEW_CHAT_PLACEHOLDER,
} from './composer-placeholders'
import { SyncActiveOperatorBinding } from '../operators/sync-active-binding'
import {
  ArrowDown,
  ArrowUp,
  FileText,
  History,
  Loader2,
  Pencil,
  Plus,
  Square,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { isCoarsePointer } from '@/lib/is-coarse-pointer'
import { useDangerousStaleness } from '@/lib/staleness-store'
import { estimateProjectedTokens } from './context-window'
import {
  assistantMessageRegenerated,
  assistantTurnRetried,
  chatErrorDismissed,
  selectCompactionInProgressForCurrentConversation,
  selectConversationsByUpdatedAtDesc,
  selectOnDevicePhaseForCurrentConversation,
  selectReserveConfirmedAtForCurrentConversation,
  selectImageStreamProgressForCurrentConversation,
  selectImageStreamPreviewForCurrentConversation,
  selectActiveConnectorsForView,
  conversationConnectorsSet,
  pendingConnectorsSet,
  selectStreamingMessageIdForCurrentConversation,
  streamAbortRequested,
  userMessageEdited,
  type ChatMessage,
} from '../state/conversation/slice'
import { categorizeError, type ErrorBucket } from '../stream/error-catalog'
import { isWebSearchTool, useWebSearchEnabled } from '../stream/web-search-toggle'
import {
  useConnectorToolDefinitionBytes,
  useWarmConnectorTools,
} from '../connectors/use-connector-tools'
import { guardNodeFor, useConnectorGuard } from '../connectors/use-connector-guard'
import { extractTextContent, findImageItem } from '../state/conversation/response-item'
import {
  forkConversation,
  submitUserMessage,
  type AttachmentInput,
} from '../state/conversation/actions'
import type { AppDispatch, RootState } from '../state/store'
import { ConversationSidebar } from './conversation-sidebar'
import { ActiveConversationActionsMenu } from './active-conversation-actions-menu'
import { SettingsModal } from './settings-modal'
import type { SettingsCategoryId } from './settings/categories'
import { BalanceFundsModal } from './balance-funds-modal'
import { OPEN_FUNDING_EVENT, requestFundingOpen } from './funding-open-signal'
import {
  OPEN_SETTINGS_EVENT,
  SETTINGS_ASIDE_EVENT,
  SETTINGS_RETURN_EVENT,
} from './settings-open-signal'
import { takeNewChatDraft, setNewChatDraft } from './new-chat-handoff'
import type { ChatVendorId } from '../connectors/chat-allowlist'
import { hasUnifold, isStaticBuild } from '../lib/build-target'
import { OnboardingProvider, useOnboarding } from '../onboarding/onboarding-context'
import { solanaRailAvailable, useRail } from '../rail/rail'
import { SolanaFundsModal } from './solana-funds-modal'
import { usePayer } from '../rail/payer'
import { SyncSetupProvider } from '../sync/sync-setup-context'
import { OnboardingModal } from '../onboarding/onboarding-modal'
import { sponsorTrialOffered } from '../onboarding/use-sponsor-trial'
import { ChatSearchModal } from './chat-search-modal'
import { ShortcutsModal } from './shortcuts-modal'
import { isShortcutsHelpChord } from './shortcuts'
import { getConcealTitles, setConcealTitles } from '../lib/conceal-titles'
import { requestComposerFocus } from './composer-focus-signal'
import { requestModelPickerToggle } from './model-picker-signal'
import { SessionLockPanel } from './session-lock-panel'
import { ShimmerLabel } from './shimmer-text'
import { promptsOpen, subscribePromptsOpen } from '../connectors/approvals/prompt-signal'
import { getRevealActive, subscribeReveal } from './session-lock-reveal-latch'
import { getLogoutInFlight, subscribeLogout } from '../auth/logout-transition'
import { useSession } from '../auth/session-provider'
import { useAccountBalance } from '../funding/use-account-balance'
import { formatDepositShortfall, formatUsdcAmount, formatUsdcShortfall } from '../funding/balances'
import { DEPOSIT_LANE_MIN_MICROALGOS } from '../funding/funding-floor'
import { useAutoswap } from '../funding/use-autoswap'
import { useFreeQuota } from '../funding/use-free-quota'
import { SidebarProvider, SidebarTrigger, useSidebar } from '@/components/ui/sidebar'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useRouter, useRouterState } from '@tanstack/react-router'
import { useCodec } from '../state/provider'
import { useDisplayName } from '../auth/display-name'
import { ATTACHMENT_ACCEPT, ATTACHMENT_WARN_BYTES, formatBytes } from './attachments'
import { pickGreeting, RETURNING_AFTER_MS, type GreetingContext } from './greetings'
import { IDEA_PROMPTS, ideaPlaceholderPreview, QUICK_ACTIONS } from './quick-actions'
import { CompactionAnchorView, ContextMeter, MessageView, RETRY_REASONS } from './message-view'
import { messagesUseConnectors } from '../connectors/connector-name'
import { InlineErrorTile } from './error-tile'
import { ThreadEventRow } from './thread-event-row'
import { PeekingCardChannel } from '@/components/ui/peeking-card'
import { DevPanelPortal } from './dev/dev-panel'
import { DevErrorBanner } from './dev/error-tools'
import { useComposerDraft } from './use-composer-draft'
import { useAffordability } from './model-affordability'
import { resolveFundingRequired } from './funding-gate'
import { pickRerunBinding } from './lightbox-edit-binding'
import { resolveFreeQuotaApplies } from './free-quota-applies'
import { EMPTY_BUILTIN_TOOLS } from '../operators/catalog'
import { resolveRepresentativeRow } from '../operators/representative-model'
import { useComposerNotice } from './use-composer-notice'
import { hasCompactableCut, K_TURNS_KEPT_INTACT_MANUAL } from './compaction'
import { useContextProjection } from './use-context-projection'
import { useLowBalance } from './use-low-balance'
import { useSolanaSendBlock } from '../funding/use-solana-send-block'
import { useConversationSwitch } from './use-conversation-switch'
import { useManualCompactionCue } from './use-manual-compaction-cue'
import { useModelSelection } from './use-model-selection'
import { useQuickActions } from './use-quick-actions'
import { useScrollBehavior } from './use-scroll-behavior'

export { estimateProjectedTokens }

// Read the persisted sidebar collapse state from the cookie shadcn's
// SidebarProvider writes on toggle. SPA mode means there is no
// server-rendered defaultOpen handoff; the cookie read is the only
// source of persistence across reloads.
function readSidebarOpenCookie(): boolean {
  if (typeof document === 'undefined') return true
  const match = document.cookie.match(/(?:^|;\s*)sidebar_state=([^;]+)/)
  if (!match) return true
  return match[1] === 'true'
}

// Shared frosted-pill chrome for the chat-surface corner controls. The
// `border-transparent bg-clip-padding` pairing produces the subtle edge that
// only reads against blurred content beneath: the bg is clipped to the
// padding box, leaving a 1px transparent ring where the backdrop shows
// through. Inner controls are ghost buttons, so this pill supplies the shared
// translucent material; both the left (sidebar toggle) and right (New Chat +
// actions) clusters use it so they match.
const CORNER_PILL =
  'absolute top-2 z-30 flex items-center rounded-full border border-transparent bg-background/60 bg-clip-padding p-0.5 backdrop-blur-sm'
// No icon-size rule here: the sidebar trigger inherits the Button base's
// `[&_svg:not([class*='size-'])]:size-4` so its glyph matches the in-sidebar
// collapse icon, while the New Chat / actions buttons set `size-5` on their
// own glyphs. Button size stays `size-9` either way, so the pill is unchanged.
const CORNER_BUTTON =
  'rounded-full text-muted-foreground hover:bg-background/70 hover:text-foreground'

function MobileSidebarTrigger() {
  // `lg:hidden` — on lg+ the sidebar shows its own collapse trigger in its
  // header, so this floating toggle is only needed when the sidebar is a
  // dismissable sheet (< lg). The right-hand cluster, by contrast, shows at
  // all sizes.
  return (
    <div className={`${CORNER_PILL} left-2 lg:hidden`}>
      <SidebarTrigger
        size="icon"
        data-testid="mobile-sidebar-trigger"
        aria-label="Open sidebar"
        className={CORNER_BUTTON}
      />
    </div>
  )
}

// New Chat affordance for the corner cluster (paired with the active
// conversation's action menu). Surfaces the primary action on the chat
// surface at every size — and is the only New Chat reachable on mobile, where
// the sidebar's own seat is inside the dismissed sheet. Ghost button so the
// frosted pill container (in ChatViewLayout) supplies the shared material.
function CornerNewChatButton() {
  const router = useRouter()
  // Suppress the tooltip on touch (< lg), matching the sidebar's tooltips —
  // there's no hover to anchor it and a tap would briefly flash it.
  const { isMobile } = useSidebar()
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="New Chat"
          data-testid="corner-new-chat"
          onClick={() => {
            void router.navigate({ to: '/chat/new' }).then(() => {
              requestAnimationFrame(requestComposerFocus)
            })
          }}
          className={CORNER_BUTTON}
        >
          <Plus className="size-5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="left" align="center" sideOffset={4} arrow={false} hidden={isMobile}>
        New Chat
      </TooltipContent>
    </Tooltip>
  )
}

// The connector surfaces in the composer and thread
// (connectors/ui/composer-connectors.tsx). Behind the literal flag, so a build
// without connectors drops them and everything only they import.
// The loaded module is also kept: Send renews a Google Drive token inside its
// click, and an import() there would spend the user gesture Google's popup
// needs. The composer's + menu loads it on mount; a Send that beats it skips
// the renewal, and an expired token then lands in "needs reconnecting".
let connectorsUiModule: typeof import('../connectors/ui/composer-connectors') | null = null
const loadConnectorsUi =
  import.meta.env.VITE_ZS_CONNECTORS === '1'
    ? () =>
        import('../connectors/ui/composer-connectors').then((m) => {
          connectorsUiModule = m
          return m
        })
    : null
const ConnectorPlusMenu = loadConnectorsUi
  ? lazy(() => loadConnectorsUi().then((m) => ({ default: m.ConnectorPlusMenu })))
  : null
const ConnectorChips = loadConnectorsUi
  ? lazy(() => loadConnectorsUi().then((m) => ({ default: m.ConnectorChips })))
  : null
const ConnectorsThreadLine = loadConnectorsUi
  ? lazy(() => loadConnectorsUi().then((m) => ({ default: m.ConnectorsThreadLine })))
  : null
const ConnectorRefusalCard = loadConnectorsUi
  ? lazy(() => loadConnectorsUi().then((m) => ({ default: m.ConnectorRefusalCard })))
  : null

// The funding walkthrough is Algorand's at every step, so a passkey paying on
// Solana gets none.
function RailOnboardingProvider(props: Omit<ComponentProps<typeof OnboardingProvider>, 'inert'>) {
  const rail = useRail()
  return <OnboardingProvider {...props} inert={rail === 'solana'} />
}

export function ChatViewLayout({ children }: { children: ReactNode }) {
  const session = useSession()
  const router = useRouter()
  // The /chat/new empty state is itself "new chat", so the corner New Chat
  // affordance is redundant there — suppress the whole right cluster (its
  // only other member, the active-conversation menu, is already absent with
  // no active conversation). Reactive so it updates on navigation.
  const onNewChatRoute = useRouterState({
    select: (s) => s.location.pathname === '/chat/new',
  })
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsInitialCategory, setSettingsInitialCategory] = useState<
    SettingsCategoryId | undefined
  >(undefined)
  const [fundingOpen, setFundingOpen] = useState(false)
  const [solanaFundsOpen, setSolanaFundsOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [settingsRestoring, setSettingsRestoring] = useState(false)
  const openSettings = useCallback(
    (initial?: SettingsCategoryId, options?: { restoring?: boolean }) => {
      setSettingsInitialCategory(initial)
      setSettingsRestoring(options?.restoring === true)
      setSettingsOpen(true)
    },
    [],
  )
  // Each rail has its own Balance & funds: every lane in the Algorand one is
  // Algorand's.
  const rail = useRail()
  const openFunding = useCallback(() => {
    if (rail === 'solana') setSolanaFundsOpen(true)
    else setFundingOpen(true)
  }, [rail])
  // The sync wizard and Settings hand off to each other rather than nesting.
  // Every way into the wizard is a control inside Settings → Storage, but a
  // dialog nested in another dialog inherits its dismissal and its focus trap —
  // so closing Settings would take the wizard with it mid-setup, and the Done
  // screen's passkey prompt would be fighting two traps at once.
  //
  // Whether Settings comes BACK is remembered rather than assumed: today every
  // entry point is inside it, but reopening it from an entry point that wasn't
  // would put a dialog on screen the user never asked for.
  const settingsWasOpen = useRef(false)
  const onSyncSetupOpen = useCallback(() => {
    settingsWasOpen.current = settingsOpen
    setSettingsOpen(false)
  }, [settingsOpen])
  const onSyncSetupClose = useCallback(() => {
    if (!settingsWasOpen.current) return
    settingsWasOpen.current = false
    // `restoring`: the wizard is still fading out over the top of this, so
    // Settings arrives at full opacity rather than fading in against it — see
    // the prop's own note for what the two overlays otherwise do to the scrim.
    openSettings('storage', { restoring: true })
  }, [openSettings])
  // New chat is ⇧O because ⌘N and ⌘T belong to the browser and can't be
  // intercepted reliably. The sidebar's ⌘. lives in SidebarProvider.
  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      // Checked before the modKey gate so the bare-? binding is reachable.
      if (isShortcutsHelpChord(event, document.activeElement)) {
        event.preventDefault()
        setShortcutsOpen((open) => !open)
        return
      }
      const modKey = event.metaKey || event.ctrlKey
      if (!modKey) return
      if (event.key === 'k' && !event.shiftKey) {
        event.preventDefault()
        setSearchOpen((open) => !open)
        return
      }
      if (event.key === ',' && !event.shiftKey) {
        event.preventDefault()
        setSettingsOpen((open) => {
          if (open) return false
          setSettingsInitialCategory(undefined)
          return true
        })
        return
      }
      if (event.shiftKey && event.key.toLowerCase() === 'm') {
        event.preventDefault()
        requestModelPickerToggle()
        return
      }
      // Conceal chat titles — the "someone just walked up" quick-flip of
      // the account-wide privacy preference. Same control as the eye button
      // in the CHATS header and the Settings → Appearance switch.
      if (event.shiftKey && event.key.toLowerCase() === 'h') {
        event.preventDefault()
        setConcealTitles(!getConcealTitles())
        return
      }
      if (event.shiftKey && event.key.toLowerCase() === 'o') {
        event.preventDefault()
        setSearchOpen(false)
        void router.navigate({ to: '/chat/new' }).then(() => {
          requestAnimationFrame(requestComposerFocus)
        })
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [router])
  // Deposit-modal open requests from surfaces that live in the route
  // children slot (currently the onboarding card's "Deposit ALGO" CTA) —
  // they can't receive an onOpenFunding prop, so they signal via the
  // module event instead. See ./funding-open-signal.ts.
  useEffect(() => {
    window.addEventListener(OPEN_FUNDING_EVENT, openFunding)
    return () => window.removeEventListener(OPEN_FUNDING_EVENT, openFunding)
  }, [openFunding])
  // The same, for Settings on a given category (./settings-open-signal.ts).
  useEffect(() => {
    const handler = (e: Event) => openSettings((e as CustomEvent<SettingsCategoryId>).detail)
    window.addEventListener(OPEN_SETTINGS_EVENT, handler)
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, handler)
  }, [openSettings])
  // Stepping aside for a surface that can't nest in it (the Drive Picker), and
  // coming back after, only if it was open — as with the sync wizard above.
  const settingsAside = useRef(false)
  const settingsOpenNow = useRef(settingsOpen)
  settingsOpenNow.current = settingsOpen
  useEffect(() => {
    const aside = () => {
      settingsAside.current = settingsOpenNow.current
      setSettingsOpen(false)
    }
    const back = (e: Event) => {
      if (!settingsAside.current) return
      settingsAside.current = false
      openSettings((e as CustomEvent<SettingsCategoryId>).detail, { restoring: true })
    }
    window.addEventListener(SETTINGS_ASIDE_EVENT, aside)
    window.addEventListener(SETTINGS_RETURN_EVENT, back)
    return () => {
      window.removeEventListener(SETTINGS_ASIDE_EVENT, aside)
      window.removeEventListener(SETTINGS_RETURN_EVENT, back)
    }
  }, [openSettings])
  // Memoised on `session.sign`: the session context is a new object every
  // render, and passing it whole would rebuild the autoswap interval each time.
  const autoswapSigner = useMemo(() => ({ sign: session.sign }), [session.sign])
  // The auto-swap keeps the Algorand account's ALGO float, which pays nothing
  // on the Solana rail, so it runs only once the passkey pays on Algorand.
  const payer = usePayer()
  useAutoswap(payer.rail === 'algorand' ? payer.address : null, autoswapSigner)
  // The lock panel sits ABOVE the chat so its dissolve can reveal it, but the
  // chat only mounts once there is a `publicKey`: many consumers aren't safe
  // with a null one. Unlocking remounts this layout (router.invalidate), so the
  // in-flight reveal lives in a module-level latch (session-lock-reveal-latch).

  // During an explicit logout, clear() can flip hasWarmRecord back on from
  // another profile on disk while publicKey is already null, which would flash
  // the lock panel before the load of '/' lands. The logout latch
  // (../auth/logout-transition) is armed before clear() and held until unload;
  // the inactivity lock never arms it.
  const logoutInFlight = useSyncExternalStore(subscribeLogout, getLogoutInFlight, getLogoutInFlight)
  const lockNeeded =
    session.ready && session.hasWarmRecord && session.publicKey === null && !logoutInFlight
  const revealActive = useSyncExternalStore(subscribeReveal, getRevealActive, getRevealActive)
  const showOverlay = lockNeeded || revealActive
  // Frost the backdrop in when the lock arises over a previously-unlocked
  // session (the inactivity watchdog) rather than on a cold reload.
  const everUnlockedRef = useRef(false)
  useEffect(() => {
    if (session.publicKey !== null) everUnlockedRef.current = true
  }, [session.publicKey])
  // Hold the render until the session client + IDB probe have resolved.
  // Before `ready` flips, we can't tell whether the lock panel or the
  // populated chrome should win — painting either is a flash. The route
  // gate also waits on `ready` before any redirect, so this matches its
  // shape.
  if (!session.ready) return null
  // Genuinely-no-session state: render nothing while the route's
  // beforeLoad redirect to /login settles via router.invalidate(). Without
  // this guard, logout (`session.clear()` → both publicKey and
  // warmRecord become null) briefly paints the full sidebar chrome with
  // empty data before the navigation away completes.
  if (session.publicKey === null && !session.hasWarmRecord) return null
  // The chat chrome only mounts once the key is available; while warm-but-
  // locked there's nothing safe to render beneath, so the panel stands alone
  // (the cold-reload "plain surface" case). On unlock, warmStart flips
  // `publicKey` non-null → the chrome mounts here while the overlay is still
  // present and exiting, and the blur-dissolve reveals it.
  const showChrome = session.publicKey !== null
  return (
    <>
      {showChrome ? (
        <TooltipProvider>
          <SidebarProvider
            defaultOpen={readSidebarOpenCookie()}
            // 20rem (vs the shadcn default 16rem) — fits the wordmark +
            // TESTNET badge inline in the header, and gives the conversation
            // title room alongside the rename + delete actions on the active
            // row without truncating early. Cookie-persisted collapsed state
            // is unaffected.
            style={
              {
                '--sidebar-width': '20rem',
                // 3.5rem (vs the shadcn default 3rem) — gives the collapsed
                // rail room for the ZeroSignal logomark without shrinking it
                // to an icon-sized glyph.
                '--sidebar-width-icon': '3.5rem',
              } as CSSProperties
            }
            className="min-h-0! h-dvh"
          >
            {/* The card lane is deliberately absent from the static build:
                Unifold is mainnet-only and the static target is the
                direct-deposit-only shape — offering the lane would dead-end the
                user's first funding choice. Same predicate as the recurring
                Balance & funds modal. */}
            <SyncSetupProvider onOpen={onSyncSetupOpen} onClose={onSyncSetupClose}>
              <RailOnboardingProvider
                showCardLane={!isStaticBuild()}
                // Entering the card lane opens Unifold's modal and nothing else,
                // so an unconfigured build must not let the user in — there'd be
                // no screen behind the modal that never appears. Mirrors the
                // Balance & funds entry's `unifoldConfigured` gate.
                cardLaneEnabled={hasUnifold()}
              >
                <ConversationSidebar
                  onOpenSettings={openSettings}
                  onOpenFunding={openFunding}
                  onOpenSearch={() => setSearchOpen(true)}
                  onOpenShortcuts={() => setShortcutsOpen(true)}
                />
                <div className="relative min-w-0 flex-1">
                  <MobileSidebarTrigger />
                  {/*
                Top-right corner cluster — same frosted pill as the top-left
                sidebar trigger (CORNER_PILL), shown at all sizes. Holds New
                Chat plus the active conversation's action menu. Hidden on the
                /chat/new empty state (New Chat is redundant there, and the
                action menu is already absent without an active conversation).
              */}
                  {!onNewChatRoute && (
                    <div className={`${CORNER_PILL} right-2 gap-0.5`}>
                      <CornerNewChatButton />
                      <ActiveConversationActionsMenu />
                    </div>
                  )}
                  {/*
                Top fade — the composer's bottom gradient flipped vertically,
                so thread content dissolves into the background as it scrolls
                up beneath the floating header pills. Thread only (hidden on
                /chat/new); pointer-events-none and below the pills (z-20 <
                z-30).
              */}
                  {!onNewChatRoute && (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-x-0 top-0 z-20 h-12 bg-linear-to-b from-background/70 to-transparent"
                    />
                  )}
                  {children}
                </div>
                {/*
              First-run "Fund your account" flow for new identities. The
              provider (wrapping the sidebar + chat) self-gates on the
              per-credential onboarding flag, so this renders nothing for
              returning users. The modal is the expanded state; collapsing it
              leaves only the gated composer + its "Add funds" peeking card,
              which is the single re-entry point back into the flow. Mounted at
              the layout level so the flow survives navigation between /chat/new
              and a conversation while funding is still pending.
            */}
                <OnboardingModal />
                <SettingsModal
                  open={settingsOpen}
                  onOpenChange={setSettingsOpen}
                  initialCategory={settingsInitialCategory}
                  restoring={settingsRestoring}
                />
                <BalanceFundsModal open={fundingOpen} onOpenChange={setFundingOpen} />
                {solanaRailAvailable() ? (
                  <SolanaFundsModal open={solanaFundsOpen} onOpenChange={setSolanaFundsOpen} />
                ) : null}
                <ChatSearchModal open={searchOpen} onOpenChange={setSearchOpen} />
                <ShortcutsModal open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
              </RailOnboardingProvider>
            </SyncSetupProvider>
          </SidebarProvider>
        </TooltipProvider>
      ) : null}
      {showOverlay ? <SessionLockPanel frostIn={lockNeeded && everUnlockedRef.current} /> : null}
    </>
  )
}

// Backwards-compatible standalone shape — used by tests that mount the
// chat surface directly without going through the file-route layout.
// Defaults to the empty-state branch so no URL param is required.
export function ChatView() {
  return (
    <ChatViewLayout>
      <Chat emptyState />
    </ChatViewLayout>
  )
}

/**
 * `emptyState` (/chat/new) forces `currentConversationId` to null on mount, so
 * a stale pointer can't show another chat's messages; the first send creates
 * the id and replace-navigates to it. `conversationId` (/chat/$id) is the source
 * of truth; an unknown id redirects to /chat/new.
 */
export interface ChatProps {
  emptyState?: boolean
  conversationId?: string
}

export function Chat({ emptyState = false, conversationId }: ChatProps = {}) {
  const dispatch = useDispatch<AppDispatch>()
  // `useRouter({ warn: false })` returns undefined when the
  // component is mounted outside a RouterProvider (most chat-view
  // unit tests). The route-driven effects no-op in that case — the
  // composer and message-render paths under test don't need
  // navigation. In production the router is always present.
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | undefined
  const codec = useCodec()
  // URL ↔ slice alignment, the mismatch-gated message selectors, and
  // on-demand conversation loading live in use-conversation-switch.ts.
  const { messages, allMessages, currentConversationId, hydrationStatus } = useConversationSwitch({
    emptyState,
    conversationId,
    router,
    codec,
  })
  const compactionInProgress = useSelector(selectCompactionInProgressForCurrentConversation)
  const streamingMessageId = useSelector(selectStreamingMessageIdForCurrentConversation)
  const onDevicePhase = useSelector(selectOnDevicePhaseForCurrentConversation)
  const reserveConfirmedAt = useSelector(selectReserveConfirmedAtForCurrentConversation)
  const imageStreamProgress = useSelector(selectImageStreamProgressForCurrentConversation)
  const imageStreamPreview = useSelector(selectImageStreamPreviewForCurrentConversation)
  const error = useSelector((s: RootState) => s.conversation.error)
  const lastActualTokens = useSelector((s: RootState) => s.conversation.lastActualTokens)
  const isStreaming = streamingMessageId !== null
  // A connector prompt is open on this chat's turn: its primary action is the
  // one cyan element in view, so the composer's button steps back. It
  // still stops the turn (and the prompt with it).
  const promptOpen = useSyncExternalStore(
    subscribePromptsOpen,
    () => streamingMessageId !== null && promptsOpen(streamingMessageId),
    () => false,
  )
  const composerWaits = import.meta.env.VITE_ZS_CONNECTORS === '1' && promptOpen
  // The empty state is vertically centered, so a chip row appearing in the
  // composer would move the card's bottom edge (and the + menu under the
  // user's pointer) down by half the row's height. The same height as margin
  // below the composer holds that edge still: the row pushes the card's top
  // and the greeting up instead. Written straight to the element in a layout
  // effect and in the observer's callback, both before paint, so no frame is
  // ever painted with the row but without its margin (a state round-trip
  // painted that frame, which read as a jump).
  const composerWrapRef = useRef<HTMLDivElement | null>(null)
  const [chipsRowEl, chipsRowRef] = useState<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const wrap = composerWrapRef.current
    if (!wrap) return
    const apply = () => {
      const h = emptyState && chipsRowEl ? chipsRowEl.getBoundingClientRect().height : 0
      // + the card's gap-2, which the row's arrival also adds.
      wrap.style.marginBottom = h > 0 ? `${h + 8}px` : ''
    }
    apply()
    const ro =
      chipsRowEl && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(apply) : null
    if (ro && chipsRowEl) ro.observe(chipsRowEl)
    return () => {
      ro?.disconnect()
      wrap.style.marginBottom = ''
    }
  }, [chipsRowEl, emptyState])

  // Empty-state greeting. Picked exactly once per seat and then held
  // fixed. The quick-action state and handlers live in
  // use-quick-actions.ts, wired further down once the model-selection
  // and submit paths they read are in scope.
  const conversationsByRecency = useSelector(selectConversationsByUpdatedAtDesc)
  const { name: displayName, loaded: displayNameLoaded } = useDisplayName(codec)
  // A freshly-created account's first session gets the dedicated welcome
  // greeting, keyed off the same onboarding welcome latch that opens the modal.
  const { firstRun: isFirstRunAccount } = useOnboarding()
  const buildGreetingContext = useCallback((): GreetingContext => {
    const mostRecent = conversationsByRecency[0]
    const lastActivityMs = mostRecent ? Date.parse(mostRecent.updatedAt) : null
    return {
      hour: new Date().getHours(),
      name: displayName.trim(),
      hasHistory: conversationsByRecency.length > 0,
      isReturning: lastActivityMs !== null && Date.now() - lastActivityMs > RETURNING_AFTER_MS,
      isFirstRun: isFirstRunAccount,
    }
  }, [conversationsByRecency, displayName, isFirstRunAccount])

  // Pick once, but defer until conversation history has hydrated (so the
  // returning-user "Welcome back." logic sees real data) AND the encrypted
  // display name has decrypted (so a personalized line isn't picked before the
  // name is available). Warm navs (already hydrated + loaded) resolve
  // synchronously here to avoid a flash; otherwise the effect fills in once both
  // are ready.
  const greetingPickedRef = useRef(false)
  const greetingReady = hydrationStatus === 'ready' && displayNameLoaded
  const [greeting, setGreeting] = useState(() => {
    if (!greetingReady) return ''
    greetingPickedRef.current = true
    return pickGreeting(buildGreetingContext())
  })
  useEffect(() => {
    if (greetingPickedRef.current) return
    if (!greetingReady) return
    greetingPickedRef.current = true
    setGreeting(pickGreeting(buildGreetingContext()))
  }, [greetingReady, buildGreetingContext])

  // Draft, staged attachments, prompt history, and the composer focus
  // wiring live in use-composer-draft.ts.
  const {
    draft,
    setDraft,
    trimmedDraft,
    pendingAttachments,
    setPendingAttachments,
    attachmentError,
    clearAttachmentError,
    fileInputRef,
    composerRef,
    acceptAttachment,
    onPaste,
    handleArrowKey,
    resetPromptHistory,
  } = useComposerDraft({ messages, conversationId, emptyState })
  // "Continue in a new chat" (the connectors refusal card) carries its unsent
  // message into the new chat's composer.
  useEffect(() => {
    if (!emptyState) return
    const carried = takeNewChatDraft()
    if (carried !== null) setDraft(carried)
  }, [emptyState, setDraft])

  // Pre-send per-conversation system-prompt override for a brand-new chat: held
  // here until the conversation is created on first send, then seeded onto it
  // (submitUserMessage). Only meaningful in emptyState; an existing conversation
  // owns its override on the slice entity. Cleared after the send.
  const [pendingSystemPrompt, setPendingSystemPrompt] = useState('')

  // Picker selection, stale-pair recovery, per-conversation continuity,
  // and cold-start auto-pick live in use-model-selection.ts.
  const {
    sel,
    autoMode,
    setSel,
    uniqueModels,
    selectionReady,
    staleBanner,
    dropdownRef,
    messageProducesImageOutput,
  } = useModelSelection({ currentConversationId })
  // Must match the listener's edit-vs-generate routing. Auto mode stays
  // `stream`: the classifier doesn't run on keystrokes, so any preview of the
  // route would mislead.
  const sendMode = useMemo<'stream' | 'image' | 'image_edit'>(() => {
    if (autoMode) return 'stream'
    const info = sel.modelInfo
    if (!info) return 'stream'
    const producesImage = (info.outputModalities ?? []).some((m) => m.toLowerCase() === 'image')
    if (!producesImage) return 'stream'
    const canEdit = servesImageEdit(info)
    const canGen = servesImageGen(info)
    const hasAttachment = pendingAttachments.length > 0
    if (canEdit && hasAttachment) return 'image_edit'
    if (canGen) return 'image'
    if (canEdit) return 'image_edit'
    return 'stream'
  }, [autoMode, sel.modelInfo, pendingAttachments.length])
  // The send button no longer signals image mode — image capability is now
  // surfaced by the composer's capability glyphs. The icon is constant; only
  // `sendMode` (routing) and `sendModeLabel` (aria/title) still vary.
  const SendModeIcon = ArrowUp
  const sendModeLabel =
    sendMode === 'image_edit'
      ? 'Edit image'
      : sendMode === 'image'
        ? 'Generate image'
        : 'Send message'
  // Composer settings applicability. All three are chat (/v1/responses) turn
  // concerns — a dedicated image-output model (sendMode 'image'/'image_edit',
  // served via /v1/images/*) uses none of them: its image count is fixed at
  // n=1 (state/conversation/listeners.ts), and it runs no tool loop or sampling
  // knobs. So gate on the stream path and let the trigger go inert when nothing
  // applies, rather than showing settings that do nothing.
  const settingsShowText = sendMode === 'stream'
  const settingsShowWebSearch =
    sendMode === 'stream' &&
    sel.modelInfo?.toolUse !== false &&
    (sel.builtinTools ?? []).some((t) => isWebSearchTool(t.type))
  const settingsShowImageTools = sendMode === 'stream' && modelInfoOffersImageTools(sel.modelInfo)
  // Reasoning depth: offered only when the operator advertises a reasoning
  // capability WITH an effort taxonomy (`/v1/zs/details` →
  // reasoning.allowed_efforts). A reasoning model with no advertised efforts has
  // nothing to pick, so the control stays hidden (reasoning still happens at the
  // backend default; this only surfaces a knob when there's a choice to make).
  const reasoningEfforts = sel.modelInfo?.reasoning?.allowedEfforts ?? []
  const settingsShowReasoning =
    sendMode === 'stream' &&
    sel.modelInfo?.reasoning?.supported === true &&
    reasoningEfforts.length > 0
  // The docs tool is client-executed, so unlike Web search it needs no operator
  // advertisement — only a chat-path turn on a tool-capable model.
  const settingsShowDocsTool = sendMode === 'stream' && sel.modelInfo?.toolUse !== false
  // Per-conversation system-prompt override — a chat-path concern. Available on
  // a brand-new chat too (emptyState): the composer holds the override as a
  // pending draft and seeds it onto the conversation at first send.
  const settingsShowUserPrompt =
    sendMode === 'stream' && (currentConversationId !== null || emptyState)
  const composerHasSettings =
    settingsShowText ||
    settingsShowWebSearch ||
    settingsShowImageTools ||
    settingsShowReasoning ||
    settingsShowDocsTool ||
    settingsShowUserPrompt
  // An edit turn needs a seed image: one staged on this turn, or a prior
  // image somewhere in the conversation (mirrors the listener's
  // `mostRecentImage` fallback). An edit-only model with neither would fail
  // closed at dispatch, so we block the send and surface a chip rather than
  // promising "Edit image" on a button that can't deliver. Only the edit-only
  // branch can hit this: a dual gen+edit model with no attachment routes to
  // generation (`sendMode === 'image'`), and any attachment satisfies the seed.
  const hasConversationImage = useMemo(
    () => messages.some((m) => m.items.some((it) => it.type === 'image')),
    [messages],
  )
  const editNeedsSeed =
    sendMode === 'image_edit' && pendingAttachments.length === 0 && !hasConversationImage
  // Sticky-scroll / anchor-on-send / bottom-spacer logic lives in
  // use-scroll-behavior.ts — extracted intact, including its deliberate
  // dependency arrays.
  const { scrollRef, spacerRef, isAtBottom, onScrollContainer, handleJumpToLatest } =
    useScrollBehavior({ messages, conversationId })

  // Context-window projection + the allow/compact/block gate live in
  // use-context-projection.ts.
  const {
    contextWindow,
    maxOutputTokens,
    projectedTokens,
    contextProjection,
    contextLimitReached,
    imageModalityUnsupported,
  } = useContextProjection({ messages, trimmedDraft, modelInfo: sel.modelInfo })

  // Reads the settlement-suppressed balance the sidebar shows, so nothing flaps
  // mid-turn. Advisory: the post-reserve max_price check is the authority. ONE
  // rule: mode changes only WHAT is measured, never whether the gate applies,
  // and no account state gets a suppression branch.
  //
  // In Auto, measure the `text-general` route representative, not the persisted
  // pair, which is a paid model even for a $0 trial user whose Auto turns go
  // free-only. That is also why no free-trial exemption is needed: a free-only
  // account's representative is free or absent, and both estimate zero.
  const afford = useAffordability()
  const autoRep = useMemo(
    () => (autoMode ? resolveRepresentativeRow('text-general', uniqueModels.rows, afford) : null),
    [autoMode, uniqueModels.rows, afford],
  )
  const gateModelInfo = autoMode ? (autoRep?.row.defaultModelInfo ?? null) : sel.modelInfo
  // Does the catalog actually offer a zero-cost model right now? Gates the
  // low-balance gate's "Use a free model" escape hatch — never offer a way out
  // the picker can't deliver.
  const hasFreeModel = useMemo(
    () => uniqueModels.rows.some((r) => afford.isFree(r.defaultModelInfo)),
    [uniqueModels.rows, afford],
  )
  // Is there a PAID model the user could switch to and still send? Gates the
  // gate card's cheaper-model copy, and — by its absence — the free-model escape
  // hatch. Free rows are excluded via the intrinsic floor, because naming free
  // when a paid option remains would push users off paid models unnecessarily.
  const hasAffordablePaidModel = useMemo(
    () =>
      uniqueModels.rows.some(
        (r) =>
          !afford.isFree(r.defaultModelInfo) &&
          afford.isAffordable(r.defaultModelInfo, r.defaultBuiltinTools),
      ),
    [uniqueModels.rows, afford],
  )
  // Tools must come from the SAME operator as `modelInfo`: in Auto that's the
  // representative row's default operator, not the manual selection's (a
  // different operator advertising a different tool set, which would price the
  // tool-loop headroom and the in-loop image budget against a node this turn
  // never reaches).
  const gateBuiltinTools = autoMode
    ? (autoRep?.row.defaultBuiltinTools ?? EMPTY_BUILTIN_TOOLS)
    : sel.builtinTools
  // A fresh turn on this model is affordable, so the history is what gates:
  // the cheapest fix is a new chat, not a deposit or a downgrade.
  // `messages.length` is load-bearing: a big paste into an empty chat gates the
  // same way, and "new chat" from /chat/new would be a button that does nothing.
  const lowBalanceConversationDriven =
    messages.length > 0 && afford.isAffordable(gateModelInfo, gateBuiltinTools)
  // The connectors guardrails, predicted for the next turn against the same
  // model the estimate prices (Auto: the representative). The node is the
  // manual selection's; Auto has none until the router picks one at send time.
  const { operator: selOperator, ephemeralRecipient: selRecipient } = sel
  const guardNode = useMemo(
    () => guardNodeFor(autoMode, { operator: selOperator, ephemeralRecipient: selRecipient }),
    [autoMode, selOperator, selRecipient],
  )
  const guardWebSearchEnabled = useWebSearchEnabled()
  const guardConnectorToolBytes = useConnectorToolDefinitionBytes()
  useWarmConnectorTools()
  const activeConnectors = useSelector(selectActiveConnectorsForView)
  const connectorGuard = useConnectorGuard({
    activeConnectors,
    allMessages,
    autoMode,
    modelId: autoMode ? (autoRep?.row.modelId ?? null) : sel.selectedModelId,
    modelSupportsTools: gateModelInfo?.toolUse !== false,
    node: guardNode,
    webSearchEnabled: guardWebSearchEnabled,
    webToolsAdvertised: (gateBuiltinTools ?? []).some((t) => isWebSearchTool(t.type)),
    connectorToolBytes: guardConnectorToolBytes,
  })
  // The paying account's balance gates the send on either rail. The free
  // allowance below is the Algorand app's, so on Solana it reads unknown and
  // shows nothing.
  const payer = usePayer()
  const algorandAddress = payer.rail === 'algorand' ? payer.address : null
  const { lowBalanceGate, lowBalanceWarning, estimatedMaxSpendMicroUsdc } = useLowBalance({
    address: payer.address,
    rail: payer.rail,
    modelInfo: gateModelInfo,
    builtinTools: gateBuiltinTools,
    inputTokens: contextProjection.projected,
    maxOutputTokens,
    connectorGuard,
  })
  // The sidebar counter's predicate, so card and counter can't disagree.
  // Measured against the manual selection, NOT `gateModelInfo`: using Auto's
  // representative here is the fork that shared predicate exists to prevent.
  const { usdcOptedIn } = useAccountBalance(algorandAddress)
  const freeQuotaApplies = resolveFreeQuotaApplies({
    afford,
    usdcOptedIn,
    autoMode,
    selectedModelInfo: sel.modelInfo,
  })
  const freeQuota = useFreeQuota(algorandAddress)

  // A document chip is sendable only once extraction lands as `ready`; an
  // `extracting`/`error` doc must not gate-open send (it would be dropped or
  // the turn left empty). Images are always sendable once staged.
  const hasSendableAttachment = pendingAttachments.some((a) =>
    a.kind === 'image' ? true : a.status === 'ready',
  )
  const documentExtracting = pendingAttachments.some(
    (a) => a.kind === 'document' && a.status === 'extracting',
  )
  // First-run funding gate: a brand-new, still-pending account can't send
  // until it's funded (the onboarding flow is the nudge). Returning users and
  // welcome-grant/silently-funded accounts aren't gated — see
  // ../onboarding/onboarding-context. Inert (false) outside the provider, so
  // tests that mount <Chat> directly are unaffected.
  const {
    fundingRequired,
    balances: onboardingBalances,
    restore: restoreOnboarding,
    shortDeposit: onboardingShortDeposit,
    reserveShortfall: onboardingReserveShortfall,
    swapUnavailable: onboardingSwapUnavailable,
  } = useOnboarding()
  // Keyed to the ModelInfo actually measured: in Auto it is null while the
  // representative probes, and a persisted-pair guard would read that zero
  // estimate as free and release the funding gate early.
  const selectedTurnIsFree = gateModelInfo !== null && estimatedMaxSpendMicroUsdc === 0n
  const readyForFreeTurn = onboardingBalances?.usdcOptedIn === true
  const effectiveFundingRequired = resolveFundingRequired({
    fundingRequired,
    selectedTurnIsFree,
    readyForFreeTurn,
  })
  // On Solana a paid message also needs SOL for its ticket's rent, which the
  // USDC-only low-balance gate can't see. A free turn opens no ticket.
  const solanaSendBlock = useSolanaSendBlock(payer.address, payer.rail === 'solana')
  const solanaFundingGate = selectedTurnIsFree ? null : solanaSendBlock
  const canSend =
    !isStreaming &&
    !compactionInProgress &&
    selectionReady &&
    (trimmedDraft.length > 0 || hasSendableAttachment) &&
    !documentExtracting &&
    !contextLimitReached &&
    !editNeedsSeed &&
    !effectiveFundingRequired &&
    !lowBalanceGate &&
    solanaFundingGate === null

  // Dispatch a submission with explicit content (used by the composer Send and
  // by the one-press "Surprise me" quick action, which can't read the not-yet-
  // committed draft from state). Clears the composer and, on the empty-state
  // seat, replace-navigates to the materialized /chat/$id.
  const dispatchSubmit = useCallback(
    (content: string, attachments: AttachmentInput[]) => {
      // Submits at once even when compaction is due: the listener compacts
      // after the message lands, before the assistant turn starts.

      // Seed the pre-send override only when creating a new conversation
      // (emptyState); submitUserMessage ignores it when one already exists.
      const seedPrompt = emptyState && pendingSystemPrompt.trim() ? pendingSystemPrompt : undefined
      const newId = dispatch(
        submitUserMessage({
          content,
          attachments,
          systemPrompt: seedPrompt,
          // A new chat's + menu choices, like the prompt override.
          ...(emptyState && activeConnectors.length > 0 ? { activeConnectors } : {}),
        }),
      )
      setDraft('')
      setPendingAttachments([])
      setPendingSystemPrompt('')
      resetPromptHistory()
      // `replace` keeps /chat/new out of the back stack: sending is
      // composition, not navigation.
      //
      // Focus waits for the navigation on the empty seat, which remounts the
      // composer: window events don't queue for listeners that don't exist
      // yet. On a populated seat a rAF is enough, and fixes focus left on Send
      // after it swapped to Stop.
      if (emptyState && typeof newId === 'string') {
        void router
          ?.navigate({
            to: '/chat/$id',
            params: { id: newId },
            replace: true,
          })
          .then(() => requestAnimationFrame(requestComposerFocus))
      } else {
        requestAnimationFrame(requestComposerFocus)
      }
    },
    [dispatch, emptyState, pendingSystemPrompt, activeConnectors, resetPromptHistory, router],
  )

  const send = useCallback(() => {
    if (!canSend) return
    // Only `ready` documents are sendable; in-flight / errored ones are skipped.
    const attachments: AttachmentInput[] = pendingAttachments.flatMap((a): AttachmentInput[] => {
      if (a.kind === 'document') {
        if (a.status !== 'ready' || a.text === undefined) return []
        return [
          {
            kind: 'document',
            id: a.id,
            name: a.name,
            mime: a.mime,
            text: a.text,
            bytes: a.bytes,
          },
        ]
      }
      return [{ kind: 'image', id: a.id, mime: a.mime, dataUrl: a.dataUrl }]
    })
    // Before the dispatch, while this click is still a user gesture; it never
    // holds the turn.
    if (import.meta.env.VITE_ZS_CONNECTORS === '1' && activeConnectors.includes('drive')) {
      connectorsUiModule?.driveSendGesture()
    }
    dispatchSubmit(trimmedDraft, attachments)
  }, [canSend, pendingAttachments, trimmedDraft, dispatchSubmit, activeConnectors])

  // Quick-action pills (image-gen / image-edit / surprise / ideas) live
  // in use-quick-actions.ts — a separate hook rather than part of
  // useComposerDraft because applyQuickAction needs the fully-wired
  // dispatchSubmit above.
  const {
    activeAction,
    setActiveAction,
    ideasOpen,
    setIdeasOpen,
    ideaPreview,
    setIdeaPreview,
    fillComposerForAction,
    applyQuickAction,
  } = useQuickActions({
    setDraft,
    composerRef,
    fileInputRef,
    autoMode,
    sel,
    setSel,
    selectionReady,
    isStreaming,
    compactionInProgress,
    contextLimitReached,
    editNeedsSeed,
    dispatchSubmit,
  })

  const stop = useCallback(() => {
    if (streamingMessageId === null) return
    dispatch(streamAbortRequested({ assistantMessageId: streamingMessageId }))
  }, [dispatch, streamingMessageId])

  // Esc cancels an in-flight assistant turn (mirror of the composer
  // stop button). Skips when another handler has already claimed the
  // key — e.g. the inline edit textarea's cancel-edit on Escape.
  useEffect(() => {
    if (!isStreaming) return
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      stop()
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [isStreaming, stop])

  const onDismissError = useCallback(() => {
    dispatch(chatErrorDismissed())
  }, [dispatch])

  const onStartNewChat = useCallback(() => {
    dispatch(chatErrorDismissed())
    void router?.navigate({ to: '/chat/new', replace: false })
  }, [dispatch, router])

  // The + menu's per-chat switches and the chips: the open conversation's list,
  // or a new chat's pending one until its first send creates it.
  const setActiveConnectors = useCallback(
    (next: readonly ChatVendorId[]) => {
      dispatch(
        currentConversationId
          ? conversationConnectorsSet({ id: currentConversationId, vendorIds: next })
          : pendingConnectorsSet(next),
      )
    },
    [dispatch, currentConversationId],
  )

  // Regenerate replaces an assistant turn (plus any downstream
  // messages, on a non-tail regenerate) rather than appending a
  // duplicate user message + new assistant pair. The slice reducer
  // truncates the affected slice; the listener kicks off a fresh
  // stream against the unchanged user tail using the currently
  // selected model (same path as a normal send).
  const onRegenerateAssistant = useCallback(
    (messageId: string, conversationId: string) => {
      dispatch(assistantMessageRegenerated({ messageId, conversationId }))
    },
    [dispatch],
  )

  // Edit replaces a user message's text/attachments in place and
  // truncates every later message in the same conversation, then
  // streams a fresh assistant reply against the edited tail. Same
  // send-path safety nets as a normal submit — the Save button is
  // gated by `selectionReady`, so no-model-selected / operator-
  // offline / model-changed-mid-edit flow through the existing
  // composer-side gates.
  const onEditUserMessage = useCallback(
    (
      messageId: string,
      conversationId: string,
      content: string,
      attachments: AttachmentInput[],
    ) => {
      dispatch(userMessageEdited({ messageId, conversationId, content, attachments }))
    },
    [dispatch],
  )

  // Fork copies the conversation prefix up to and including this assistant
  // message into a brand-new conversation, then navigates there with an empty,
  // focused composer. Pure copy — no stream, no regenerate, no resubmit. The
  // thunk awaits the atomic IDB write before returning the new id; the
  // route-driven `switchConversation` lazy-loads the copied prefix on arrival.
  const onForkFromMessage = useCallback(
    (messageId: string, conversationId: string) => {
      void (async () => {
        const newId = await dispatch(
          forkConversation(codec, {
            sourceConversationId: conversationId,
            throughMessageId: messageId,
          }),
        )
        if (!newId) return
        await router?.navigate({ to: '/chat/$id', params: { id: newId } })
        requestAnimationFrame(requestComposerFocus)
      })()
    },
    [dispatch, codec, router],
  )

  const onSubmit = useCallback(
    (e: React.SyntheticEvent<HTMLFormElement>) => {
      e.preventDefault()
      send()
    },
    [send],
  )

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (handleArrowKey(e)) return
      // Coarse primary pointer = soft keyboard: let Enter fall through to
      // the browser default (insert a newline) and rely on the Send button.
      // See src/lib/is-coarse-pointer.ts.
      if (e.key === 'Enter' && !e.shiftKey && !isCoarsePointer()) {
        e.preventDefault()
        if (contextLimitReached) return
        send()
      }
    },
    [contextLimitReached, handleArrowKey, send],
  )

  // Whether an image-viewer edit can run again, by whether it was attested-only.
  const editRerun = useMemo(() => {
    const view = {
      selected: sel,
      rows: uniqueModels.rows,
      attestedRows: uniqueModels.attestedRows,
    }
    return {
      open: pickRerunBinding(view, false) !== null,
      attested: pickRerunBinding(view, true) !== null,
    }
  }, [sel, uniqueModels.rows, uniqueModels.attestedRows])
  // Running a turn again drops its reply and everything after it before anything
  // is sent. For an edit nothing can run, that would trade a picture the user
  // paid for against an error, so it isn't offered (nor is the viewer's Edit).
  const canRerun = (prompt: ChatMessage): boolean => {
    const edit = prompt.viewerEdit
    if (edit === undefined) return true
    return (
      (edit.requireTee ? editRerun.attested : editRerun.open) &&
      findImageItem(allMessages, edit.imageId) !== null
    )
  }

  // Pre-compute the compacted-out messages each anchor "covers" — the
  // chronological range between the previous anchor (exclusive) and
  // this anchor (exclusive). Memoised on the full message list so the
  // expand affordance is fast even with many anchors.
  const anchorCoverage = useMemo(() => {
    const map = new Map<string, ChatMessage[]>()
    let prevAnchorCreatedAt: string | null = null
    for (const m of allMessages) {
      if (m.compactionAnchor && m.role === 'developer') {
        const covered = allMessages.filter(
          (x) =>
            x.compactedOut &&
            x.createdAt < m.createdAt &&
            (prevAnchorCreatedAt === null || x.createdAt > prevAnchorCreatedAt),
        )
        map.set(m.id, covered)
        prevAnchorCreatedAt = m.createdAt
      }
    }
    return map
  }, [allMessages])

  // Stale-retry-affordance cleanup: the most-recent terminal turn
  // surfaces Retry; an older terminal turn that's been superseded by a
  // later message keeps its terminalReason record but the affordance
  // stops surfacing. Resolves
  // Per-turn ContextMeter: only the most-recent completed assistant
  // turn carries it (Venice-shaped one-meter-at-a-time).
  const lastAssistantIdx = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'assistant') return i
    }
    return -1
  }, [messages])

  // A 'turn' error shows on the failed turn's status block when one was
  // seated, else as an inline tile, never both.
  const errorBucket: ErrorBucket | null = error ? categorizeError(error) : null

  // Composer-scoped status messages all flow through one PeekingCard channel
  // above the composer. The resolver picks the single highest-priority active
  // notice; the channel animates the handoff when it changes.
  const noOperators =
    !selectionReady &&
    !sel.isStale &&
    sel.hasResolvedOnce &&
    !uniqueModels.isProbingOperators &&
    sel.selectedModelId === null &&
    uniqueModels.rows.length === 0
  // Dangerous protocol-staleness: the deploy target's compat fingerprint moved
  // past this bundle's. Surfaced as the top-priority composer notice (see
  // use-composer-notice.ts) so it's front-and-center right where operator/model
  // features are used. Detection is app-wide (version-check); this only reads it.
  const dangerousStale = useDangerousStaleness()
  // Session-only dismissal of the low-balance WARNING, keyed to the model it was
  // dismissed for: switching models re-warns, a reload re-warns. The hard gate is
  // separate and never suppressed here. In Auto the warning is measured against
  // the route representative, so its dismissal must key to that representative's id
  // (not the persisted-pair selection) or dismissal wouldn't stick.
  const warningModelId = autoMode ? (autoRep?.row.modelId ?? null) : sel.selectedModelId
  const [dismissedWarningModelId, setDismissedWarningModelId] = useState<string | null>(null)
  const lowBalanceWarningDismissed =
    warningModelId !== null && dismissedWarningModelId === warningModelId
  // Sub-minimum deposit → display strings for the funding-gate peeking card
  // (the minimized-onboarding surface). Formatting lives here so the notice
  // module stays free of funding imports; the helper rounds the remaining
  // amount UP and makes received + remaining sum to the minimum.
  const shortDeposit = useMemo(
    () =>
      onboardingShortDeposit
        ? formatDepositShortfall(
            onboardingShortDeposit.receivedMicroalgos,
            DEPOSIT_LANE_MIN_MICROALGOS,
          )
        : null,
    [onboardingShortDeposit],
  )
  // The post-provisioning twin, in USD. Same split of responsibilities: the
  // context supplies the raw amounts, chat-view formats (ceil-rounding the ask
  // so following it actually crosses the reserve), the notice module stays free
  // of funding imports.
  const reserveShortfall = useMemo(
    () =>
      onboardingReserveShortfall
        ? {
            received: formatUsdcAmount(onboardingReserveShortfall.receivedMicroUsdc),
            remaining: formatUsdcShortfall(onboardingReserveShortfall.shortfallMicroUsdc),
          }
        : null,
    [onboardingReserveShortfall],
  )
  // The + as a plain attach button: the whole control without connectors, and
  // the connectors menu's stand-in while its chunk loads.
  const attachButton = (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={(e) => {
            // Pointer clicks only (detail ≥ 1): the pointer has
            // moved off the button, so the tooltip Radix reopens on
            // the focus that returns from the OS file dialog is
            // stale — blur to keep it dismissed. Keyboard activation
            // (Enter/Space → synthetic click, detail 0) keeps focus:
            // a focused button showing its tooltip is correct, and
            // dropping focus would strand keyboard users.
            if (e.detail !== 0) e.currentTarget.blur()
            fileInputRef.current?.click()
          }}
          aria-label="Attach file"
          data-testid="attach-image-button"
          className="rounded-full text-muted-foreground hover:text-foreground"
        >
          <Plus className="size-4" aria-hidden="true" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={2}>
        Attach file
      </TooltipContent>
    </Tooltip>
  )

  // The chat has connectors on and the selected model can't use them. One
  // dismissible card per chat and model; once dismissed, the paused chips are
  // the reminder. Switching back to a capable model clears it by itself.
  const [dismissedConnectorsKey, setDismissedConnectorsKey] = useState<string | null>(null)
  const unavailableModelKey =
    activeConnectors.length > 0 && connectorGuard.unavailable === 'model'
      ? `${currentConversationId ?? 'new'}:${autoMode ? (autoRep?.row.modelId ?? '') : (sel.selectedModelId ?? '')}`
      : null
  const connectorsUnavailableKey =
    unavailableModelKey !== null && unavailableModelKey !== dismissedConnectorsKey
      ? unavailableModelKey
      : null

  // Manual-compaction affordance + "look here" cue live in
  // use-manual-compaction-cue.ts. Must register after useScrollBehavior:
  // on a manual-compaction commit both the scroll effect and the cue's
  // anchor-watch effect queue scrollIntoView rAFs in the same commit,
  // and registration order decides which scroll lands last. Above the
  // composer notice, whose too-long card offers the same summarize.
  const {
    manualCompactionCutAvailable,
    manualFlashAnchorId,
    registerAnchorElement,
    onManualCompact,
  } = useManualCompactionCue({ messages, allMessages, isStreaming, compactionInProgress })
  // Only a cut that keeps the last exchange: the turn that failed must survive
  // the fold so it can be regenerated. The manual listener tries that cut
  // first, so a chat that has one never falls through to folding everything.
  // A summary that failed leaves the messages as they were, and asking again
  // would send the same summary input, so the offer waits for them to change.
  const [summarizeTriedOn, setSummarizeTriedOn] = useState<ChatMessage[] | null>(null)
  const onSummarizeTooLong = useMemo(() => {
    if (isStreaming || compactionInProgress || currentConversationId === null) return null
    if (summarizeTriedOn === messages) return null
    if (!hasCompactableCut(messages, K_TURNS_KEPT_INTACT_MANUAL)) return null
    return () => {
      setSummarizeTriedOn(messages)
      dispatch(chatErrorDismissed())
      onManualCompact(currentConversationId)
    }
  }, [
    isStreaming,
    compactionInProgress,
    currentConversationId,
    messages,
    summarizeTriedOn,
    dispatch,
    onManualCompact,
  ])

  const { notice: composerNotice, dismiss: dismissComposerNotice } = useComposerNotice({
    error,
    errorBucket,
    dangerousStale,
    fundingRequired: effectiveFundingRequired,
    // The RAW gate, not the composed one: a free-model-capable but still
    // unfunded account un-gates sends while onboarding stays incomplete, and
    // that window must keep a route back into the flow (notice 10).
    onboardingIncomplete: fundingRequired,
    shortDeposit,
    reserveShortfall,
    // Already gated on being on the swap path by the context, i.e. "the deposit
    // landed and a conversion is expected". Forward direction only — a stalled
    // USDC→ALGO refill is journaled but has no surface in this change.
    swapStalled:
      onboardingSwapUnavailable?.reason === 'stalled' &&
      onboardingSwapUnavailable.direction === 'algo-to-usdc',
    // Same predicate the funding picker uses to render its "Try it free" card,
    // so the nudge only advertises the trial when clicking through actually
    // reaches it.
    trialAvailable: sponsorTrialOffered(onboardingBalances),
    lowBalanceGate,
    lowBalanceWarning,
    solanaFundingGate,
    lowBalanceWarningDismissed,
    noOperators,
    attachmentError,
    imageModalityUnsupported,
    hasStagedImage: pendingAttachments.some((a) => a.kind === 'image'),
    // `sendMode === 'image'` with anything staged is provably a generation-only
    // model: sendMode resolves to 'image_edit' whenever the model can edit AND
    // an attachment is present, so reaching 'image' here means gen-but-not-edit.
    imageGenerationOnly: sendMode === 'image',
    hasStagedAttachment: pendingAttachments.length > 0,
    editNeedsSeed,
    contextLimitReached,
    contextIsEstimate: contextProjection.source === 'estimate',
    freeQuota,
    freeQuotaApplies,
    hasFreeModel,
    hasAffordablePaidModel,
    lowBalanceConversationDriven,
    connectorsUnavailableKey,
    onDismissConnectorsUnavailable: () => setDismissedConnectorsKey(connectorsUnavailableKey),
    onStartNewChat,
    onSummarize: onSummarizeTooLong,
    onFinishSetup: restoreOnboarding,
    onDismissError,
    clearAttachmentError,
    onDeposit: requestFundingOpen,
    onDismissLowBalanceWarning: () => setDismissedWarningModelId(warningModelId),
    // Just open the picker — committing a pick already writes `autoMode: false`
    // atomically with the pair (see ModelPicker.onPick), so flipping Auto off
    // here would strand the user in manual mode if they closed the dialog
    // without choosing.
    onChooseFreeModel: () => dropdownRef.current?.open(),
    onSwitchModel: () => dropdownRef.current?.open(),
  })
  const [noticeReserve, setNoticeReserve] = useState(0)

  const lastMessageRole = messages.length > 0 ? messages[messages.length - 1].role : null
  // Text content of the most-recent user turn, used by InlineErrorTile's
  // Retry action. Same "nearest prior user turn, non-empty" rule the seated-turn
  // retry gate below applies per row — keeps both retry shapes aligned. This one
  // needs the VALUE (it re-sends the text); the per-row gate needs only whether
  // one exists.
  const lastUserText = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        const t = extractTextContent(messages[i].items)
        return t.length > 0 ? t : null
      }
    }
    return null
  }, [messages])
  const hasSeatedFailedAssistant =
    lastAssistantIdx >= 0 &&
    lastAssistantIdx === messages.length - 1 &&
    messages[lastAssistantIdx].terminalReason !== null &&
    messages[lastAssistantIdx].terminalReason !== 'completed-clean'
  const showInlineErrorTile =
    errorBucket === 'turn' &&
    error !== null &&
    !isStreaming &&
    !hasSeatedFailedAssistant &&
    lastMessageRole === 'user'
  const errorOverrideForLastTurn =
    errorBucket === 'turn' && error !== null && !isStreaming && hasSeatedFailedAssistant
      ? error
      : null
  // A tainted conversation refused before payment. It gets its own card in
  // place of the turn's error, once, and no copy in the composer. Only the
  // pending refusal (the node's key not checked yet) offers a retry: a node
  // judged not attested refuses again.
  const connectorRefusalPending = error?.code === 'connector_attestation_pending'
  const showConnectorRefusal =
    import.meta.env.VITE_ZS_CONNECTORS === '1' &&
    (error?.code === 'connector_attested_required' || connectorRefusalPending) &&
    (showInlineErrorTile || errorOverrideForLastTurn !== null)
  // The refused turn is usually seated, so trying again replaces it.
  const refusedTurn = hasSeatedFailedAssistant ? messages[lastAssistantIdx] : null
  const onRetryRefusal = () => {
    if (currentConversationId === null) return
    dispatch(
      refusedTurn !== null
        ? assistantMessageRegenerated({
            messageId: refusedTurn.id,
            conversationId: currentConversationId,
          })
        : assistantTurnRetried({ conversationId: currentConversationId }),
    )
  }
  const onContinueInNewChat = useCallback(() => {
    // The unsent message goes along; the connector history doesn't.
    if (lastUserText !== null) setNewChatDraft(lastUserText)
    onStartNewChat()
  }, [lastUserText, onStartNewChat])
  // Where the web-search row sits: after the first turn that ran a
  // connector, or, once compaction has folded that turn away, after the summary
  // that stands in for it — the chat is tainted either way.
  const connectorsLineAfterId = useMemo(() => {
    if (!(import.meta.env.VITE_ZS_CONNECTORS === '1')) return null
    const turn = messages.find((m) => !m.compactedOut && messagesUseConnectors([m]))
    if (turn) return turn.id
    if (!connectorGuard.tainted) return null
    return messages.find((m) => m.compactionAnchor)?.id ?? null
  }, [messages, connectorGuard.tainted])
  // Not after a turn still streaming: it waits for that turn's footer.
  const connectorsLineAfter = (id: string): ReactNode =>
    ConnectorsThreadLine && id === connectorsLineAfterId && id !== streamingMessageId ? (
      <Suspense fallback={null}>
        <ConnectorsThreadLine onNewChat={onStartNewChat} />
      </Suspense>
    ) : null

  // The user turn whose inline editor is open — at most one, so opening an
  // editor closes any other. Sending the edit replaces every turn after it, so
  // those dim and a thread event between them says so.
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null)
  const onEditingChange = useCallback((id: string, editing: boolean) => {
    setEditingMessageId((current) => (editing ? id : current === id ? null : current))
  }, [])
  // An editor belongs to the conversation it was opened in.
  useEffect(() => setEditingMessageId(null), [currentConversationId])
  const editingIdx =
    editingMessageId === null ? -1 : messages.findIndex((m) => m.id === editingMessageId)
  const replacedByEdit =
    editingIdx === -1 ? [] : messages.slice(editingIdx + 1).filter((m) => !m.compactionAnchor)
  const replacedByEditCopy =
    replacedByEdit.length === 0
      ? null
      : replacedByEdit.length > 1
        ? `Sending replaces the ${replacedByEdit.length} messages below`
        : replacedByEdit[0].role === 'assistant'
          ? 'Sending replaces the reply below'
          : 'Sending replaces the message below'

  // /chat/new layout: thread region collapses, composer is vertically
  // centered (Venice's new-chat shape). On first send the route
  // navigation replaces /chat/new with /chat/$id, and the layout
  // naturally switches to the bottom-anchored populated shape because
  // `emptyState` becomes false. CSS-only transition; the composer card
  // dimensions and styling are unchanged.
  const showEmptyStateLayout = emptyState
  return (
    <main
      data-testid="chat-surface"
      data-empty-state={showEmptyStateLayout ? 'true' : 'false'}
      className={cn(
        'flex h-dvh min-h-0 flex-col bg-background px-2 text-foreground md:px-4',
        showEmptyStateLayout && 'relative isolate justify-center pt-[10vh] pb-[10vh]',
      )}
    >
      {/*
        New-chat-only ambient accent: a wide, soft accent oval anchored off
        the top-right corner (its center sits above the top edge, so only the
        lower arc shows — same technique as the marketing `.zs-glow`), echoing
        the /migrate treatment but dialed back for the utilitarian chat
        surface. The elliptical radial-gradient reads broad rather than a
        round blob. Sits behind content via -z-10 in main's isolated stacking
        context (only present in the empty-state layout), and unmounts once a
        conversation is active. Decorative + pointer-events-none.
      */}
      {showEmptyStateLayout && (
        <div
          aria-hidden="true"
          data-testid="new-chat-corner-glow"
          className="pointer-events-none absolute inset-0 -z-10 hidden bg-[radial-gradient(1000px_600px_at_88%_-6%,var(--zs-glow-faint),transparent_60%)] dark:block"
        />
      )}

      <SyncActiveOperatorBinding />
      <style>{pendingIndicatorCss}</style>

      {/* The `import.meta.env.DEV` literal, not a runtime flag: the build
          replaces it with `false` and drops the dev panel and the request log
          it reads. */}
      {import.meta.env.DEV && error && categorizeError(error) === 'dev' ? (
        <div className="mx-auto w-full max-w-3xl">
          <DevErrorBanner payload={error} onDismiss={onDismissError} />
        </div>
      ) : null}

      {import.meta.env.DEV ? (
        <DevPanelPortal
          contextMeter={
            contextWindow !== null ? (
              <ContextMeter
                projected={projectedTokens}
                actual={lastActualTokens}
                window={contextWindow}
              />
            ) : null
          }
          error={error}
          errorBucket={errorBucket}
          errorSurfaceVisible={
            // A turn error shows as the inline tile before the assistant turn
            // is seated and in its status block after.
            (errorBucket === 'turn' && (showInlineErrorTile || hasSeatedFailedAssistant)) ||
            errorBucket === 'blocker' ||
            errorBucket === 'dev'
          }
          onDismissError={onDismissError}
        />
      ) : null}

      {showEmptyStateLayout ? null : (
        <div
          ref={scrollRef}
          onScroll={onScrollContainer}
          className="min-h-0 flex-1 overflow-y-auto"
        >
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 px-1 pt-20 pb-10 md:pt-30">
            {messages.length === 0
              ? null
              : messages.map((m, idx) => {
                  if (m.role === 'developer' && m.compactionAnchor) {
                    // A Fragment even without the row, so the row arriving
                    // never remounts the anchor and closes it.
                    return (
                      <Fragment key={m.id}>
                        <CompactionAnchorView
                          anchor={m}
                          summary={extractTextContent(m.items)}
                          covered={anchorCoverage.get(m.id) ?? []}
                          contextWindow={contextWindow}
                          streamingMessageId={streamingMessageId}
                          isStreaming={isStreaming}
                          onRegenerateAssistant={onRegenerateAssistant}
                          flash={manualFlashAnchorId === m.id}
                          registerAnchorElement={registerAnchorElement}
                        />
                        {connectorsLineAfter(m.id)}
                      </Fragment>
                    )
                  }
                  const text = extractTextContent(m.items)
                  const isSuperseded = idx < messages.length - 1
                  // Retry/Regenerate need only that a non-empty user turn
                  // precedes this row — never its text (the handlers re-derive
                  // the prefix from the store by message id). `break` on the
                  // FIRST user message regardless of its text: the rule is
                  // "the nearest prior user turn is non-empty", not "some
                  // earlier one was". An image-viewer edit has its own rule
                  // on top (`canRerun`).
                  let promptCanRerun = false
                  for (let i = idx - 1; i >= 0; i--) {
                    if (messages[i].role === 'user') {
                      promptCanRerun =
                        extractTextContent(messages[i].items).length > 0 && canRerun(messages[i])
                      break
                    }
                  }
                  // Stale-retry hide-when-superseded: only the most-recent
                  // terminal turn surfaces Retry. The terminalReason record
                  // stays on older messages; only the affordance gates.
                  const canRetry =
                    m.role === 'assistant' &&
                    m.terminalReason !== null &&
                    RETRY_REASONS.has(m.terminalReason) &&
                    !isSuperseded &&
                    promptCanRerun
                  // Regenerate is allowed on any terminated assistant turn
                  // that isn't part of a compaction rollup. Clicking it on
                  // an earlier turn truncates downstream messages and
                  // streams a replacement against the prior user tail.
                  const canRegenerate =
                    m.role === 'assistant' &&
                    !m.compactedOut &&
                    !m.compactionAnchor &&
                    m.terminalReason !== null &&
                    promptCanRerun
                  // "Ask again" on a connector line regenerates the turn. It
                  // also reaches a turn a lock or logout cut off: that one
                  // never recorded an end, so it has no footer to regenerate
                  // from. Not the turn that is streaming now.
                  const canAskAgain =
                    canRegenerate ||
                    (m.role === 'assistant' &&
                      !m.compactedOut &&
                      !m.compactionAnchor &&
                      m.terminalReason === null &&
                      m.id !== streamingMessageId &&
                      promptCanRerun)
                  // Fork mirrors Regenerate's exclusions (assistant, terminated,
                  // not part of a compaction rollup) but needs no prior user
                  // turn — it copies the whole prefix regardless. The streaming
                  // message is excluded by `terminalReason !== null`.
                  const canFork =
                    m.role === 'assistant' &&
                    !m.compactedOut &&
                    !m.compactionAnchor &&
                    m.terminalReason !== null
                  // Edit is allowed on any user message that isn't part of
                  // a compaction rollup and while no stream is in flight.
                  // Save's selectionReady gate is checked by MessageView at
                  // dispatch time so the model-selection logic stays in
                  // one place (same path as composer Send).
                  const canEdit =
                    m.role === 'user' &&
                    !m.compactedOut &&
                    !m.compactionAnchor &&
                    !isStreaming &&
                    !compactionInProgress &&
                    canRerun(m)
                  const isThisStreaming = m.role === 'assistant' && m.id === streamingMessageId
                  const isMostRecentTerminalAssistant =
                    m.role === 'assistant' &&
                    idx === lastAssistantIdx &&
                    m.terminalReason === 'completed-clean' &&
                    !isThisStreaming
                  // Catalog copy for the seated failed turn's status block.
                  // Only the most-recent terminally-failed assistant turn
                  // carries the live error payload; older failed turns show
                  // only the generic reason so the same state.error value
                  // doesn't bleed onto unrelated history.
                  const errorCopyForThisTurn =
                    m.role === 'assistant' &&
                    idx === lastAssistantIdx &&
                    errorOverrideForLastTurn !== null &&
                    !showConnectorRefusal
                      ? errorOverrideForLastTurn.copy
                      : null
                  // The refused turn has nothing to show but an error; the
                  // refusal card below says it, once.
                  if (
                    showConnectorRefusal &&
                    idx === lastAssistantIdx &&
                    m.role === 'assistant' &&
                    m.items.length === 0
                  ) {
                    return null
                  }
                  const view = (
                    <MessageView
                      key={m.id}
                      message={m}
                      text={text}
                      isPending={
                        m.role === 'assistant' && m.id === streamingMessageId && text === ''
                      }
                      onDevicePhase={isThisStreaming ? onDevicePhase : null}
                      reserveConfirmedAt={isThisStreaming ? reserveConfirmedAt : null}
                      imageStreamProgress={isThisStreaming ? imageStreamProgress : null}
                      imageStreamPreview={isThisStreaming ? imageStreamPreview : null}
                      isThisStreaming={isThisStreaming}
                      canRetry={canRetry && !showConnectorRefusal}
                      canRegenerate={canRegenerate}
                      canAskAgain={canAskAgain}
                      canFork={canFork}
                      canEdit={canEdit}
                      selectionReady={selectionReady}
                      compactionInProgress={compactionInProgress}
                      onRegenerateAssistant={onRegenerateAssistant}
                      onForkFromMessage={onForkFromMessage}
                      onEditUserMessage={onEditUserMessage}
                      isStreaming={isStreaming}
                      showLastTurnMeter={isMostRecentTerminalAssistant}
                      contextWindow={contextWindow}
                      errorCopyOverride={errorCopyForThisTurn}
                      manualCompactionCutAvailable={
                        isMostRecentTerminalAssistant && manualCompactionCutAvailable
                      }
                      onManualCompact={onManualCompact}
                      expectImageOutput={isThisStreaming && messageProducesImageOutput(m.model)}
                      dimmed={editingIdx !== -1 && idx > editingIdx}
                      editing={m.id === editingMessageId}
                      onEditingChange={onEditingChange}
                    />
                  )
                  // Always a Fragment, so a thread event arriving after the turn
                  // (the web-search row when its stream ends, the edit row when
                  // an editor opens) never changes this slot's element type:
                  // that would remount the turn and drop its local state.
                  return (
                    <Fragment key={m.id}>
                      {view}
                      {connectorsLineAfter(m.id)}
                      {idx === editingIdx && replacedByEditCopy !== null ? (
                        <ThreadEventRow data-testid="edit-replaces-event">
                          <span className="inline-flex items-center gap-1.5">
                            <Pencil aria-hidden="true" className="size-3.5" />
                            {replacedByEditCopy}
                          </span>
                        </ThreadEventRow>
                      ) : null}
                    </Fragment>
                  )
                })}
            {/*
            Compaction in-thread indicator. Auto path: surfaces
            between the just-submitted user message and the
            (eventual) assistant slot while the rollup stream is in
            flight; the seated empty assistant slot's
            <PendingIndicator/> "Thinking…" copy takes over on
            stream start. Manual path (phase 2, 2026-05-11): surfaces
            below the clicked assistant turn — no pending user
            message and no follow-up assistant turn, so the
            indicator is the only visible signal that the rollup is
            running. Both paths use the same copy/visual; gating is
            simply "compaction in progress, nothing currently
            streaming."
          */}
            {compactionInProgress && streamingMessageId === null && messages.length > 0 ? (
              <ThreadEventRow data-testid="thread-compaction-indicator" role="status">
                {/* A thread event, like the summary row it becomes: an
                    operation on the conversation, not a reply arriving from
                    a model. */}
                <span className="inline-flex items-center gap-1.5">
                  <History aria-hidden="true" className="size-3.5" />
                  <ShimmerLabel>Summarizing earlier messages…</ShimmerLabel>
                </span>
              </ThreadEventRow>
            ) : null}
            {ConnectorRefusalCard && showConnectorRefusal ? (
              <Suspense fallback={null}>
                <ConnectorRefusalCard
                  privateNodeAvailable={connectorGuard.privateNodeAvailable}
                  pending={connectorRefusalPending}
                  // It got as far as a lookup, so a round before this one was paid.
                  midTurn={(refusedTurn?.items.length ?? 0) > 0}
                  onRetry={currentConversationId !== null ? onRetryRefusal : null}
                  onContinue={onContinueInNewChat}
                />
              </Suspense>
            ) : null}
            {showInlineErrorTile && error && !showConnectorRefusal ? (
              <InlineErrorTile
                payload={error}
                modelId={autoMode ? null : sel.selectedModelId}
                onRetry={
                  lastUserText !== null && currentConversationId !== null
                    ? () => {
                        dispatch(
                          assistantTurnRetried({
                            conversationId: currentConversationId,
                          }),
                        )
                      }
                    : null
                }
                onDismiss={onDismissError}
              />
            ) : null}
            {messages.length > 0 ? (
              <div ref={spacerRef} aria-hidden="true" data-testid="anchor-spacer" />
            ) : null}
          </div>
        </div>
      )}

      {/* `isolate` scopes a stacking context so the glow's -z-10 paints
          behind the headline/composer but ABOVE main's opaque
          bg-background — without it the negative-z child joins the root
          stacking context and the page background hides it entirely. */}
      <div
        // Its bottom margin holds the composer still when chips arrive in the
        // empty state (see composerWrapRef).
        ref={composerWrapRef}
        className={cn(
          'relative isolate mx-auto w-full max-w-3xl shrink-0 pb-[max(1rem,env(safe-area-inset-bottom))]',
          !showEmptyStateLayout &&
            'before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-12 before:bg-linear-to-t before:from-background/70 before:to-transparent',
        )}
      >
        {showEmptyStateLayout ? (
          // Ambient brand bloom behind the headline + composer — the
          // marketing layer's --zs-glow-faint treatment, re-derived
          // from --primary in styles.css since --zs-* is .zs-scoped.
          // Decorative only: no pointer events, no animation.
          <div
            aria-hidden="true"
            data-testid="composer-glow"
            className="chat-ambient-glow pointer-events-none absolute top-1/2 left-1/2 -z-10 hidden h-120 w-180 max-w-[100vw] -translate-x-1/2 -translate-y-1/2 dark:block"
          />
        ) : null}
        {showEmptyStateLayout ? (
          // Always render the greeting slot so its line is reserved up front:
          // the greeting can't be picked until the codec + history hydrate
          // (post-unlock), and on a vertically-centered empty state a late
          // pop-in would shove the composer down. A non-breaking-space
          // placeholder holds exactly one line; the text fades + rises in once
          // it resolves. motion-safe so reduced motion just shows it.
          <h1
            data-testid="empty-state-greeting"
            aria-hidden={greeting ? undefined : true}
            className={cn(
              'mb-7.5 text-center text-[clamp(30px,4.2vw,42px)] font-bold tracking-[-0.03em] text-foreground',
              'motion-safe:transition-[opacity,transform] motion-safe:delay-100 motion-safe:duration-500 motion-safe:ease-[cubic-bezier(0.22,0.61,0.36,1)]',
              greeting ? 'translate-y-0 opacity-100' : 'translate-y-1 opacity-0',
            )}
          >
            {greeting || '\u00A0'}
          </h1>
        ) : null}
        {!isAtBottom ? (
          <button
            type="button"
            onClick={handleJumpToLatest}
            aria-label="Jump to latest message"
            className="absolute -top-12 left-1/2 z-20 inline-flex size-9 -translate-x-1/2 items-center justify-center rounded-full border border-border bg-background/80 text-muted-foreground shadow-sm backdrop-blur-sm transition hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
          >
            <ArrowDown className="size-4" aria-hidden />
          </button>
        ) : null}
        {/* Animated spacer reserves room above the composer for the (out-of-
            flow) notice card to grow into, so it never overlaps content above. */}
        <div
          aria-hidden
          style={{ height: noticeReserve, transition: 'height 460ms var(--zs-ease)' }}
        />
        {/* Relative context so the notice card can tuck behind the composer's
            top edge; the composer sits above it via z-10. */}
        <div className="relative">
          <PeekingCardChannel
            notice={composerNotice}
            onDismiss={dismissComposerNotice}
            onVisibleHeightChange={setNoticeReserve}
          />
          <form
            onSubmit={onSubmit}
            data-testid="composer-card"
            className="composer-sheen relative z-10 flex flex-col gap-2 rounded-2xl border border-border bg-card p-3 shadow-sm focus-within:border-ring/40 focus-within:ring-[3px] focus-within:ring-ring/10"
          >
            {ConnectorChips && activeConnectors.length > 0 ? (
              <div ref={chipsRowRef} className="empty:hidden">
                <Suspense fallback={null}>
                  <ConnectorChips
                    active={activeConnectors}
                    onRemove={(v) => setActiveConnectors(activeConnectors.filter((a) => a !== v))}
                    paused={connectorGuard.unavailable !== null}
                  />
                </Suspense>
              </div>
            ) : null}
            {pendingAttachments.length > 0 ? (
              <div data-testid="staged-attachments" className="flex flex-wrap gap-1.5">
                {pendingAttachments.map((a) => (
                  <div
                    key={a.id}
                    data-testid="staged-attachment-chip"
                    data-mime={a.mime}
                    data-kind={a.kind}
                    className="flex items-center gap-1.5 rounded-md border border-border bg-muted/40 py-1 pr-1.5 pl-1 text-xs text-foreground"
                  >
                    {a.kind === 'image' ? (
                      <>
                        <img src={a.dataUrl} alt="" className="size-7 rounded object-cover" />
                        <span className="text-muted-foreground">
                          {formatBytes(a.bytes)}
                          {a.bytes > ATTACHMENT_WARN_BYTES ? ' (large)' : ''}
                        </span>
                      </>
                    ) : (
                      <>
                        {a.status === 'extracting' ? (
                          <Loader2
                            className="size-7 animate-spin p-1.5 text-muted-foreground"
                            aria-hidden="true"
                          />
                        ) : (
                          <FileText
                            className={`size-7 p-1.5 ${a.status === 'error' ? 'text-destructive' : 'text-muted-foreground'}`}
                            aria-hidden="true"
                          />
                        )}
                        <span className="flex flex-col leading-tight">
                          <span className="max-w-40 truncate" title={a.name}>
                            {a.name}
                          </span>
                          <span className="text-muted-foreground">
                            {a.status === 'extracting'
                              ? 'extracting…'
                              : a.status === 'error'
                                ? (a.error ?? 'failed')
                                : `${formatBytes(a.bytes)}${a.large ? ' (large)' : ''}`}
                          </span>
                        </span>
                      </>
                    )}
                    <button
                      type="button"
                      aria-label="Remove attachment"
                      data-testid="staged-attachment-remove"
                      onClick={() => setPendingAttachments((p) => p.filter((x) => x.id !== a.id))}
                      className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-foreground/5 hover:text-foreground"
                    >
                      <X className="size-3" aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}

            {/* modality / edit-seed / attachment-error notices now render in the
              PeekingCard channel above the composer (see useComposerNotice). */}

            <Textarea
              ref={composerRef}
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value)
                // A manual edit detaches the draft from the quick action that
                // seeded it, so drop the selected-pill highlight.
                setActiveAction(null)
              }}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              // Gate the hover preview on the menu being open: closing it by any
              // means (selecting an item, Escape, outside click) can leave a stale
              // `ideaPreview` — e.g. clicking unmounts the item before its
              // onMouseLeave fires — so this guarantees a closed menu always falls
              // back to the default placeholder.
              placeholder={
                ideasOpen && ideaPreview
                  ? ideaPreview
                  : sendMode === 'image_edit'
                    ? IMAGE_EDIT_PLACEHOLDER
                    : sendMode === 'image'
                      ? IMAGE_GEN_PLACEHOLDER
                      : messages.length === 0
                        ? NEW_CHAT_PLACEHOLDER
                        : ACTIVE_CHAT_PLACEHOLDER
              }
              rows={2}
              className="max-h-[40dvh] min-h-12 resize-none overflow-y-auto border-0 bg-transparent px-1 py-1 text-base shadow-none focus-visible:border-0 focus-visible:ring-0 md:text-base"
            />

            {/* Same accept list for every model — capability is NOT expressed by
                filtering the picker (a per-model accept swaps Android Chrome's
                picker UI wholesale and greys the user's images out). What the
                active route can actually consume is surfaced after selection, by
                the modality notice. See attachments.ts. */}
            <input
              ref={fileInputRef}
              type="file"
              accept={ATTACHMENT_ACCEPT}
              multiple
              data-testid="attach-image-input"
              className="hidden"
              onChange={async (e) => {
                const files = Array.from(e.target.files ?? [])
                for (const f of files) await acceptAttachment(f)
                e.target.value = ''
              }}
            />

            <div className="flex items-center justify-between gap-2">
              {/* gap-2 + the settings trigger's -ml-2 even out the VISUAL
                spacing at 16px glyph-to-edge across the strip: the two
                ghost icon buttons carry 8px of invisible padding around
                their 16px glyphs, while the picker pill's chrome starts
                at its border. */}
              {/* One provider for the whole left group so the attach /
                settings buttons and the capability glyphs share a single
                hover delay. */}
              <TooltipProvider delayDuration={200}>
                <div className="flex min-w-0 items-center gap-2">
                  {/* Attach sits at the LEFT end of the strip with a plus
                  glyph (flyout-redesign composer enhancement) — the
                  paperclip-after-picker arrangement is retired. */}
                  {ConnectorPlusMenu ? (
                    // With connectors, + opens a menu: Attach file, the per-chat
                    // switches, Manage connectors. Paste still attaches
                    // directly. Until the menu's chunk lands it is the plain
                    // attach button.
                    <Suspense fallback={attachButton}>
                      <ConnectorPlusMenu
                        trigger={
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label="Attach file or use connectors"
                            data-testid="attach-image-button"
                            className="rounded-full text-muted-foreground hover:text-foreground"
                          >
                            <Plus className="size-4" aria-hidden="true" />
                          </Button>
                        }
                        active={activeConnectors}
                        onActiveChange={setActiveConnectors}
                        onAttachFile={() => fileInputRef.current?.click()}
                        unavailable={connectorGuard.unavailable}
                        modelId={autoMode ? (autoRep?.row.modelId ?? null) : sel.selectedModelId}
                        onSwitchModel={() => dropdownRef.current?.open()}
                      />
                    </Suspense>
                  ) : (
                    attachButton
                  )}
                  {/* Generation-settings popover: Temperature / Top P for any
                  chat turn, the per-request image budget for image-output
                  models AND for chat models that offer the in-loop image
                  tools (which show both). Hidden in Auto mode — the composer
                  doesn't preview the route there, so it gets its own settings
                  surface later (auto-mode-router-architecture). Sits between
                  attach and the picker so the icon buttons stay grouped at
                  the strip's left end. */}
                  {!autoMode ? (
                    <ComposerSettingsPopover
                      showText={settingsShowText}
                      showWebSearch={settingsShowWebSearch}
                      webSearchOffInChat={
                        connectorGuard.webToolsSuppressed
                          ? {
                              reason: connectorGuard.tainted ? 'used' : 'on',
                              onNewChat: onStartNewChat,
                            }
                          : null
                      }
                      showImageTools={settingsShowImageTools}
                      showReasoning={settingsShowReasoning}
                      reasoningEfforts={reasoningEfforts}
                      reasoningDefaultEffort={sel.modelInfo?.reasoning?.defaultEffort}
                      showDocsTool={settingsShowDocsTool}
                      showUserPrompt={settingsShowUserPrompt}
                      pendingUserPrompt={
                        emptyState
                          ? { value: pendingSystemPrompt, onChange: setPendingSystemPrompt }
                          : undefined
                      }
                      disabled={!composerHasSettings}
                      className="-ml-2"
                    />
                  ) : null}
                  <ModelPicker ref={dropdownRef} disabled={isStreaming} staleBanner={staleBanner} />
                  <ComposerCapabilityCluster
                    modelInfo={sel.modelInfo}
                    modelId={autoMode ? null : sel.selectedModelId}
                  />
                </div>
              </TooltipProvider>
              {isStreaming ? (
                <Button
                  type="button"
                  size="icon"
                  onClick={stop}
                  aria-label="Stop streaming"
                  data-testid="composer-stop"
                  data-waiting={composerWaits || undefined}
                  className={cn(
                    'size-9 rounded-full',
                    composerWaits && 'bg-muted text-muted-foreground hover:bg-muted/80',
                  )}
                >
                  <Square className="size-3.5 fill-current" aria-hidden="true" />
                </Button>
              ) : (
                <Button
                  type="submit"
                  size="icon"
                  disabled={!canSend}
                  aria-label={sendModeLabel}
                  title={sendModeLabel}
                  data-testid="composer-send"
                  data-send-mode={sendMode}
                  className={cn(
                    'size-9 rounded-full',
                    'disabled:opacity-40',
                    // The refusal card's action is the one cyan element in view.
                    showConnectorRefusal && 'bg-muted text-muted-foreground hover:bg-muted/80',
                  )}
                >
                  <SendModeIcon className="size-4" aria-hidden="true" />
                </Button>
              )}
            </div>
          </form>
        </div>
        {showEmptyStateLayout ? (
          <div
            data-testid="empty-state-quick-actions"
            className="mt-3 flex flex-wrap justify-center gap-2"
          >
            {QUICK_ACTIONS.map((action, index) => {
              const Icon = action.icon
              const isActive = activeAction === action.id
              const pillStyle = { animationDelay: `${250 + index * 120}ms` }
              const pillClassName = cn(
                'zsk-quick-enter inline-flex h-9 items-center gap-2 rounded-full border px-4 text-sm font-medium transition-colors',
                isActive
                  ? 'border-foreground/20 bg-secondary text-secondary-foreground'
                  : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground',
              )
              const pillBody = (
                <>
                  <Icon className="size-4" aria-hidden="true" />
                  {action.label}
                </>
              )
              if (action.id === 'ideas') {
                return (
                  <Popover
                    key={action.id}
                    open={ideasOpen}
                    onOpenChange={(open) => {
                      setIdeasOpen(open)
                      if (!open) setIdeaPreview(null)
                    }}
                  >
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        data-testid={`quick-action-${action.id}`}
                        aria-pressed={isActive}
                        style={pillStyle}
                        className={pillClassName}
                      >
                        {pillBody}
                      </button>
                    </PopoverTrigger>
                    <PopoverContent
                      align="start"
                      className="w-80 p-1.5"
                      // Radix auto-focuses the first item on open, which would
                      // fire its onFocus and preview that prompt before the user
                      // has actually hovered or arrowed to anything. Suppress the
                      // initial focus; deliberate keyboard nav still previews.
                      onOpenAutoFocus={(e) => e.preventDefault()}
                    >
                      <div className="grid grid-cols-2 gap-0.5">
                        {IDEA_PROMPTS.map((idea) => (
                          <button
                            key={idea.label}
                            type="button"
                            data-testid="quick-action-idea"
                            onClick={() => {
                              setIdeasOpen(false)
                              fillComposerForAction('ideas', idea.prompt)
                            }}
                            onMouseEnter={() => setIdeaPreview(ideaPlaceholderPreview(idea.prompt))}
                            onMouseLeave={() => setIdeaPreview(null)}
                            onFocus={() => setIdeaPreview(ideaPlaceholderPreview(idea.prompt))}
                            onBlur={() => setIdeaPreview(null)}
                            className="rounded-md px-2.5 py-2 text-left text-sm text-foreground transition-colors hover:bg-muted"
                          >
                            {idea.label}
                          </button>
                        ))}
                      </div>
                    </PopoverContent>
                  </Popover>
                )
              }
              return (
                <button
                  key={action.id}
                  type="button"
                  data-testid={`quick-action-${action.id}`}
                  aria-pressed={isActive}
                  onClick={() => applyQuickAction(action)}
                  style={pillStyle}
                  className={pillClassName}
                >
                  {pillBody}
                </button>
              )
            })}
          </div>
        ) : null}
        {/* no-operators + context-limit notices now render in the PeekingCard
            channel above the composer (see useComposerNotice). */}
      </div>
    </main>
  )
}

const pendingIndicatorCss = `
.zs-compaction-anchor-trigger[data-manual-flash="true"] {
  animation: zs-compaction-anchor-flash 1.5s ease-out 1;
}
@keyframes zs-compaction-anchor-flash {
  0%   { background-color: color-mix(in oklab, var(--primary) 28%, transparent); border-color: var(--primary); color: var(--foreground); }
  60%  { background-color: color-mix(in oklab, var(--primary) 18%, transparent); border-color: color-mix(in oklab, var(--primary) 60%, transparent); color: var(--foreground); }
  100% { background-color: color-mix(in oklab, var(--muted) 30%, transparent); border-color: var(--border); }
}
.zsk-quick-enter {
  animation: zsk-quick-enter 450ms cubic-bezier(0.22, 0.61, 0.36, 1) both;
}
@keyframes zsk-quick-enter {
  from { opacity: 0; transform: translateY(10px); }
  to   { opacity: 1; transform: translateY(0); }
}
@media (prefers-reduced-motion: reduce) {
  .zsk-quick-enter { animation: none; }
}
.zsk-onboard-enter {
  animation: zsk-onboard-enter 320ms cubic-bezier(0.22, 0.61, 0.36, 1) both;
}
@keyframes zsk-onboard-enter {
  from { opacity: 0; transform: translateY(12px) scale(0.98); }
  to   { opacity: 1; transform: translateY(0) scale(1); }
}
@media (prefers-reduced-motion: reduce) {
  .zsk-onboard-enter { animation: none; }
}
`
