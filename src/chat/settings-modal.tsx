import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { ArrowLeft, ChevronRight, X } from 'lucide-react'

import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from '@/components/ui/drawer'
import { Button } from '@/components/ui/button'
import { useIsMobile } from '@/hooks/use-mobile'
import { cn } from '@/lib/utils'
import { requestVersionCheck } from '../lib/version-check'
import { AccountSection } from './settings/account-section'
import { AppearanceSection } from './settings/appearance-section'
import {
  visibleCategories,
  findCategory,
  type SettingsCategory,
  type SettingsCategoryId,
} from './settings/categories'
import { DeveloperSection } from './settings/developer-section'
import { ToolsSection } from './settings/web-tools-section'
import { InactivitySection } from './settings/inactivity-section'
import { PrivacySection } from './settings/privacy-section'
import { RecoverySection } from './settings/recovery-section'
import { RoutingSection } from './settings/routing-section'
import { StorageSection } from './settings/storage-section'
import { TextSettingsSection } from './settings/text-settings-section'

/**
 * Category-driven Settings menu. Branches by viewport via `useIsMobile`:
 * a two-pane Dialog (sidebar + content with a centered-title top bar) on
 * desktop, a fullscreen Drawer with a native-app-style category list on
 * mobile. Each category's controls live in
 * `./settings/<id>-section.tsx`; persistence is handled by the same
 * localStorage/Context modules the prior single-modal layout used.
 *
 * Sidebar uses `bg-muted/40` instead of the `bg-sidebar` token: our dark
 * theme defines --sidebar identically to --popover, which would erase
 * the subtle two-pane separation we want inside the dialog. Active /
 * hover states use `bg-foreground/N` for the same reason — keeps the
 * differentiation theme-agnostic without touching global tokens.
 */

// Suppress Radix Dialog's / vaul Drawer's auto-focus-first-element on
// open so it doesn't visually highlight the first nav button. We can't
// simply preventDefault and leave focus on the trigger: when the modal
// is opened from the profile DropdownMenu, the trigger is the sidebar
// menu-button, and Radix aria-hides the sidebar while the modal is open.
// A focused-but-aria-hidden trigger trips a console a11y warning and
// strands screen-reader focus. Instead we redirect focus onto the modal
// container itself (tabIndex={-1}): focus stays inside the dialog (no
// aria-hidden violation) but lands on a non-interactive element (no
// button ring). Focus reaches the nav buttons on first Tab.
const redirectFocusToContainer = (event: Event) => {
  event.preventDefault()
  ;(event.currentTarget as HTMLElement | null)?.focus?.()
}

const DEFAULT_CATEGORY: SettingsCategoryId = 'general'

export function SettingsModal({
  open,
  onOpenChange,
  initialCategory,
  restoring = false,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Open the menu at a specific category. When set, both desktop and
   *  mobile skip past the default landing and drill straight in (the
   *  profile menu's "Account settings" entry uses this). When omitted,
   *  desktop lands on the default category and mobile lands on the
   *  category list. */
  initialCategory?: SettingsCategoryId
  /**
   * This open is a hand-back from another surface that is closing over the
   * top of it — today, the sync wizard — rather than a fresh open.
   *
   * It suppresses the entrance, and the reason is what the two dialogs do to
   * each other's scrim. Both overlays are `bg-black/80` with a backdrop blur,
   * and Radix keeps the outgoing one mounted for its 100ms exit animation. So
   * for that 100ms one fades 0.8 → 0 while the other fades 0 → 0.8, and the
   * composite dips to about 0.64 at the midpoint: the page behind visibly
   * lightens and sharpens, which reads as a flash of the app between the two
   * dialogs. Arriving at full opacity instead means the scrim never drops
   * below 0.8 and the outgoing wizard simply dissolves to reveal this.
   *
   * Desktop only. The mobile surface is a vaul Drawer, which animates on
   * transform through its own machinery rather than these classes.
   */
  restoring?: boolean
}) {
  const isMobile = useIsMobile()
  const categories = visibleCategories()
  // Desktop: always shows a category; mobile: null means root list.
  const [active, setActive] = useState<SettingsCategoryId | null>(
    isMobile ? null : DEFAULT_CATEGORY,
  )

  // Reset selection whenever the surface opens so each session begins at
  // a predictable starting point. If the caller asked for a specific
  // category, honor it on both viewports; otherwise desktop lands on
  // the default and mobile lands on the category list.
  useEffect(() => {
    if (open) {
      if (initialCategory) {
        setActive(initialCategory)
      } else {
        setActive(isMobile ? null : DEFAULT_CATEGORY)
      }
    }
  }, [open, isMobile, initialCategory])

  // Refresh the version comparison so General's Version row (and its Update
  // action) is current when viewed. Runs the one existing poller's check; a
  // no-op where that check is skipped (DEV, preview, no baked SHA).
  useEffect(() => {
    if (open) requestVersionCheck()
  }, [open])

  if (isMobile) {
    return (
      <MobileShell
        open={open}
        onOpenChange={onOpenChange}
        categories={categories}
        active={active}
        setActive={setActive}
      />
    )
  }

  return (
    <DesktopShell
      open={open}
      onOpenChange={onOpenChange}
      categories={categories}
      active={active ?? DEFAULT_CATEGORY}
      setActive={setActive}
      restoring={restoring}
    />
  )
}

interface ShellProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  categories: readonly SettingsCategory[]
}

