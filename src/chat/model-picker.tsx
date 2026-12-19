import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react'
import { Link } from '@tanstack/react-router'
import {
  ArrowLeft,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  Lock,
  RadioTower,
  Search,
  Star,
  TriangleAlert,
  X,
  Zap,
} from 'lucide-react'

import {
  type UniqueModelRow,
  rowServesWireId,
  useAutoMode,
  useSelectedModel,
  useSetSelectedModel,
  useUniqueModels,
} from '../operators/catalog'
import { composePickerRows, uniqueRowKey } from '../operators/picker-rows'
import { useRequireTee } from '../operators/routing-prefs'
import {
  effectiveCoordinates,
  modelInfoOffersImageTools,
  modelInfoOutputsImages,
} from '../stream/operator-details.ts'
import { readFavorites, writeFavorites } from './model-picker-favorites'
import { TeeAttestedRowBadge } from './tee-attested-chip'
import { requestComposerFocus } from './composer-focus-signal'
import { requestFundingOpen } from './funding-open-signal'
import { TOGGLE_MODEL_PICKER_EVENT } from './model-picker-signal'
import { useAffordability } from './model-affordability'
import {
  ImageRateLine,
  ModelDetail,
  RateCellsLine,
  useImageRowRateFormatter,
  useRateCellsFormatter,
} from './model-detail'
import {
  AutoTile,
  FAMILY_LABELS,
  familyForModelId,
  type ModelFamily,
  ModelFamilyGlyph,
  ModelFamilyTile,
} from './model-family-icon'
import { ModelPickerFlyout, useFlyoutPlacement } from './model-picker-flyout'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger,
} from '@/components/ui/drawer'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useIsBelowPickerBreakpoint } from '@/hooks/use-mobile'
import { isCoarsePointer } from '@/lib/is-coarse-pointer'
import { cn } from '@/lib/utils'

/**
 * Rows stay minimal; everything else is on the shared detail surface
 * (`model-detail.tsx`). Desktop is a dialog whose hovered or arrow-keyed row
 * opens a flyout card beside it, chosen over a persistent two-pane rail; below
 * 860px (its own breakpoint, not `useIsMobile`'s) a drawer with a drill-in
 * pane. A row commits its default operator; the detail list commits a
 * specific one.
 */

export interface ModelPickerHandle {
  /** Open the picker imperatively — wired from the composer's
   *  on-focus / on-submit handlers when the auto-open trigger fires. */
  open(): void
  /** Whether the picker is currently open — mirrors internal state
   *  for the composer's auto-open guard. */
  isOpen(): boolean
}

interface Props {
  /** Disabled while a stream is running — picking a new model
   *  mid-stream would race the request that's already in flight. */
  disabled?: boolean
  /** Banner copy shown inside the picker after a stale-pair drop
   *  (failure-mode (d)). Null when the picker is in a clean state. */
  staleBanner?: string | null
}

type PillFilter = 'text' | 'image' | 'favorites' | null
type Bucket = 'text' | 'image'
/** Active brand-family filter, or null for "all families". Keyed on the
 *  same `familyForModelId` classification that assigns each row its logo,
 *  so the filter and the marks can never disagree. */
type FamilyFilter = ModelFamily | 'unknown' | null

/** Is the committed `(operator, wire id)` pair one this row serves?
 *
 *  NOT `selectedModelId === row.modelId && selectedOperatorId ===
 *  row.defaultOperator.id`: on a merged row the user may have picked a
 *  non-default provider whose spelling differs from the row's own id, and that
 *  pick must still light up its row. `servingOperators` always contains the
 *  default operator, so this subsumes the old check for unmerged rows too.
 *
 *  Matches on `modelIds` (every spelling that operator serves), not the
 *  representative `modelId` — an operator advertising the model under two ids
 *  keeps only one as its representative, and a selection committed against the
 *  other would otherwise silently stop reading as selected. */
function rowIsSelected(
  row: UniqueModelRow,
  selectedOperatorId: bigint | null,
  selectedModelId: string | null,
): boolean {
  if (selectedOperatorId === null || selectedModelId === null) return false
  return row.servingOperators.some(
    (s) => s.operator.id === selectedOperatorId && s.modelIds.includes(selectedModelId),
  )
}

function bucketFor(row: UniqueModelRow): Bucket {
  // Same output-modality signal the detail flyout uses to show image-only
  // pricing — keep them on one predicate so a row's section (Image) and its
  // pricing view can't disagree.
  return modelInfoOutputsImages(row.defaultModelInfo) ? 'image' : 'text'
}

export const ModelPicker = forwardRef<ModelPickerHandle, Props>(function ModelPicker(
  // Default to null so an omitted prop doesn't read as "stale present" in the
  // `staleBanner !== null` checks below (chat-view always passes null explicitly).
  { disabled, staleBanner = null },
  ref,
) {
  const isDrawer = useIsBelowPickerBreakpoint()
  const { rows, attestedRows, hasResolvedOnce, isProbingOperators, error } = useUniqueModels()
  // The list the user sees: every model, with an attested twin spliced in beside
  // it wherever the model is served by both attested and unattested nodes.
  // `rows` stays the plain per-model list — the empty-state gate and the family
  // filter want one entry per model, and every other consumer of the catalog
  // hook keeps finding by model id (see uniqueModelRowVariants).
  const pickerRows = useMemo(() => composePickerRows(rows, attestedRows), [rows, attestedRows])
  const sel = useSelectedModel()
  const autoMode = useAutoMode()
  const globalRequireTee = useRequireTee()
  const setSelected = useSetSelectedModel()
  // Per-model affordability (free at $0, else spendable ≥ the model's fresh-turn
  // floor). Drives affordable-first ordering, the disabled state on models the
  // user can't meet the requirements for, and the pick gate below.
  const afford = useAffordability()
  const isRowAffordable = useCallback(
    (row: UniqueModelRow) => afford.isAffordable(row.defaultModelInfo, row.defaultBuiltinTools),
    [afford],
  )
  const [isOpen, setIsOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [pill, setPill] = useState<PillFilter>(null)
  const [family, setFamily] = useState<FamilyFilter>(null)
  const [favorites, setFavorites] = useState<readonly string[]>(() => [])

  // Lazy localStorage read on first render — guarded so SSR never
  // touches `window`. State seeds with an empty array so the first
  // render is deterministic; the effect rehydrates from disk in the
  // browser.
  useEffect(() => {
    const persisted = readFavorites()
    if (persisted.length > 0) setFavorites(persisted)
  }, [])

  const toggleFavorite = useCallback((modelId: string) => {
    setFavorites((prev) => {
      const next = prev.includes(modelId) ? prev.filter((id) => id !== modelId) : [...prev, modelId]
      writeFavorites(next)
      return next
    })
  }, [])

  // Single close seam for every dismissal path (Radix Escape/overlay/
  // close button, a committed pick, the footer link, and the toggle
  // hotkey). Picker state is component-local and opens to the default
  // list each time, so closing resets the substring filter, the pill
  // selection, and the family filter. Programmatic closes bypass `onOpenChange`, so
  // routing them here is what actually clears the stale search on the
  // next open.
  const closePicker = useCallback(() => {
    setIsOpen(false)
    setSearch('')
    setPill(null)
    setFamily(null)
  }, [])

  // Pressing a locked (unaffordable) row is a deposit affordance, not a pick:
  // dismiss the picker, then fire the shared funding signal that ChatViewLayout
  // listens for to open the Deposit modal (same path as the composer notice).
  const openDepositForLocked = useCallback(() => {
    closePicker()
    requestFundingOpen()
  }, [closePicker])

  useImperativeHandle(
    ref,
    () => ({
      open: () => setIsOpen(true),
      isOpen: () => isOpen,
    }),
    [isOpen],
  )

  // Radix returns focus to the trigger after a rAF would have run, so a rAF
  // focus loses the race; focus moves to the composer from inside
  // `onCloseAutoFocus` instead. A plain dismissal keeps Radix's default.
  const focusComposerOnCloseRef = useRef(false)

  const commitAndFocusComposer = useCallback(() => {
    focusComposerOnCloseRef.current = true
    closePicker()
  }, [closePicker])

  const handleCloseAutoFocus = useCallback((event: Event) => {
    if (!focusComposerOnCloseRef.current) return
    focusComposerOnCloseRef.current = false
    // Suppress Radix's focus-return-to-trigger and put the cursor in the
    // composer instead. requestComposerFocus's listener focuses the
    // textarea synchronously, so with the default prevented, ours sticks.
    event.preventDefault()
    requestComposerFocus()
  }, [])

  // Global open-picker hotkey (Cmd/Ctrl+Shift+M). It's dispatched from
  // ChatViewLayout — a parent of this routed subtree — so it arrives as
  // a window event rather than a ref call (see model-picker-signal.ts).
  // Opening auto-focuses the search input (autoFocus below), so the
  // gesture flows straight into type-to-filter → Enter-to-pick. Ignored
  // while `disabled` (mid-stream) to match the trigger button; closing
  // routes through `closePicker` so the search resets like any dismissal.
  useEffect(() => {
    const handler = () => {
      if (disabled) return
      if (isOpen) closePicker()
      else setIsOpen(true)
    }
    window.addEventListener(TOGGLE_MODEL_PICKER_EVENT, handler)
    return () => window.removeEventListener(TOGGLE_MODEL_PICKER_EVENT, handler)
  }, [disabled, isOpen, closePicker])

  const onPick = useCallback(
    async (row: UniqueModelRow) => {
      // Gate the pick: a model the user can't afford renders disabled and must
      // not commit (safety net behind the disabled rows / CTAs).
      if (disabled || !isRowAffordable(row)) return
      await setSelected({
        operatorId: row.defaultOperator.id,
        modelId: row.modelId,
        autoMode: false,
        // BADGE ⇔ PIN, with no exceptions — including the all-attested model that
        // renders as a single badged row. The badge is a promise on screen, and
        // the pin is the only thing that keeps it true once an unattested node
        // joins the fleet tomorrow; leave them separable and the badge becomes
        // decoration that routing may ignore.
        requireTee: row.teeAttestedOnly,
      })
      commitAndFocusComposer()
    },
    [disabled, isRowAffordable, setSelected, commitAndFocusComposer],
  )

  // Commit a SPECIFIC `(operator, model)` pair — the detail-surface
  // discovery path, where the user picks an explicit serving operator
  // (e.g. a pricier one that offers image tools the cheaper row-default
  // doesn't) instead of the row's deterministic default. Same atomic
  // write as `onPick`, just with a caller-chosen operator id rather
  // than `row.defaultOperator.id`.
  const onPickOperator = useCallback(
    async (operatorId: bigint, modelId: string, requireTee: boolean) => {
      // Gate on the row's affordability (its default = cheapest operator, so an
      // unaffordable row means no serving operator is affordable). `modelId` is
      // the CHOSEN OPERATOR'S own wire id, which on a merged row need not equal
      // the row's id — so locate the row by any spelling it serves.
      //
      // Matched on the PIN first, because a split model has two rows serving the
      // same spelling and their defaults are different operators: the attested
      // twin's cheapest node is often the pricier one, so gating the badged card
      // on the plain twin's affordability would wave through a pick the user
      // cannot pay for. Falls back to any row serving the id so an unexpected
      // shape degrades to today's behaviour rather than an ungated commit.
      const row =
        pickerRows.find((r) => r.teeAttestedOnly === requireTee && rowServesWireId(r, modelId)) ??
        pickerRows.find((r) => rowServesWireId(r, modelId))
      if (disabled || (row && !isRowAffordable(row))) return
      await setSelected({ operatorId, modelId, autoMode: false, requireTee })
      commitAndFocusComposer()
    },
    [disabled, pickerRows, isRowAffordable, setSelected, commitAndFocusComposer],
  )

  // Selecting the Auto row commits auto-mode posture for the
  // conversation, preserving the existing (operatorId, modelId) as
  // the one-click manual-override fallback. The submit-time listener
  // is the seam that actually invokes the CompositeRouter — see
  // src/state/conversation/listeners.ts `resolveAutoModeBinding`.
  const onPickAuto = useCallback(async () => {
    if (disabled) return
    await setSelected({
      operatorId: sel.selectedOperatorId,
      modelId: sel.selectedModelId,
      autoMode: true,
    })
    // Cold-load the router while the user reaches for the composer, not on
    // first submit. Safe to fire from both sites now that it runs in a
    // worker; a main-thread preload was reverted because it slowed PRF unlock
    // (router/lifecycle.ts).
    const { ensureRouterWarm } = await import('../router/lifecycle')
    ensureRouterWarm()
    commitAndFocusComposer()
  }, [disabled, setSelected, sel.selectedOperatorId, sel.selectedModelId, commitAndFocusComposer])

  // No red "Pick a model" while probes are still out: the auto-pick is about
  // to commit. An empty catalog gets its own label, since there is nothing to
  // pick.
  const catalogEmpty = hasResolvedOnce && !isProbingOperators && rows.length === 0
  const needsManualPick = sel.selectedModelId === null && (staleBanner !== null || catalogEmpty)
  // The catalog is still resolving — the "Loading…" fallback. Kept muted (icon
  // and label) so the transient state doesn't shout like a real selection.
  const isResolving = !autoMode && sel.selectedModelId === null && !needsManualPick

  const buttonLabel = useMemo(() => {
    if (autoMode) return 'Auto'
    if (sel.selectedModelId !== null) return sel.selectedModelId
    if (catalogEmpty) return 'No models available'
    if (needsManualPick) return 'Pick a model'
    return 'Loading…'
  }, [autoMode, sel.selectedModelId, catalogEmpty, needsManualPick])

  const searchLower = search.trim().toLowerCase()
  const hasSearch = searchLower.length > 0

  // Apply the substring + family filters first; the pill/section/favorites
  // split composes on top of this narrowed universe so all empty-state
  // surfaces stay in sync with the user's narrowing. Family keys on the same
  // `familyForModelId` classifier that assigns each row its logo.
  const filteredRows = useMemo(() => {
    let base = pickerRows
    if (family !== null) {
      base = base.filter((r) => familyForModelId(r.modelId) === family)
    }
    if (!hasSearch) return base
    return base.filter((r) => {
      if (r.modelId.toLowerCase().includes(searchLower)) return true
      // Also match the model's taxonomy (declared or name-parsed), so "gemma"
      // surfaces the whole family and "q4"/"uncensored" find their members even
      // when the wire id is cryptic.
      const c = effectiveCoordinates(r.defaultModelInfo ?? undefined, r.modelId)
      return (
        (c.family ?? '').toLowerCase().includes(searchLower) ||
        (c.variant ?? '').toLowerCase().includes(searchLower) ||
        (c.quantization ?? '').toLowerCase().includes(searchLower)
      )
    })
  }, [pickerRows, searchLower, hasSearch, family])

  // Affordable-first: models the user can pay for (free ones at $0) sort ahead
  // of the ones they can't meet the requirements for, which then render disabled
  // at the bottom of each section. A STABLE partition — it preserves the incoming
  // (price) order within each group, so it's a no-op when everything is
  // affordable (a funded user sees no change).
  const orderedRows = useMemo(() => {
    const yes: UniqueModelRow[] = []
    const no: UniqueModelRow[] = []
    for (const r of filteredRows) (isRowAffordable(r) ? yes : no).push(r)
    return [...yes, ...no]
  }, [filteredRows, isRowAffordable])

  const textRows = useMemo(() => orderedRows.filter((r) => bucketFor(r) === 'text'), [orderedRows])
  const imageRows = useMemo(
    () => orderedRows.filter((r) => bucketFor(r) === 'image'),
    [orderedRows],
  )
  // Text models that can call in-loop image tools. Kept disjoint from
  // `imageRows` (the `!modelInfoOutputsImages` guard) so a row is never listed
  // twice — surfaced only as the "Image tools" sub-section of the Image filter.
  const imageToolRows = useMemo(
    () =>
      orderedRows.filter(
        (r) =>
          !modelInfoOutputsImages(r.defaultModelInfo) &&
          modelInfoOffersImageTools(r.defaultModelInfo),
      ),
    [orderedRows],
  )
  const favoriteRows = useMemo(
    () => orderedRows.filter((r) => favorites.includes(r.modelId)),
    [orderedRows, favorites],
  )
  const hasSelection = sel.selectedModelId !== null || autoMode

  const onOpenChange = (next: boolean) => {
    if (next) setIsOpen(true)
    else closePicker()
  }

  const triggerButton = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={disabled}
      data-testid="model-picker-toggle"
      data-auto-mode={autoMode ? 'true' : 'false'}
      aria-haspopup="dialog"
      aria-expanded={isOpen}
      className={cn(
        'h-8 min-w-0 max-w-fit flex-1 gap-1.5 rounded-full px-2.5 text-xs md:max-w-none md:flex-initial',
        // Monospace only for a concrete model id; Auto / Pick a model /
        // Loading… are prose and stay in the app font (Figtree).
        !autoMode && sel.selectedModelId !== null && 'font-mono',
      )}
    >
      {autoMode ? (
        // Bare cyan zap — the pill is already a container, so no tile.
        <Zap className="size-3.5 shrink-0 fill-current text-(--zs-accent)" aria-hidden="true" />
      ) : sel.selectedModelId !== null ? (
        <ModelFamilyGlyph
          modelId={sel.selectedModelId}
          size={14}
          className="text-muted-foreground"
        />
      ) : !hasSelection && needsManualPick ? (
        // Peeking-card voice: amber warning icon, label + chevron stay
        // in the normal text color. Matches the composer banner's --peek-icon.
        <TriangleAlert
          className="size-3.5 shrink-0 text-[oklch(0.72_0.15_75)]"
          aria-hidden="true"
        />
      ) : (
        // Loading… — neutral spinner matching the picker's in-list loaders
        // (not the cyan branded spinner).
        <Loader2
          className="size-3.5 shrink-0 animate-spin text-muted-foreground"
          aria-hidden="true"
        />
      )}
      <span
        data-testid="model-picker-current"
        className={cn('truncate', isResolving && 'text-muted-foreground')}
      >
        {buttonLabel}
      </span>
      <ChevronDown className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />
    </Button>
  )

  const bodyProps: PickerBodyProps = {
    staleBanner,
    search,
    setSearch,
    pill,
    setPill,
    family,
    setFamily,
    rows,
    pickerRows,
    textRows,
    imageRows,
    imageToolRows,
    favoriteRows,
    favorites,
    isRowAffordable,
    onToggleFavorite: toggleFavorite,
    hasResolvedOnce,
    isProbingOperators,
    error,
    selectedModelId: sel.selectedModelId,
    selectedOperatorId: sel.selectedOperatorId,
    effectiveRequireTee: globalRequireTee || sel.selectedRequireTee,
    onPick: (r) => void onPick(r),
    onPickOperator: (opId, modelId, requireTee) => void onPickOperator(opId, modelId, requireTee),
    autoMode,
    onPickAuto: () => void onPickAuto(),
    closePicker,
    openDepositForLocked,
  }

  if (isDrawer) {
    return (
      // repositionInputs={false}: don't let vaul lift/shrink the sheet above
      // the soft keyboard. The sheet is bottom-anchored at 94dvh with the
      // search input at its top (well clear of the keyboard), so we'd rather
      // it stay full-height and let the keyboard overlay its lower portion —
      // a tall scrollable list whose tail runs behind the keyboard (Spotlight-
      // style), instead of a short box floating above it.
      <Drawer open={isOpen} onOpenChange={onOpenChange} repositionInputs={false}>
        <DrawerTrigger asChild>{triggerButton}</DrawerTrigger>
        <DrawerContent
          data-testid="model-picker-drawer"
          onCloseAutoFocus={handleCloseAutoFocus}
          // Near-full height (no fixed px cap): the picker is a search +
          // long-list surface, so it wants the height. Keeping the top ~6dvh
          // off the edge preserves the drag handle + a scrim strip for
          // dismissal (vs a true `h-dvh` fullscreen, which drops both). With
          // repositionInputs off (see Drawer), the tall sheet stays put and
          // the keyboard overlays its lower rows.
          className="data-[vaul-drawer-direction=bottom]:h-[94dvh] data-[vaul-drawer-direction=bottom]:max-h-[94dvh]"
        >
          <DrawerPickerBody {...bodyProps} />
        </DrawerContent>
      </Drawer>
    )
  }

  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>{triggerButton}</DialogTrigger>
      <DialogContent
        data-testid="model-picker-dialog"
        onCloseAutoFocus={handleCloseAutoFocus}
        // The built-in close is absolutely positioned and its 32px
        // hover circle crowds the search input — the body renders the
        // settings-style muted-circle close inline in the title row
        // instead (consistent modal close styling).
        showCloseButton={false}
        className="flex h-[min(600px,calc(100dvh-3rem))] flex-col gap-0 overflow-visible rounded-2xl p-0 ring-foreground/10 sm:max-w-120"
      >
        <DialogPickerBody {...bodyProps} />
      </DialogContent>
    </Dialog>
  )
})