function DesktopShell({
  open,
  onOpenChange,
  categories,
  active,
  setActive,
  restoring = false,
}: ShellProps & {
  active: SettingsCategoryId
  setActive: (id: SettingsCategoryId) => void
  restoring?: boolean
}) {
  const activeCategory = findCategory(active)
  const title = activeCategory?.label ?? ''
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="settings-dialog"
        showCloseButton={false}
        tabIndex={-1}
        onOpenAutoFocus={redirectFocusToContainer}
        // `data-open:duration-0` rather than removing the animation classes:
        // scoped to the open state, so the EXIT keeps its 100ms and only the
        // entrance is instant.
        //
        // It beats `DialogContent`'s own `duration-100` on cascade ORDER, not
        // specificity — Tailwind compiles the variant to
        // `:where([data-state=open])`, and `:where()` contributes nothing, so
        // the two rules tie at (0,1,0) and the later one wins. Tailwind emits
        // variant-modified utilities after unmodified ones, which is what makes
        // that reliable.
        className={cn(
          'gap-0 overflow-hidden p-0 sm:max-w-215',
          restoring && 'data-open:duration-0',
        )}
        overlayClassName={restoring ? 'data-open:duration-0' : undefined}
      >
        {/* Radix Dialog requires a Title for a11y; the visible title
            lives in the content-pane top bar, so feed an sr-only one to
            the slot. */}
        <DialogTitle className="sr-only">Settings — {title}</DialogTitle>
        <DialogDescription className="sr-only">
          Manage your account, session posture, appearance, and image tools.
        </DialogDescription>
        <div className="grid h-150 grid-cols-[232px_1fr]">
          <DesktopSidebar categories={categories} active={active} setActive={setActive} />
          <div className="flex min-h-0 flex-col">
            <TopBar title={title} onClose={() => onOpenChange(false)} />
            <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6">
              <SectionContent id={active} onNavigate={setActive} />
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function DesktopSidebar({
  categories,
  active,
  setActive,
}: {
  categories: readonly SettingsCategory[]
  active: SettingsCategoryId
  setActive: (id: SettingsCategoryId) => void
}) {
  return (
    <nav
      data-testid="settings-nav"
      aria-label="Settings categories"
      // Subtle bg differentiation from the dialog's bg-popover. Our
      // dark theme defines --sidebar identically to --popover, so we
      // can't use bg-sidebar here — `bg-muted/40` blends a touch of
      // muted onto the popover surface and reads as a distinct panel
      // in both light and dark modes without touching global tokens.
      className="flex flex-col gap-1 bg-muted/40 p-3"
    >
      {categories.map((cat) => (
        <NavButton
          key={cat.id}
          category={cat}
          isActive={cat.id === active}
          onClick={() => setActive(cat.id)}
        />
      ))}
    </nav>
  )
}

function MobileShell({
  open,
  onOpenChange,
  categories,
  active,
  setActive,
}: ShellProps & {
  active: SettingsCategoryId | null
  setActive: (id: SettingsCategoryId | null) => void
}) {
  const activeCategory = active ? findCategory(active) : null
  const title = activeCategory?.label ?? 'Settings'

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent
        data-testid="settings-drawer"
        fullscreen
        tabIndex={-1}
        onOpenAutoFocus={redirectFocusToContainer}
      >
        <TopBar
          title={title}
          showBack={active !== null}
          onBack={() => setActive(null)}
          onClose={() => onOpenChange(false)}
        />
        <DrawerTitle className="sr-only">{title}</DrawerTitle>
        <DrawerDescription className="sr-only">
          Manage your account, session posture, appearance, and image tools.
        </DrawerDescription>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pb-4">
          {active === null ? (
            <CategoryList categories={categories} onPick={(id) => setActive(id)} />
          ) : (
            // Match the list rows' content indent (outer px-3 + row px-3 = 24px)
            // and the desktop pane gutter, instead of sitting flush at 12px.
            <div className="px-3 pt-2">
              <SectionContent id={active} onNavigate={setActive} />
            </div>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  )
}

function TopBar({
  title,
  showBack = false,
  onBack,
  onClose,
}: {
  title: string
  showBack?: boolean
  onBack?: () => void
  onClose: () => void
}) {
  return (
    <div className="grid h-14 shrink-0 grid-cols-[44px_1fr_44px] items-center px-3">
      <div>
        {showBack && onBack ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onBack}
            data-testid="settings-back"
            aria-label="Back to settings menu"
            // Persistent muted bg + no hover change — feedback comes
            // entirely from the base button's active:translate-y-px
            // press-down, matching the shadcn kitchen-sink style.
            className="bg-muted hover:bg-muted dark:hover:bg-muted"
          >
            <ArrowLeft />
          </Button>
        ) : null}
      </div>
      <div className="text-center font-heading text-[15.5px] font-semibold text-foreground">
        {title}
      </div>
      <div className="flex justify-end">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={onClose}
          data-testid="settings-close"
          aria-label="Close settings"
          className="bg-muted hover:bg-muted dark:hover:bg-muted"
        >
          <X />
        </Button>
      </div>
    </div>
  )
}