interface PickerBodyProps {
  staleBanner?: string | null
  search: string
  setSearch: (value: string) => void
  pill: PillFilter
  setPill: (next: PillFilter) => void
  /** Active brand-family filter (null = all families). */
  family: FamilyFilter
  setFamily: (next: FamilyFilter) => void
  /** Full catalog (unfiltered) — decides the "no operators registered"
   *  empty-state vs the "no matches" state, and drives the family filter's
   *  option list (only families actually present get an option). */
  rows: readonly UniqueModelRow[]
  /** The rendered list — `rows` with the attested twins spliced in. Unfiltered,
   *  so the drawer's open detail pane survives a filter change behind it. */
  pickerRows: readonly UniqueModelRow[]
  textRows: readonly UniqueModelRow[]
  imageRows: readonly UniqueModelRow[]
  imageToolRows: readonly UniqueModelRow[]
  favoriteRows: readonly UniqueModelRow[]
  favorites: readonly string[]
  /** Whether the user can afford a fresh turn on this row's model (free at $0).
   *  Rows that fail render disabled — detail viewable, pick blocked. */
  isRowAffordable: (row: UniqueModelRow) => boolean
  onToggleFavorite: (modelId: string) => void
  hasResolvedOnce: boolean
  isProbingOperators: boolean
  error: unknown
  selectedModelId: string | null
  selectedOperatorId: bigint | null
  /** Is an attestation constraint in force for the current selection — the
   *  global preference OR this selection's own pin? Decides WHICH of two twin
   *  rows carries the checkmark; see `selectedRowKeyFor`. */
  effectiveRequireTee: boolean
  onPick: (row: UniqueModelRow) => void
  /** Commit a specific `(operator, model)` pair — the detail surface's
   *  "use this operator" discovery action, distinct from `onPick`'s
   *  row-default commit. `requireTee` is the DISPLAYED ROW's posture, passed by
   *  the render site rather than recovered from the model id, because the two
   *  twins of a split model serve the same ids and a lookup cannot tell which
   *  card the user is looking at. */
  onPickOperator: (operatorId: bigint, modelId: string, requireTee: boolean) => void
  /** Auto-mode posture. Filter-aware
   *  placement: pinned in default/Text/Image, hidden in Favorites and
   *  on any non-empty search. */
  autoMode: boolean
  onPickAuto: () => void
  /** Dismiss the picker on follow-through (e.g. clicking the
   *  footer analytics link). */
  closePicker: () => void
  /** Pressing a locked (unaffordable) row: dismiss the picker and open the
   *  Deposit modal via the funding signal. No selection commit. */
  openDepositForLocked: () => void
}

/** Flat keyboard-nav order: Auto (when visible) followed by every
 *  visible row in render order. */
function flatIdsFor(
  autoRowVisible: boolean,
  visibleRows: readonly UniqueModelRow[],
): readonly string[] {
  return [...(autoRowVisible ? ['auto'] : []), ...visibleRows.map(uniqueRowKey)]
}

function visibleRowsFor(
  pill: PillFilter,
  textRows: readonly UniqueModelRow[],
  imageRows: readonly UniqueModelRow[],
  imageToolRows: readonly UniqueModelRow[],
  favoriteRows: readonly UniqueModelRow[],
): readonly UniqueModelRow[] {
  return pill === 'text'
    ? textRows
    : pill === 'image'
      ? [...imageRows, ...imageToolRows]
      : pill === 'favorites'
        ? favoriteRows
        : [...textRows, ...imageRows]
}

/** Container-relative reveal for keyboard navigation — deliberately
 *  not `scrollIntoView` (which can scroll ancestor containers and the
 *  page). The scroll container is `position: relative`, so each row's
 *  `offsetTop` is already container-local. */
function revealRow(container: HTMLElement | null, el: HTMLElement | null | undefined) {
  if (!container || !el) return
  const ct = container.scrollTop
  const ch = container.clientHeight
  const et = el.offsetTop
  const eh = el.offsetHeight
  if (et < ct + 8) container.scrollTop = et - 8
  else if (et + eh > ct + ch - 8) container.scrollTop = et + eh - ch + 8
}

/** How far below the scroll container's top edge the on-open reveal parks a row
 *  when it can't fully center it. Section headers are `sticky top-0` and run
 *  ~34px tall (py-2 around a 10.5px/uppercase line box) plus their `mt-1`, so a
 *  row aligned any tighter than this renders underneath one. */
const REVEALED_ROW_MIN_TOP_INSET = 40
/** Bottom breathing room for the already-visible test — the same 8px `revealRow`
 *  uses, so both helpers agree on what "in view" means. */
const REVEAL_EDGE_PAD = 8

/** CENTERED, unlike `revealRow`: a minimal reveal pins a far-down selection to
 *  the bottom edge, which reads as "scrolled to the end" and hides its
 *  neighbours. Null for a row already visible, so the top of the list stays put;
 *  idempotent, so it can re-run as probe waves land. Pure because jsdom reports
 *  every layout metric as 0. */
export function openScrollTopFor(metrics: {
  scrollTop: number
  clientHeight: number
  scrollHeight: number
  /** Container-local `offsetTop` of the row — the container is `relative`. */
  rowTop: number
  rowHeight: number
}): number | null {
  const { scrollTop, clientHeight, scrollHeight, rowTop, rowHeight } = metrics
  // Nothing laid out yet (or we're in jsdom) — bail rather than compute
  // garbage. The caller re-runs once the rows actually arrive.
  if (clientHeight <= 0) return null

  // Already comfortably in view: leave the viewport alone.
  if (
    rowTop >= scrollTop + REVEALED_ROW_MIN_TOP_INSET &&
    rowTop + rowHeight <= scrollTop + clientHeight - REVEAL_EDGE_PAD
  ) {
    return null
  }

  // Center, but never so tight to the top that a sticky header covers the row,
  // and never past the point where the row's own bottom would leave the
  // viewport (the `room` clamp, for a list shorter than one row of padding).
  const room = clientHeight - rowHeight
  const inset = Math.max(0, Math.min(room, Math.max(REVEALED_ROW_MIN_TOP_INSET, room / 2)))
  const max = Math.max(0, scrollHeight - clientHeight)
  const next = Math.round(Math.min(max, Math.max(0, rowTop - inset)))
  // Clamping can land exactly where we already are (selection near either end of
  // the list) — report that as "no scroll needed" so a non-null return always
  // means the viewport moved.
  return next === scrollTop ? null : next
}

/** A LAYOUT effect so the list never paints at the top and jumps, which is
 *  also why there is no motion to reduce. Re-runs as probe waves land, since
 *  the row often doesn't exist yet on open. `lastWrittenTop` hands the viewport
 *  to the user once they scroll, so a late wave can't yank it. */
function useRevealSelectedRow(
  containerRef: RefObject<HTMLElement | null>,
  getRow: () => HTMLElement | null | undefined,
  /** Re-run key: the selected row id plus the list's shape. Null disables the
   *  reveal entirely (Auto mode, no selection, or an active search). */
  revealKey: string | null,
): void {
  // Held in a ref rather than closed over in the deps — the getter is a fresh
  // closure every render and would defeat the key.
  const getRowRef = useRef(getRow)
  getRowRef.current = getRow
  const lastWrittenTop = useRef<number | null>(null)

  useLayoutEffect(() => {
    if (revealKey === null) return
    const container = containerRef.current
    const el = getRowRef.current()
    if (!container || !el) return
    if (lastWrittenTop.current !== null && container.scrollTop !== lastWrittenTop.current) return
    const next = openScrollTopFor({
      scrollTop: container.scrollTop,
      clientHeight: container.clientHeight,
      scrollHeight: container.scrollHeight,
      rowTop: el.offsetTop,
      rowHeight: el.offsetHeight,
    })
    if (next !== null) container.scrollTop = next
    // Read back rather than trusting `next` — the browser clamps to the real
    // scrollable range, and the drift check above must compare like with like.
    lastWrittenTop.current = container.scrollTop
  }, [containerRef, revealKey])
}

/** Through `rowIsSelected`, since a merged row's pick may use another
 *  spelling. Null under Auto, whose row is pinned at the top. EXACTLY ONE ROW:
 *  a split model's twins both match, so the attestation pin decides. The
 *  `?? matches[0]` tail matters: an all-attested model is one badged row, and
 *  without it an unconstrained pick of it would read as gone. */
function selectedRowKeyFor(
  visibleRows: readonly UniqueModelRow[],
  autoMode: boolean,
  selectedOperatorId: bigint | null,
  selectedModelId: string | null,
  effectiveRequireTee: boolean,
): string | null {
  if (autoMode) return null
  const matches = visibleRows.filter(
    (r) =>
      rowIsSelected(r, selectedOperatorId, selectedModelId) &&
      (!effectiveRequireTee || r.teeAttestedOnly),
  )
  if (matches.length === 0) return null
  return uniqueRowKey(matches.find((r) => !r.teeAttestedOnly) ?? matches[0])
}

function StaleBanner({ staleBanner }: { staleBanner: string }) {
  return (
    <div
      data-testid="model-picker-stale-banner"
      role="alert"
      // Design-system voice, matching the composer's warning peeking card:
      // amber icon carries the signal, copy stays in the normal text color,
      // muted card + hairline border instead of a saturated amber box.
      className="flex items-start gap-2 rounded-xl border border-(--zs-line) bg-[color-mix(in_srgb,var(--card)_55%,var(--muted))] px-3 py-2.5"
    >
      <TriangleAlert
        className="mt-px size-4 shrink-0 text-[oklch(0.72_0.15_75)]"
        aria-hidden="true"
      />
      <span className="text-[13px] text-foreground">{staleBanner}</span>
    </div>
  )
}