function CategoryList({
  categories,
  onPick,
}: {
  categories: readonly SettingsCategory[]
  onPick: (id: SettingsCategoryId) => void
}) {
  return (
    <div className="flex flex-col gap-0.5">
      {categories.map((cat) => (
        <ListRow key={cat.id} category={cat} onClick={() => onPick(cat.id)} />
      ))}
    </div>
  )
}

function NavButton({
  category,
  isActive,
  onClick,
}: {
  category: SettingsCategory
  isActive: boolean
  onClick: () => void
}) {
  const Icon = category.icon
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={`settings-nav-${category.id}`}
      data-active={isActive ? 'true' : 'false'}
      aria-current={isActive ? 'page' : undefined}
      className={cn(
        'flex items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm transition-colors',
        'focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
        isActive
          ? 'bg-foreground/10 font-medium text-foreground'
          : 'text-muted-foreground hover:bg-foreground/5 hover:text-foreground',
      )}
    >
      <Icon className="size-4 shrink-0" aria-hidden="true" />
      <span className="truncate">{category.label}</span>
    </button>
  )
}

function ListRow({ category, onClick }: { category: SettingsCategory; onClick: () => void }) {
  const Icon = category.icon
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={`settings-nav-${category.id}`}
      className="flex items-center gap-3 rounded-md px-3 py-3 text-left transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      <Icon className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm text-foreground">{category.label}</span>
        <span
          data-testid={`settings-row-description-${category.id}`}
          className="truncate text-xs text-muted-foreground"
        >
          {category.description}
        </span>
      </span>
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </button>
  )
}

// Behind the literal flag, so a build without connectors drops the section and
// everything only it imports.
const ConnectorsSection =
  import.meta.env.VITE_ZS_CONNECTORS === '1'
    ? lazy(() =>
        import('../connectors/ui/connectors-section').then((m) => ({
          default: m.ConnectorsSection,
        })),
      )
    : null

// Behind the literal flag, like Connectors above.
const AppAccountsSection =
  import.meta.env.VITE_ZS_CONNECT === '1'
    ? lazy(() =>
        import('../connect/ui/app-accounts-section').then((m) => ({
          default: m.AppAccountsSection,
        })),
      )
    : null

function SectionContent({
  id,
  onNavigate,
}: {
  id: SettingsCategoryId
  onNavigate: (id: SettingsCategoryId) => void
}): ReactNode {
  switch (id) {
    case 'general':
      return <AppearanceSection />
    case 'account':
      return <AccountSection onOpenAppAccounts={() => onNavigate('apps')} />
    case 'session':
      return <InactivitySection />
    case 'text':
      return <TextSettingsSection />
    case 'tools':
      return <ToolsSection />
    case 'apps':
      return AppAccountsSection ? (
        <Suspense fallback={null}>
          <AppAccountsSection />
        </Suspense>
      ) : null
    case 'connectors':
      return ConnectorsSection ? (
        <Suspense fallback={null}>
          <ConnectorsSection />
        </Suspense>
      ) : null
    case 'routing':
      return <RoutingSection />
    case 'privacy':
      return <PrivacySection />
    case 'recovery':
      return <RecoverySection />
    case 'storage':
      return <StorageSection />
    case 'developer':
      return <DeveloperSection />
  }
}