function PickerSearchInput({
  search,
  setSearch,
  autoFocus,
  comboboxProps,
}: {
  search: string
  setSearch: (value: string) => void
  autoFocus?: boolean
  comboboxProps?: {
    listboxId: string
    activeDescendant: string | undefined
  }
}) {
  return (
    <div className="relative">
      <Search
        className="absolute top-1/2 left-3.5 size-3.75 -translate-y-1/2 text-muted-foreground"
        aria-hidden="true"
      />
      <input
        data-testid="model-picker-search"
        type="search"
        placeholder="Search models"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        autoFocus={autoFocus}
        role={comboboxProps ? 'combobox' : undefined}
        aria-expanded={comboboxProps ? true : undefined}
        aria-controls={comboboxProps?.listboxId}
        aria-activedescendant={comboboxProps?.activeDescendant}
        aria-autocomplete={comboboxProps ? 'list' : undefined}
        // 16px on the mobile Drawer (min-[860px] is the Dialog↔Drawer split)
        // so iOS Safari doesn't auto-zoom on focus; the desktop Dialog keeps
        // its 14px search text.
        className="h-9.5 w-full rounded-full border border-input bg-transparent pr-9 pl-9 text-base text-foreground outline-none min-[860px]:text-sm placeholder:text-muted-foreground focus-visible:border-ring/60 focus-visible:ring-[3px] focus-visible:ring-ring/20 [&::-webkit-search-cancel-button]:appearance-none"
      />
      {search.length > 0 ? (
        <button
          type="button"
          aria-label="Clear search"
          data-testid="model-picker-search-clear"
          onClick={() => setSearch('')}
          className="absolute top-1/2 right-3 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  )
}

function PickerFilterPills({
  pill,
  setPill,
}: {
  pill: PillFilter
  setPill: (next: PillFilter) => void
}) {
  return (
    <ToggleGroup
      type="single"
      value={pill ?? ''}
      onValueChange={(next) => setPill((next as PillFilter) || null)}
      variant="outline"
      size="sm"
      spacing={1}
      data-testid="model-picker-pill-row"
      aria-label="Filter models by type"
      className="self-start"
    >
      <ToggleGroupItem
        value="text"
        data-testid="model-picker-pill-text"
        className="h-7 rounded-full px-3 text-xs"
      >
        Text
      </ToggleGroupItem>
      <ToggleGroupItem
        value="image"
        data-testid="model-picker-pill-image"
        className="h-7 rounded-full px-3 text-xs"
      >
        Image
      </ToggleGroupItem>
      <ToggleGroupItem
        value="favorites"
        data-testid="model-picker-pill-favorites"
        className="h-7 gap-1.5 rounded-full px-3 text-xs"
      >
        <Star className="size-3.5" aria-hidden="true" />
        Favorites
      </ToggleGroupItem>
    </ToggleGroup>
  )
}

// Radix's radio group treats an empty-string value as "no selection", and
// 'unknown' is itself a real family, so the "all families" default rides its
// own sentinel mapped to/from null at the boundary.
const FAMILY_ALL = 'all'

/** Family filter — narrow the flat list to a single brand family. Built on
 *  the app's shared DropdownMenu (radio group) so it matches every other
 *  menu; a dropdown rather than pills to stay narrow in the 480px header and
 *  hold the full brand set. Options list only families actually present in
 *  the catalog, each marked with the exact logo its rows carry (same
 *  `familyForModelId` classifier). */
function PickerFamilyFilter({
  rows,
  family,
  setFamily,
}: {
  rows: readonly UniqueModelRow[]
  family: FamilyFilter
  setFamily: (next: FamilyFilter) => void
}) {
  // Families present in the catalog, in first-seen (reachability-aware,
  // price-first) order, each with a representative model id for its mark.
  const options = useMemo(() => {
    const seen = new Map<ModelFamily | 'unknown', string>()
    for (const r of rows) {
      const f = familyForModelId(r.modelId)
      if (!seen.has(f)) seen.set(f, r.modelId)
    }
    return [...seen.entries()].map(([value, repModelId]) => ({ value, repModelId }))
  }, [rows])

  const value = family ?? FAMILY_ALL
  const activeRep =
    family !== null ? options.find((o) => o.value === family)?.repModelId : undefined

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="xs"
          data-testid="model-picker-family-select"
          aria-label="Filter models by family"
          className="h-7"
        >
          {family !== null && activeRep ? (
            <ModelFamilyGlyph modelId={activeRep} size={14} className="text-muted-foreground" />
          ) : null}
          <span>{family !== null ? FAMILY_LABELS[family] : 'Family'}</span>
          <ChevronDown className="opacity-60 transition-transform group-aria-expanded/button:rotate-180" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-44">
        <DropdownMenuRadioGroup
          value={value}
          onValueChange={(v) => setFamily(v === FAMILY_ALL ? null : (v as FamilyFilter))}
        >
          <DropdownMenuRadioItem value={FAMILY_ALL} className="text-xs">
            All families
          </DropdownMenuRadioItem>
          {options.map((opt) => (
            <DropdownMenuRadioItem key={opt.value} value={opt.value} className="gap-2 text-xs">
              <ModelFamilyGlyph
                modelId={opt.repModelId}
                size={14}
                className="text-muted-foreground"
              />
              {FAMILY_LABELS[opt.value]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function SectionHeader({ label, count }: { label: string; count: number }) {
  return (
    <div
      data-testid="model-picker-section-header"
      data-section={label.toLowerCase()}
      className="sticky top-0 z-10 mt-1 flex items-center gap-1 bg-popover px-2.5 py-2 font-mono text-[10.5px] font-medium tracking-[0.18em] text-muted-foreground uppercase first:mt-0"
    >
      <span>{label}</span>
      <span aria-hidden="true">·</span>
      <span data-testid="model-picker-section-count" className="tracking-normal normal-case">
        {count}
      </span>
    </div>
  )
}

function AutoRow({
  isSelected,
  onPick,
  domId,
  isKbd,
  onHoverIn,
  onHoverOut,
}: {
  isSelected: boolean
  onPick: () => void
  domId?: string
  isKbd?: boolean
  onHoverIn?: () => void
  onHoverOut?: () => void
}) {
  return (
    <div
      role="option"
      id={domId}
      aria-selected={isSelected}
      data-testid="model-picker-auto-row"
      data-kbd={isKbd ? 'true' : undefined}
      onClick={onPick}
      onMouseEnter={onHoverIn}
      onMouseMove={onHoverIn}
      onMouseLeave={onHoverOut}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onPick()
        }
      }}
      tabIndex={0}
      className={cn(
        // Row parity: transparent at rest, accent on hover, accent +
        // check when selected — the same selected-state vocabulary as
        // the model rows (no outline; the app doesn't use outlines for
        // active state anywhere else). Auto stays distinct via the
        // cyan zap tile and two-line copy.
        'group flex cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 py-2.5 transition-colors hover:bg-accent/60',
        isSelected && 'bg-accent hover:bg-accent',
        isKbd && 'bg-accent/60 ring-1 ring-primary/50 ring-inset',
      )}
    >
      <AutoTile size="row" />
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold text-foreground">Auto</div>
        <div className="text-[11px] text-muted-foreground">
          Picks the best model for each prompt.
        </div>
      </div>
      {isSelected ? (
        <Check className="size-4 shrink-0 text-(--zs-accent)" aria-hidden="true" />
      ) : null}
    </div>
  )
}

/** Caution chip shown when an id's REACHABLE operators advertise ≥2 distinct
 *  weights digests: the same model name serves different
 *  weights across providers. Advisory — it never affects selection/dispatch and
 *  is a "look closer" hint (legitimate for a different quant/repack/finetune),
 *  NOT a fraud claim. Renders nothing when the operators agree or none published
 *  a digest. */
function WeightsMismatchBadge({ row, className }: { row: UniqueModelRow; className?: string }) {
  if (!row.weightsMismatch) return null
  return (
    <span
      data-testid="model-picker-row-weights-mismatch"
      title="Operators serving this model advertise different weights (advisory — e.g. a different quant or finetune)"
      className={cn(
        'shrink-0 rounded bg-amber-400/15 px-1.5 py-0.5 text-[10px] leading-none text-amber-700 dark:text-amber-300',
        className,
      )}
    >
      weights differ
    </span>
  )
}

/** One-line desktop row: family tile · mono id · payer-net rate cells
 *  · selection check. Everything else lives on the detail surface. */
function DesktopModelRow({
  row,
  isSelected,
  isKbd,
  isInspected,
  unaffordable = false,
  domId,
  onPick,
  onDepositLocked,
  onHoverIn,
  onHoverOut,
  onOpenDetail,
  detailOpen = false,
}: {
  row: UniqueModelRow
  isSelected: boolean
  isKbd: boolean
  /** The user can't afford a fresh turn on this model — inspectable, not pickable. */
  unaffordable?: boolean
  // True while this row is the one previewed in the flyout — kept lit even
  // after the pointer leaves the row for the card, so moving into the flyout
  // doesn't visually "drop" the model being inspected. Hover CSS covers the
  // pre-intent moment; this covers pointer-on-flyout and keyboard preview.
  isInspected: boolean
  domId?: string
  onPick: () => void
  /** Pressing a locked row opens the Deposit modal instead of committing. */
  onDepositLocked: () => void
  onHoverIn: () => void
  onHoverOut: () => void
  /** Present ONLY on a coarse pointer, and the chevron exists only when it is.
   *  This branch's whole detail affordance is hover, which a finger cannot
   *  perform — so a tablet wide enough for the dialog (an iPad in landscape is
   *  1180px, well past the 860px split) could reach no detail card at all, and
   *  with it none of the operator evidence badges. The chevron is the same
   *  gesture the drawer already offers, on the surface that has no other one.
   *  Absent on a mouse, where hover opens the card and a second affordance for
   *  it would just be noise. */
  onOpenDetail?: () => void
  /** Whether the flyout is currently open BY that chevron — the toggle's own
   *  state, so the tap that opened it can close it again. There is no hover-out
   *  gesture on a finger (the synthesised `mouseleave` a tap produces is not
   *  one), so without this the card would have no dismissal short of picking a
   *  model or closing the picker. */
  detailOpen?: boolean
}) {
  const formatCells = useRateCellsFormatter()
  const formatImageRow = useImageRowRateFormatter()
  const info = row.defaultModelInfo
  const cells = formatCells(info?.inputUsdPer1m, info?.outputUsdPer1m, info?.minChargeMicroUsdc)
  // An image-output model prices per generated image; its token rates are the
  // node's structural zeros and would render as a free token price. A chat model
  // with in-loop image *tools* is unaffected — its text really is per-token.
  const imagePrice = modelInfoOutputsImages(info) ? formatImageRow(info) : null
  return (
    <div
      role="option"
      id={domId}
      aria-selected={isSelected}
      aria-disabled={unaffordable || undefined}
      data-testid="model-picker-row"
      data-model-id={row.modelId}
      data-operator-id={String(row.defaultOperator.id)}
      // Which of two twin rows this is. `data-model-id` is equal across them and
      // `data-operator-id` differs only incidentally, so this is the attribute a
      // test (or a screenshot) can name the badged row by.
      data-tee-attested={row.teeAttestedOnly ? 'true' : undefined}
      data-kbd={isKbd ? 'true' : undefined}
      // Which row the open detail card is ABOUT. In the DOM for the same reason
      // `data-kbd` is: the state is carried by a background class no assertion
      // can name, and a card floating beside a list with nothing marked as its
      // subject is a bug that would otherwise only be visible to an eye.
      data-inspected={isInspected ? 'true' : undefined}
      data-unaffordable={unaffordable ? 'true' : undefined}
      // Unaffordable rows stay inspectable (hover opens the detail flyout); a
      // click opens Deposit instead of committing (the pick is gated in onPick too).
      onClick={unaffordable ? onDepositLocked : onPick}
      onMouseEnter={onHoverIn}
      onMouseMove={onHoverIn}
      onMouseLeave={onHoverOut}
      className={cn(
        'group flex cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 py-2 transition-colors hover:bg-accent/60',
        isInspected && 'bg-accent/60',
        isSelected && 'bg-accent hover:bg-accent',
        isKbd && 'bg-accent/60 ring-1 ring-primary/50 ring-inset',
      )}
    >
      {/* On hover/selected/kbd/inspected the row bg matches the tile's `muted`,
          so the tile bumps to a foreground tint to stay visible. */}
      <ModelFamilyTile
        modelId={row.displayModelId}
        size="row"
        className={cn(
          // Subtle foreground tint so the tile stays visible when the
          // row bg matches `muted`. Split per scheme deliberately —
          // tune (or drop) either side independently.
          'transition-colors group-hover:bg-foreground/5 dark:group-hover:bg-foreground/5',
          (isSelected || isKbd || isInspected) && 'bg-foreground/5 dark:bg-foreground/5',
        )}
      />
      <div
        data-testid="model-picker-row-id"
        className={cn(
          'min-w-0 flex-1 truncate font-mono text-[13.5px] text-foreground',
          unaffordable && 'opacity-55',
        )}
      >
        {row.displayModelId}
      </div>
      {/* Ahead of the weights badge: attestation is the stronger claim and the
          one that distinguishes this row from its twin directly above, so it sits
          nearest the id. Both stay OFF the capability-chip row — they are facts
          about the nodes answering, not about the model. */}
      {row.teeAttestedOnly ? <TeeAttestedRowBadge /> : null}
      <WeightsMismatchBadge row={row} />
      {imagePrice !== null ? (
        <ImageRateLine
          price={imagePrice}
          testId="model-picker-row-rate"
          className={cn('text-xs', unaffordable && 'opacity-55')}
        />
      ) : (
        <RateCellsLine
          cells={cells}
          testId="model-picker-row-rate"
          className={cn('text-xs', unaffordable && 'opacity-55')}
        />
      )}
      {unaffordable ? (
        <span
          data-testid="model-picker-row-locked"
          aria-label="Locked — add funds to unlock"
          className="inline-flex h-5.5 shrink-0 items-center justify-center rounded-full border border-border px-1.5 text-muted-foreground"
        >
          <Lock className="size-3" aria-hidden="true" />
        </span>
      ) : isSelected ? (
        <Check className="size-3.75 shrink-0 text-(--zs-accent)" aria-hidden="true" />
      ) : null}
      {onOpenDetail ? (
        <button
          type="button"
          data-testid="model-picker-row-detail-chevron"
          aria-label={`Details for ${row.displayModelId}`}
          aria-expanded={detailOpen}
          onClick={(e) => {
            // The row body commits a selection; the chevron must only inspect.
            e.stopPropagation()
            onOpenDetail()
          }}
          // 44px, the same target the drawer's chevron gives the same gesture on
          // the same class of device. `-my-2` keeps the box from growing the row:
          // it contributes its content height, not the target's.
          className="-my-2 flex size-11 shrink-0 items-center justify-center rounded-[10px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <ChevronRight
            className={cn('size-4 transition-transform', detailOpen && 'rotate-180')}
            aria-hidden="true"
          />
        </button>
      ) : null}
    </div>
  )
}

/** Two-line mobile row (id over rate) plus a 44px chevron target that
 *  opens the drill-in detail pane *without* selecting. */
function MobileModelRow({
  row,
  isSelected,
  rowRef,
  unaffordable = false,
  onPick,
  onDepositLocked,
  onOpenDetail,
}: {
  row: UniqueModelRow
  isSelected: boolean
  /** Handle for the on-open reveal. Passed only for the selected row — the
   *  drawer has no keyboard nav, so nothing else needs a node. */
  rowRef?: Ref<HTMLDivElement>
  /** The user can't afford a fresh turn on this model — detail viewable (chevron
   *  still works), pick blocked. */
  unaffordable?: boolean
  onPick: () => void
  /** Pressing a locked row opens the Deposit modal instead of committing. */
  onDepositLocked: () => void
  onOpenDetail: () => void
}) {
  const formatCells = useRateCellsFormatter()
  const formatImageRow = useImageRowRateFormatter()
  const info = row.defaultModelInfo
  const cells = formatCells(info?.inputUsdPer1m, info?.outputUsdPer1m, info?.minChargeMicroUsdc)
  // An image-output model prices per generated image; its token rates are the
  // node's structural zeros and would render as a free token price. A chat model
  // with in-loop image *tools* is unaffected — its text really is per-token.
  const imagePrice = modelInfoOutputsImages(info) ? formatImageRow(info) : null
  return (
    <div
      ref={rowRef}
      role="option"
      aria-selected={isSelected}
      aria-disabled={unaffordable || undefined}
      data-testid="model-picker-row"
      data-model-id={row.modelId}
      data-operator-id={String(row.defaultOperator.id)}
      // See the desktop row: the disambiguator between a split model's twins.
      data-tee-attested={row.teeAttestedOnly ? 'true' : undefined}
      data-unaffordable={unaffordable ? 'true' : undefined}
      onClick={unaffordable ? onDepositLocked : onPick}
      className={cn(
        'group flex cursor-pointer items-center gap-2.5 rounded-[10px] py-1.5 pl-2.5 transition-colors hover:bg-accent/60',
        isSelected && 'bg-accent hover:bg-accent',
      )}
    >
      <ModelFamilyTile
        modelId={row.displayModelId}
        size="row"
        className={cn(
          'transition-colors group-hover:bg-foreground/5 dark:group-hover:bg-foreground/5',
          isSelected && 'bg-foreground/5 dark:bg-foreground/5',
        )}
      />
      <div className={cn('min-w-0 flex-1', unaffordable && 'opacity-55')}>
        <div
          data-testid="model-picker-row-id"
          className="truncate font-mono text-[13.5px] text-foreground"
        >
          {row.displayModelId}
        </div>
        {/* One badge line for both signals, tee first — see the desktop row's
            note on the ordering. The condition covers both, so a row carrying
            only the attestation badge still gets the line. */}
        {row.teeAttestedOnly || row.weightsMismatch ? (
          <div className="mt-0.5 flex flex-wrap items-center gap-1">
            {row.teeAttestedOnly ? <TeeAttestedRowBadge /> : null}
            <WeightsMismatchBadge row={row} />
          </div>
        ) : null}
        {imagePrice !== null ? (
          <ImageRateLine
            price={imagePrice}
            testId="model-picker-row-rate"
            className="text-[11px]"
          />
        ) : (
          <RateCellsLine cells={cells} testId="model-picker-row-rate" className="text-[11px]" />
        )}
      </div>
      {unaffordable ? (
        <span
          data-testid="model-picker-row-locked"
          aria-label="Locked — add funds to unlock"
          className="inline-flex h-5.5 shrink-0 items-center justify-center rounded-full border border-border px-1.5 text-muted-foreground"
        >
          <Lock className="size-3" aria-hidden="true" />
        </span>
      ) : isSelected ? (
        <Check className="size-3.75 shrink-0 text-(--zs-accent)" aria-hidden="true" />
      ) : null}
      <button
        type="button"
        data-testid="model-picker-row-detail-chevron"
        aria-label={`Details for ${row.displayModelId}`}
        onClick={(e) => {
          e.stopPropagation()
          onOpenDetail()
        }}
        className="flex size-11 shrink-0 items-center justify-center rounded-[10px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <ChevronRight className="size-4" aria-hidden="true" />
      </button>
    </div>
  )
}

/** Catalog status surfaces shared by both bodies: registry error,
 *  empty catalog, cold-start loading, favorites empty, no matches. */
function ListStateNotices({
  error,
  hasResolvedOnce,
  isProbingOperators,
  rows,
  pill,
  family,
  favorites,
  visibleRows,
  hasSearch,
  search,
}: {
  error: unknown
  hasResolvedOnce: boolean
  isProbingOperators: boolean
  rows: readonly UniqueModelRow[]
  pill: PillFilter
  family: FamilyFilter
  favorites: readonly string[]
  visibleRows: readonly UniqueModelRow[]
  hasSearch: boolean
  search: string
}) {
  return (
    <>
      {error ? (
        <div
          data-testid="model-picker-error"
          role="alert"
          className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          Couldn&rsquo;t read the operator registry: {String(error)}
        </div>
      ) : null}
      {/* Boot settles on the chain read, before any node has answered. A saved
          catalog older than the carry window brings no models, so until the
          first probe lands the registered nodes are still being asked. */}
      {!error && hasResolvedOnce && !isProbingOperators && rows.length === 0 ? (
        <div
          data-testid="model-picker-empty"
          className="flex min-h-full flex-col items-center justify-center gap-3 px-6 text-center"
        >
          <RadioTower className="size-7 text-muted-foreground/60" aria-hidden="true" />
          <div className="flex flex-col gap-1">
            <p className="text-sm font-medium text-foreground">No operators available</p>
            <p className="text-[13.5px] text-muted-foreground">
              No operators are currently registered on the ZeroSignal network. Check back shortly.
            </p>
          </div>
        </div>
      ) : null}
      {!error && (!hasResolvedOnce || isProbingOperators) && rows.length === 0 ? (
        <div
          data-testid="model-picker-loading"
          className="flex min-h-full flex-col items-center justify-center gap-3 px-6 text-center"
        >
          <Loader2 className="size-7 animate-spin text-muted-foreground/60" aria-hidden="true" />
          <p className="text-[13.5px] text-muted-foreground">Loading operator catalog…</p>
        </div>
      ) : null}
      {hasResolvedOnce && rows.length > 0 && pill === 'favorites' && favorites.length === 0 ? (
        <div
          data-testid="model-picker-favorites-empty"
          className="px-2 py-7 text-center text-[13.5px] text-muted-foreground"
        >
          Nothing starred yet — star models from Text or Image.
        </div>
      ) : null}
      {hasResolvedOnce &&
      rows.length > 0 &&
      visibleRows.length === 0 &&
      (hasSearch || family !== null) &&
      !(pill === 'favorites' && favorites.length === 0) ? (
        <div
          data-testid="model-picker-no-matches"
          className="px-2 py-7 text-center text-[13.5px] text-muted-foreground"
        >
          {hasSearch
            ? `No models match “${search}”.`
            : `No ${family !== null ? FAMILY_LABELS[family] : ''} models in this view.`}
        </div>
      ) : null}
    </>
  )
}

function ProbingMore({ show }: { show: boolean }) {
  if (!show) return null
  return (
    <div
      data-testid="model-picker-probing-more"
      className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground"
    >
      <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
      <span>Loading more models&hellip;</span>
    </div>
  )
}

function AnalyticsFooterLink({ closePicker }: { closePicker: () => void }) {
  return (
    <Link
      to="/dev/analytics"
      onClick={closePicker}
      data-testid="model-picker-analytics-link"
      className="flex items-center gap-2.5 rounded-md px-3 py-2.5 text-[13.5px] text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground"
    >
      <BarChart3 className="size-4" aria-hidden="true" />
      <span>Operator analytics</span>
      <ChevronRight className="ml-auto size-4" aria-hidden="true" />
    </Link>
  )
}

/** Section labels: count always included, favorites
 *  gets its own label in the favorites filter. */
function sectionsFor(
  pill: PillFilter,
  textRows: readonly UniqueModelRow[],
  imageRows: readonly UniqueModelRow[],
  imageToolRows: readonly UniqueModelRow[],
  favoriteRows: readonly UniqueModelRow[],
): Array<{ label: string; rows: readonly UniqueModelRow[] }> {
  if (pill === 'favorites') {
    return favoriteRows.length > 0 ? [{ label: 'Favorites', rows: favoriteRows }] : []
  }
  const sections: Array<{ label: string; rows: readonly UniqueModelRow[] }> = []
  if ((pill === null || pill === 'text') && textRows.length > 0) {
    sections.push({ label: 'Text', rows: textRows })
  }
  if ((pill === null || pill === 'image') && imageRows.length > 0) {
    sections.push({ label: 'Image', rows: imageRows })
  }
  // Text models with in-loop image tools get their own sub-section, shown only
  // under the explicit Image filter (never in the default two-section view).
  if (pill === 'image' && imageToolRows.length > 0) {
    sections.push({ label: 'Image tools', rows: imageToolRows })
  }
  return sections
}

/** Point-in-triangle test (same-side/half-plane method) for the flyout's
 *  hover "safe area". While the pointer sits inside the triangle from its
 *  row-exit point to the card's two near corners, it counts as travelling
 *  toward the card, so the flyout stays open however long the diagonal takes —
 *  the standard menu-safe-triangle used by good submenu implementations. */
type Pt = { x: number; y: number }
function pointInTriangle(p: Pt, a: Pt, b: Pt, c: Pt): boolean {
  const sign = (p1: Pt, p2: Pt, p3: Pt) =>
    (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y)
  const d1 = sign(p, a, b)
  const d2 = sign(p, b, c)
  const d3 = sign(p, c, a)
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0
  return !(hasNeg && hasPos)
}

/** Desktop dialog body: search + pills header, keyboard-navigable
 *  list, footer link, and the hover/keyboard-driven flyout card. */
function DialogPickerBody(props: PickerBodyProps): ReactNode {
  const {
    staleBanner,
    search,
    setSearch,
    pill,
    setPill,
    family,
    setFamily,
    rows,
    textRows,
    imageRows,
    imageToolRows,
    favoriteRows,
    favorites,
    isRowAffordable,
    onToggleFavorite,
    hasResolvedOnce,
    isProbingOperators,
    error,
    selectedModelId,
    selectedOperatorId,
    effectiveRequireTee,
    onPick,
    onPickOperator,
    autoMode,
    onPickAuto,
    closePicker,
    openDepositForLocked,
  } = props

  const listboxId = useId()
  const anchorRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const rowEls = useRef<Record<string, HTMLElement | null>>({})
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Close-grace timer: leaving a row starts this instead of closing the
  // flyout immediately, so the pointer can cross the 14px gutter into
  // the card (whose own mouseenter cancels it). Without the grace the
  // flyout's favorite star and operator picks are unreachable by mouse.
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Movement gate: the dialog opens centered under wherever the cursor
  // happens to be, and the row beneath it fires mouseenter without any
  // user intent — so hover-driven flyouts stay disarmed until the
  // pointer has moved a deliberate distance inside the dialog. The
  // distance threshold (vs arming on the first mousemove event) keeps
  // sub-pixel trackpad jitter or a nudged desk from counting as
  // intent. Keyboard flyouts are unaffected.
  const hoverArmed = useRef(false)
  const armOrigin = useRef<{ x: number; y: number } | null>(null)
  // Latest pointer position inside the dialog — the apex of the flyout's hover
  // safe triangle, sampled at the moment the pointer leaves a row.
  const pointerRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 })
  // The active safe-area mousemove listener (document-level), if any.
  const safeMoveRef = useRef<((e: MouseEvent) => void) | null>(null)
  const [hoverId, setHoverId] = useState<string | null>(null)
  // The row whose flyout a TAP opened, on a device that cannot hover. Its own
  // state rather than a write into `hoverId`: every hover path clears that one
  // (mouseleave, the safe-triangle listener, the close grace), and a tap has no
  // counterpart to any of them — parked there, the card would close on the first
  // mouse event a touch browser synthesises. Deliberately not called a "pin":
  // that word already means the requireTee commitment a badged row carries, and
  // the routing preference in operators/weights-trust.ts. See
  // `DesktopModelRow`'s `onOpenDetail` for why the affordance exists at all.
  const [openDetailId, setOpenDetailId] = useState<string | null>(null)
  // Read at render, not through an MQL subscription, per the note on the
  // render-time consumer in is-coarse-pointer.ts.
  const canHover = !isCoarsePointer()
  // Whether the pointer is on the flyout card, or bridging the gap toward it.
  // The inspected row stays lit in either case — but NOT merely because it's the
  // inspected id (that lags behind the pointer and would double-light rows while
  // scanning the list).
  const [flyoutHovered, setFlyoutHovered] = useState(false)
  const [bridging, setBridging] = useState(false)
  const [kbdIndex, setKbdIndex] = useState<number | null>(null)

  const hasSearch = search.trim().length > 0
  // Auto row appears in default, Text-filter, and Image-filter views;
  // hidden in Favorites (deliberate-pick gesture) and whenever the user
  // is narrowing via the search input.
  const autoRowVisible = !hasSearch && pill !== 'favorites' && rows.length > 0
  const visibleRows = visibleRowsFor(pill, textRows, imageRows, imageToolRows, favoriteRows)
  const sections = sectionsFor(pill, textRows, imageRows, imageToolRows, favoriteRows)
  // The flat list is the single source of on-screen order that also drives
  // keyboard nav + scroll-into-view. Rows keep the catalog's
  // reachability-aware price-first order throughout.
  const orderedRows = sections.flatMap((s) => s.rows)
  const flat = flatIdsFor(autoRowVisible, orderedRows)

  const selectedRowKey = selectedRowKeyFor(
    orderedRows,
    autoMode,
    selectedOperatorId,
    selectedModelId,
    effectiveRequireTee,
  )
  // Position of the selected row in the keyboard order — the ↑/↓ resume anchor.
  const selectedIndex = selectedRowKey !== null ? flat.indexOf(selectedRowKey) : -1
  // Open scrolled to the selection. Suppressed while a search is active: there
  // Enter commits the TOP result, so scrolling to a selection buried at match
  // #30 would fight the primary gesture. Clearing the search re-arms it (the key
  // flips back), which is right — the default view is where "show me my model"
  // belongs. `flat.length` in the key is what re-fires the reveal as probing
  // waves land and reshape the list.
  const revealKey =
    selectedRowKey !== null && !hasSearch ? `${selectedRowKey}:${flat.length}` : null
  useRevealSelectedRow(scrollRef, () => rowEls.current[selectedRowKey ?? ''], revealKey)

  // Keyboard index is positional; any reshape of the flat list (new query,
  // pill, or family filter) invalidates it. The tap-opened card goes with it —
  // narrowing the list is a new question, and `openDetailId` would otherwise hold
  // a card open across it for as long as the row survives the filter, then bring
  // it back when the filter is cleared.
  useEffect(() => {
    setKbdIndex(null)
    setOpenDetailId(null)
  }, [search, pill, family])
  // Clear any pending hover-intent / close-grace timers and the safe-area
  // listener on unmount.
  useEffect(() => {
    return () => {
      if (hoverTimer.current !== null) clearTimeout(hoverTimer.current)
      if (closeTimer.current !== null) clearTimeout(closeTimer.current)
      if (safeMoveRef.current !== null)
        document.removeEventListener('mousemove', safeMoveRef.current)
    }
  }, [])

  const kbdId = kbdIndex !== null ? (flat[kbdIndex] ?? null) : null
  // The tap-opened row, but only while it is still ON SCREEN. Derived rather than
  // pruned in an effect because the ways a row can leave the list are not a list
  // anyone can finish: the search/pill/family effect below covers the three the
  // user drives, and this covers the rest — unfavoriting the open row from inside
  // its own card while the Favorites pill is up (which empties the list), and a
  // probe wave that drops the model. `rowById` spans every row the catalog knows,
  // so without this the card renders happily over a list that no longer lists it.
  const tappedId = openDetailId !== null && flat.includes(openDetailId) ? openDetailId : null
  // A tap-opened card outranks BOTH the other two, and the three are mutually
  // exclusive by construction: opening one clears the keyboard index and the
  // hover, an arrow key clears the tap, and a hover-intent that fires clears the
  // keyboard index. Ordering alone is not enough — a state merely outranked is
  // still there to be revealed when the winner goes away, which is how closing a
  // tapped card used to uncover a card for whatever row a synthesised mousemove
  // had left in `hoverId`.
  const inspectedId = tappedId ?? kbdId ?? hoverId
  const rowById = useMemo(() => {
    const map = new Map<string, UniqueModelRow>()
    for (const r of textRows) map.set(uniqueRowKey(r), r)
    for (const r of imageRows) map.set(uniqueRowKey(r), r)
    return map
  }, [textRows, imageRows])
  const inspectedRow = inspectedId !== null ? (rowById.get(inspectedId) ?? null) : null

  const flyoutVisible = inspectedRow !== null
  // A tap-opened card overlaps to the LEFT, so it cannot cover the chevron that
  // closes it or the dialog's own close button — see useFlyoutPlacement.
  const { side, overlapStyle } = useFlyoutPlacement(anchorRef, flyoutVisible, tappedId !== null)

  // 100ms hover-intent delay: scanning the list with the pointer
  // shouldn't strobe the flyout open/closed on every row crossed. The
  // timer is cleared on mouseleave so a pass-through never fires.
  const cancelCloseGrace = () => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }
  // Tear down the flyout's hover safe area: drop the document listener and end
  // the bridging state. Called whenever the pointer lands somewhere definite —
  // a row (hoverIn) or the card (onFlyoutEnter).
  const teardownSafeArea = () => {
    if (safeMoveRef.current !== null) {
      document.removeEventListener('mousemove', safeMoveRef.current)
      safeMoveRef.current = null
    }
    setBridging(false)
  }

  const pendingHoverId = useRef<string | null>(null)
  // Called from mousemove too, to recover an enter that fired while the
  // movement gate was disarmed; repeat calls are no-ops, so movement never
  // resets the intent timer.
  const hoverIn = (id: string) => {
    if (!hoverArmed.current) return
    cancelCloseGrace()
    teardownSafeArea()
    if (hoverId === id) return
    if (pendingHoverId.current === id && hoverTimer.current !== null) return
    if (hoverTimer.current !== null) clearTimeout(hoverTimer.current)
    pendingHoverId.current = id
    hoverTimer.current = setTimeout(() => {
      pendingHoverId.current = null
      setHoverId(id)
      setKbdIndex(null)
    }, 100)
  }
  // Leaving a row (or the flyout) starts the close grace rather than
  // closing outright — entering the flyout (or another row) cancels it.
  const hoverOut = () => {
    if (hoverTimer.current !== null) clearTimeout(hoverTimer.current)
    pendingHoverId.current = null
    cancelCloseGrace()
    closeTimer.current = setTimeout(() => {
      setHoverId(null)
    }, 140)
  }

  // Leaving a MODEL row: instead of a flat close grace (which forces a race to
  // reach the fixed-anchor card before it times out — worst for rows far below
  // the card), arm the hover safe triangle. While the pointer stays inside the
  // cone from its exit point to the card's two near corners it's on its way in,
  // so the flyout holds open however long the diagonal takes; leaving the cone
  // (or reaching the card) ends it. Falls back to the flat grace when no card is
  // open yet.
  const onRowLeave = () => {
    if (hoverTimer.current !== null) {
      clearTimeout(hoverTimer.current)
      hoverTimer.current = null
    }
    pendingHoverId.current = null
    const flyoutEl = flyoutVisible
      ? document.querySelector<HTMLElement>('[data-testid="model-picker-flyout"]')
      : null
    if (flyoutEl === null) {
      hoverOut()
      return
    }
    const r = flyoutEl.getBoundingClientRect()
    const apex = { x: pointerRef.current.x, y: pointerRef.current.y }
    // Near vertical edge of the card, facing the list.
    const edgeX = r.left >= apex.x ? r.left : r.right
    const c1 = { x: edgeX, y: r.top }
    const c2 = { x: edgeX, y: r.bottom }
    cancelCloseGrace()
    teardownSafeArea()
    setBridging(true)
    // Stall timer: closes the card if the pointer STOPS making progress toward
    // it. Every in-cone move refreshes it, so a continuous diagonal — however
    // long — never trips it; only a genuine pause (or veering off) does.
    const armStall = () => {
      cancelCloseGrace()
      closeTimer.current = setTimeout(() => {
        teardownSafeArea()
        setHoverId(null)
      }, 400)
    }
    const onMove = (e: MouseEvent) => {
      const p = { x: e.clientX, y: e.clientY }
      // Over the card itself → its own mouseenter takes over; hold open.
      if (p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom) {
        cancelCloseGrace()
        return
      }
      if (pointInTriangle(p, apex, c1, c2)) {
        armStall()
        return
      }
      // Veered out of the cone without reaching the card → let it close.
      teardownSafeArea()
      hoverOut()
    }
    safeMoveRef.current = onMove
    document.addEventListener('mousemove', onMove)
    armStall()
  }

  // The card itself: entering cancels any pending close and ends the bridge;
  // leaving falls back to the flat grace so a slip back onto a row re-inspects.
  const onFlyoutEnter = () => {
    cancelCloseGrace()
    teardownSafeArea()
    setFlyoutHovered(true)
  }
  const onFlyoutLeave = () => {
    setFlyoutHovered(false)
    hoverOut()
  }

  // The chevron's toggle (coarse pointer only). It clears the other two inputs
  // to `inspectedId` rather than relying on outranking them: `kbdId` used to win
  // outright, so one arrow key on an iPad with a keyboard left every chevron
  // inert — the row lit and `aria-expanded="true"` over a card showing the
  // keyboard's row, with nothing to clear it. And a touch browser synthesises
  // mouse events, so the 6px arm gate does open and `hoverId` does get set;
  // leaving it set means closing this card uncovers that one.
  const toggleDetail = (id: string) => {
    if (hoverTimer.current !== null) {
      clearTimeout(hoverTimer.current)
      hoverTimer.current = null
    }
    pendingHoverId.current = null
    cancelCloseGrace()
    teardownSafeArea()
    setHoverId(null)
    setKbdIndex(null)
    setOpenDetailId((cur) => (cur === id ? null : id))
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (flat.length === 0) return
      // An arrow key is a fresh act of inspection, and it now owns the card: a
      // tap-opened one outranks `kbdId`, so leaving it set would make ↑/↓ move a
      // highlight the flyout no longer follows.
      setOpenDetailId(null)
      const delta = e.key === 'ArrowDown' ? 1 : -1
      // Resume point for the FIRST ↑/↓ after opening. `kbdIndex` stays null on
      // open deliberately — seeding it would light the keyboard ring and pop the
      // flyout card open unbidden (kbdIndex → kbdId → inspectedId) — so the
      // anchor is derived here instead. Subtracting `delta` makes the step below
      // land exactly ON the selected row rather than skipping past it: the
      // on-open reveal already scrolled it into view, so the cursor appears
      // where the user is looking and the NEXT press moves off it. Suppressed
      // while searching, where Enter commits flat[0] and ↓ must agree with it.
      // Both ends of the list fall out of the clamp below.
      const anchor = !hasSearch && selectedIndex >= 0 ? selectedIndex - delta : null
      const current = kbdIndex ?? anchor ?? (e.key === 'ArrowDown' ? -1 : 0)
      const next = Math.min(flat.length - 1, Math.max(0, current + delta))
      setKbdIndex(next)
      revealRow(scrollRef.current, rowEls.current[flat[next]])
    } else if (e.key === 'Enter') {
      // An explicit ↑/↓ selection wins; otherwise, while the user is
      // narrowing via search, Enter commits the top result so type +
      // Enter is a single-gesture pick. (A search hides the Auto row,
      // so flat[0] is always a real model row here.)
      const targetIndex = kbdIndex ?? (hasSearch ? 0 : null)
      if (targetIndex === null) return
      const id = flat[targetIndex]
      if (id === undefined) return
      e.preventDefault()
      if (id === 'auto') {
        onPickAuto()
      } else {
        const row = rowById.get(id)
        if (row) onPick(row)
      }
    }
  }

  const refFor = (id: string) => (el: HTMLElement | null) => {
    rowEls.current[id] = el
  }
  const domIdFor = (id: string) => {
    const i = flat.indexOf(id)
    return i === -1 ? undefined : `${listboxId}-opt-${i}`
  }
  const activeDescendant = kbdId !== null ? domIdFor(kbdId) : undefined

  return (
    <div
      ref={anchorRef}
      className="relative flex h-full min-h-0 flex-col"
      onKeyDown={onKeyDown}
      onMouseMoveCapture={(e) => {
        // Sample the pointer for the flyout safe-triangle apex (see onRowLeave).
        pointerRef.current = { x: e.clientX, y: e.clientY }
        // A dialog opened under a still cursor must not pop a flyout. Capture
        // phase, so the gate opens before the row's own handler sees the same
        // event.
        if (hoverArmed.current) return
        if (armOrigin.current === null) {
          armOrigin.current = { x: e.clientX, y: e.clientY }
          return
        }
        const dx = e.clientX - armOrigin.current.x
        const dy = e.clientY - armOrigin.current.y
        if (dx * dx + dy * dy >= 36) hoverArmed.current = true
      }}
    >
      <div className="flex flex-col gap-2.5 p-4 pb-3">
        <div className="flex items-center justify-between">
          <DialogTitle className="text-base font-semibold">Models</DialogTitle>
          <DialogClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Close"
              data-testid="model-picker-close"
              // Settings-modal close style: persistent muted circle, no
              // hover change — feedback comes from the base button's
              // active press-down. -my-1/-mr-1 pull the button to 12px
              // from the dialog's top and right edges, matching the
              // settings top bar's corner-centered geometry exactly,
              // while keeping the title row from growing by the full
              // 32px button height.
              className="-my-1 -mr-1 bg-muted hover:bg-muted dark:hover:bg-muted"
            >
              <X />
            </Button>
          </DialogClose>
        </div>
        <DialogDescription className="sr-only">
          Pick a model to use for the next turn.
        </DialogDescription>
        {staleBanner ? <StaleBanner staleBanner={staleBanner} /> : null}
        <PickerSearchInput
          search={search}
          setSearch={setSearch}
          autoFocus
          comboboxProps={{ listboxId, activeDescendant }}
        />
        {/* Nothing to filter while loading or when the catalog is empty —
            hide the pills + family filter so the centered state message owns
            the space. The search input stays as a stable anchor. */}
        {rows.length > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <PickerFilterPills pill={pill} setPill={setPill} />
            <PickerFamilyFilter rows={rows} family={family} setFamily={setFamily} />
          </div>
        ) : null}
      </div>
      <div
        ref={scrollRef}
        role="listbox"
        id={listboxId}
        data-testid="model-picker-list"
        className="relative min-h-0 flex-1 overflow-y-auto px-2 pb-2"
      >
        <ListStateNotices
          error={error}
          hasResolvedOnce={hasResolvedOnce}
          isProbingOperators={isProbingOperators}
          rows={rows}
          pill={pill}
          family={family}
          favorites={favorites}
          visibleRows={visibleRows}
          hasSearch={hasSearch}
          search={search}
        />
        <div className="flex flex-col gap-0.5">
          {autoRowVisible ? (
            // mb-1 keeps the card's rounded bottom + selection ring clear
            // of the sticky section header that follows it.
            <div ref={refFor('auto')} className="mb-1">
              <AutoRow
                isSelected={autoMode}
                onPick={onPickAuto}
                domId={domIdFor('auto')}
                isKbd={kbdId === 'auto'}
                onHoverIn={() => hoverIn('auto')}
                onHoverOut={hoverOut}
              />
            </div>
          ) : null}
          {sections.map((section) => {
            const renderRow = (row: UniqueModelRow) => {
              // Keyed by the ROW, not the model: a split model contributes two
              // rows with the same `modelId`, so a model-keyed ref map, kbd
              // comparison or flyout lookup would collapse them onto one another.
              const key = uniqueRowKey(row)
              return (
                <div key={key} ref={refFor(key)}>
                  <DesktopModelRow
                    row={row}
                    isSelected={key === selectedRowKey}
                    isKbd={kbdId === key}
                    // Lit only while the pointer is actually on the card (or
                    // bridging toward it) — gating on the raw inspected id would
                    // lag the highlight and double-light rows while scanning.
                    // A pinned row stays lit for as long as its card is open —
                    // the hover clause can't cover it (there is no pointer on
                    // the card to report) and the card would otherwise float
                    // beside a list with nothing marked as its subject.
                    isInspected={
                      tappedId === key || ((flyoutHovered || bridging) && inspectedId === key)
                    }
                    unaffordable={!isRowAffordable(row)}
                    domId={domIdFor(key)}
                    onPick={() => onPick(row)}
                    onDepositLocked={openDepositForLocked}
                    onHoverIn={() => hoverIn(key)}
                    onHoverOut={onRowLeave}
                    onOpenDetail={canHover ? undefined : () => toggleDetail(key)}
                    detailOpen={tappedId === key}
                  />
                </div>
              )
            }
            return (
              <div key={section.label} className="contents">
                <SectionHeader label={section.label} count={section.rows.length} />
                {section.rows.map(renderRow)}
              </div>
            )
          })}
        </div>
        <ProbingMore show={hasResolvedOnce && rows.length > 0 && isProbingOperators} />
      </div>
      <div className="border-t border-foreground/10 px-2 py-1.5">
        <AnalyticsFooterLink closePicker={closePicker} />
      </div>
      {flyoutVisible && inspectedRow ? (
        <ModelPickerFlyout
          side={side}
          overlapStyle={overlapStyle}
          onMouseEnter={onFlyoutEnter}
          onMouseLeave={onFlyoutLeave}
        >
          <ModelDetail
            row={inspectedRow}
            isFavorited={favorites.includes(inspectedRow.modelId)}
            onToggleFavorite={() => onToggleFavorite(inspectedRow.modelId)}
            // Under Auto the persisted pair is only the manual-override
            // fallback — don't render it as the selected operator (same
            // `!autoMode` gate the rows apply).
            selectedModelId={autoMode ? null : selectedModelId}
            selectedOperatorId={autoMode ? null : selectedOperatorId}
            unaffordable={!isRowAffordable(inspectedRow)}
            // The displayed row's posture, supplied here rather than looked up:
            // this is the only place that knows WHICH twin's card is open.
            onPickOperator={(opId, modelId) =>
              onPickOperator(opId, modelId, inspectedRow.teeAttestedOnly)
            }
            onDepositLocked={openDepositForLocked}
          />
        </ModelPickerFlyout>
      ) : null}
    </div>
  )
}

/** Mobile drawer body: list pane ↔ drill-in detail pane, sliding
 *  horizontally (260ms, brand ease; instant under reduced motion). */
function DrawerPickerBody(props: PickerBodyProps): ReactNode {
  const {
    staleBanner,
    search,
    setSearch,
    pill,
    setPill,
    family,
    setFamily,
    rows,
    pickerRows,
    textRows,
    imageRows,
    imageToolRows,
    favoriteRows,
    favorites,
    isRowAffordable,
    onToggleFavorite,
    hasResolvedOnce,
    isProbingOperators,
    error,
    selectedModelId,
    selectedOperatorId,
    effectiveRequireTee,
    onPick,
    onPickOperator,
    autoMode,
    onPickAuto,
    closePicker,
    openDepositForLocked,
  } = props

  const [detailId, setDetailId] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  // Only the SELECTED row needs a handle here: the drawer has no keyboard nav,
  // so the on-open reveal is the ref's only consumer and a whole `rowEls` map
  // would be dead weight.
  const selectedRowRef = useRef<HTMLDivElement | null>(null)

  const hasSearch = search.trim().length > 0
  const autoRowVisible = !hasSearch && pill !== 'favorites' && rows.length > 0
  const visibleRows = visibleRowsFor(pill, textRows, imageRows, imageToolRows, favoriteRows)
  const sections = sectionsFor(pill, textRows, imageRows, imageToolRows, favoriteRows)

  // Open scrolled to the selection — same rules as the dialog body (see the
  // matching block there for why search suppresses it and why the row count is
  // part of the key).
  const selectedRowKey = selectedRowKeyFor(
    visibleRows,
    autoMode,
    selectedOperatorId,
    selectedModelId,
    effectiveRequireTee,
  )
  const revealKey =
    selectedRowKey !== null && !hasSearch ? `${selectedRowKey}:${visibleRows.length}` : null
  useRevealSelectedRow(scrollRef, () => selectedRowRef.current, revealKey)

  // The detail pane reads from the full RENDERED list (not the filtered view) so
  // an open detail survives a filter/search change behind it. Keyed by row rather
  // than by model id: the two twins of a split model share a `modelId`, so a
  // model-keyed lookup opens the plain twin's card from the badged twin's chevron.
  const detailRow = useMemo(
    () =>
      detailId !== null ? (pickerRows.find((r) => uniqueRowKey(r) === detailId) ?? null) : null,
    [pickerRows, detailId],
  )
  const inDetail = detailRow !== null

  return (
    // vaul drags the whole sheet: on iOS the keyboard slide or a scroll from
    // the top dismissed it mid-gesture and swallowed the row tap. The handle
    // and scrim still dismiss.
    <div data-vaul-no-drag className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div
        data-testid="model-picker-drawer-panes"
        data-pane={inDetail ? 'detail' : 'list'}
        className={cn(
          'flex min-h-0 w-[200%] flex-1 transition-transform duration-260 ease-[cubic-bezier(0.22,0.61,0.36,1)] motion-reduce:transition-none',
          inDetail && '-translate-x-1/2',
        )}
      >
        {/* List pane */}
        <div inert={inDetail || undefined} className="flex w-1/2 min-w-0 flex-col">
          <div className="flex flex-col gap-2.5 px-3 pt-1 pb-3">
            <DrawerTitle className="text-center text-base font-semibold">Models</DrawerTitle>
            <DrawerDescription className="sr-only">
              Pick a model to use for the next turn.
            </DrawerDescription>
            {staleBanner ? <StaleBanner staleBanner={staleBanner} /> : null}
            <PickerSearchInput search={search} setSearch={setSearch} />
            {/* Hidden while loading / empty — nothing to filter (search stays). */}
            {rows.length > 0 ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <PickerFilterPills pill={pill} setPill={setPill} />
                <PickerFamilyFilter rows={rows} family={family} setFamily={setFamily} />
              </div>
            ) : null}
          </div>
          <div
            ref={scrollRef}
            role="listbox"
            data-testid="model-picker-list"
            className="relative min-h-0 flex-1 overflow-y-auto px-1.5"
          >
            <ListStateNotices
              error={error}
              hasResolvedOnce={hasResolvedOnce}
              isProbingOperators={isProbingOperators}
              rows={rows}
              pill={pill}
              family={family}
              favorites={favorites}
              visibleRows={visibleRows}
              hasSearch={hasSearch}
              search={search}
            />
            <div className="flex flex-col gap-0.5">
              {autoRowVisible ? (
                <div className="mb-1">
                  <AutoRow isSelected={autoMode} onPick={onPickAuto} />
                </div>
              ) : null}
              {sections.map((section) => (
                <div key={section.label} className="contents">
                  <SectionHeader label={section.label} count={section.rows.length} />
                  {section.rows.map((row) => {
                    // See the dialog body's renderRow: keyed by ROW, not model.
                    const key = uniqueRowKey(row)
                    return (
                      <MobileModelRow
                        key={key}
                        row={row}
                        isSelected={key === selectedRowKey}
                        rowRef={key === selectedRowKey ? selectedRowRef : undefined}
                        unaffordable={!isRowAffordable(row)}
                        onPick={() => onPick(row)}
                        onDepositLocked={openDepositForLocked}
                        onOpenDetail={() => setDetailId(key)}
                      />
                    )
                  })}
                </div>
              ))}
            </div>
            <ProbingMore show={hasResolvedOnce && rows.length > 0 && isProbingOperators} />
          </div>
          <div className="border-t border-foreground/10 px-1.5 pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom))]">
            <AnalyticsFooterLink closePicker={closePicker} />
          </div>
        </div>
        {/* Detail pane */}
        <div inert={!inDetail || undefined} className="flex w-1/2 min-w-0 flex-col">
          <button
            type="button"
            data-testid="model-picker-detail-back"
            onClick={() => setDetailId(null)}
            className="mx-1.5 flex items-center gap-2 rounded-md px-1.5 py-2.5 text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            <ArrowLeft className="size-4" aria-hidden="true" />
            <span>Models</span>
          </button>
          <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
            {detailRow ? (
              <ModelDetail
                row={detailRow}
                isFavorited={favorites.includes(detailRow.modelId)}
                onToggleFavorite={() => onToggleFavorite(detailRow.modelId)}
                // Same `!autoMode` gate as the rows — the persisted pair
                // is only the manual-override fallback under Auto.
                selectedModelId={autoMode ? null : selectedModelId}
                selectedOperatorId={autoMode ? null : selectedOperatorId}
                unaffordable={detailRow ? !isRowAffordable(detailRow) : false}
                // The open pane's own posture — see the flyout's matching call.
                onPickOperator={(opId, modelId) =>
                  onPickOperator(opId, modelId, detailRow.teeAttestedOnly)
                }
                onDepositLocked={openDepositForLocked}
              />
            ) : null}
          </div>
          <div className="px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            <Button
              type="button"
              data-testid="model-picker-detail-cta"
              disabled={detailRow === null}
              onClick={() => {
                if (!detailRow) return
                // A locked model's CTA opens Deposit instead of committing.
                if (!isRowAffordable(detailRow)) openDepositForLocked()
                else onPick(detailRow)
              }}
              className="h-10.5 w-full gap-2 rounded-full"
            >
              {detailRow && !isRowAffordable(detailRow) ? (
                <>
                  <Lock className="size-4" aria-hidden="true" />
                  Add funds to use
                </>
              ) : (
                <>
                  <Check className="size-4" aria-hidden="true" />
                  Use this model
                </>
              )}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
