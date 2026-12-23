// Image rendering surfaces for the chat view. Both assistant-generated
// images (from `/v1/images/generations`) and user-side pasted/uploaded
// attachments render as thumbnails that:
//   1. open a fullscreen lightbox Dialog when clicked, and
//   2. expose image actions (download / copy / edit) on hover.
//
// The two variants differ only in the *thumbnail* affordance: generated
// images surface the actions as an inline toolbar overlay at the bottom
// of the thumbnail; user attachments surface them via a "more actions"
// dropdown menu anchored to the top-right corner. The lightbox view
// itself — the fullscreen image plus the centered action toolbar plus
// the edit-mode composer transition — is identical across variants.
// The shared `LightboxView` keeps that parity by construction; the only
// thing the variant determines is the thumbnail overlay shape.

import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { Check, Copy, Download, FileText, MoreHorizontal, Wand2, X } from 'lucide-react'

import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

import {
  type DocumentItem,
  type ImageItem,
  type ImageMime,
  type ResponseItem,
} from '../state/conversation/response-item'
import { ImageGenerationLoader } from './image-generation-loader'
import { ZS_IMAGE_EDIT_TOOL, ZS_IMAGE_GENERATION_TOOL } from '../stream/image-tool-budget'
import { useSelectedModel, useUniqueModels } from '../operators/catalog'
import { LightboxEditComposer } from './image-lightbox-edit-composer'
import { editCandidatePool, hasAnyEditCapableModel } from './lightbox-edit-binding'
import { copyMessageToClipboard, dataUrlToBlob } from './clipboard'
import { formatBytes } from './attachments'

function mimeToExt(mime: ImageMime): string {
  switch (mime) {
    case 'image/png':
      return 'png'
    case 'image/jpeg':
      return 'jpg'
    case 'image/webp':
      return 'webp'
    case 'image/gif':
      return 'gif'
  }
}

interface ImageActionsHandle {
  onDownload: () => Promise<void>
  onCopy: () => Promise<void>
  copied: boolean
}

// Shared download/copy actions for a single image. The `copied` flag
// drives the icon flip on consumers that surface it (toolbar buttons);
// dropdown-menu consumers ignore it because the menu auto-closes on
// click and the flip wouldn't be visible.
function useImageActions(args: {
  dataUrl: string
  mime: ImageMime
  imageId: string
}): ImageActionsHandle {
  const { dataUrl, mime, imageId } = args
  const [copied, setCopied] = useState(false)

  const onDownload = useCallback(async () => {
    try {
      const blob = await dataUrlToBlob(dataUrl, mime)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `zs-image-${imageId.slice(0, 8)}.${mimeToExt(mime)}`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
    } catch {
      /* no-op — surfacing a toast is out of scope for this iteration */
    }
  }, [dataUrl, mime, imageId])

  const onCopy = useCallback(async () => {
    const ok = await copyMessageToClipboard({
      text: '',
      images: [{ type: 'image', id: imageId, mime, dataUrl }],
    })
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }
  }, [dataUrl, mime, imageId])

  return { onDownload, onCopy, copied }
}

// Stops the underlying DialogTrigger from receiving the click when a
// toolbar/menu button on an image thumbnail is activated. Keyboard
// activation also bubbles a click, so we intercept the same way the
// `e.stopPropagation()` chains do elsewhere.
function stop(e: ReactMouseEvent): void {
  e.stopPropagation()
}

// Icon-row toolbar (Download / Copy / optional Edit). Used in two
// places: (1) the lightbox bottom-center, (2) the inline overlay on
// generated-image thumbnails. `onEdit` is omitted entirely on the
// lightbox-side when no edit-capable model exists, which hides the
// Edit button rather than disabling it.
function ImageActionsToolbar({
  actions,
  onEdit,
  variant,
}: {
  actions: ImageActionsHandle
  onEdit?: () => void
  /** `'thumbnail'` shrinks the buttons for inline overlay use on the
   *  thumbnail; `'lightbox'` is the larger fullscreen variant. */
  variant: 'thumbnail' | 'lightbox'
}) {
  const { onDownload, onCopy, copied } = actions
  const iconSize = variant === 'lightbox' ? 'size-4' : 'size-3.5'
  const buttonSize = variant === 'lightbox' ? 'p-2' : 'p-1.5'
  return (
    <div
      data-testid="image-actions-toolbar"
      data-variant={variant}
      className={cn(
        'flex items-center gap-1 rounded-full text-foreground',
        variant === 'lightbox'
          ? 'bg-background/80 p-1.5 ring-1 ring-foreground/25 backdrop-blur-sm'
          : 'bg-background/70 p-1 ring-1 ring-foreground/25 backdrop-blur-sm',
      )}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={(e) => {
              stop(e)
              void onDownload()
            }}
            aria-label="Save image"
            data-testid="lightbox-download"
            className={cn(
              'rounded-full hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              buttonSize,
            )}
          >
            <Download className={iconSize} aria-hidden="true" />
          </button>
        </TooltipTrigger>
        <TooltipContent sideOffset={8}>Save</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={(e) => {
              stop(e)
              void onCopy()
            }}
            aria-label={copied ? 'Copied' : 'Copy image'}
            data-testid="lightbox-copy"
            className={cn(
              'rounded-full hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              buttonSize,
            )}
          >
            {copied ? (
              <Check className={iconSize} aria-hidden="true" />
            ) : (
              <Copy className={iconSize} aria-hidden="true" />
            )}
          </button>
        </TooltipTrigger>
        <TooltipContent sideOffset={8}>{copied ? 'Copied' : 'Copy'}</TooltipContent>
      </Tooltip>
      {onEdit ? (
        // No tooltip — the "Edit" label is already visible on the button.
        <button
          type="button"
          onClick={(e) => {
            stop(e)
            onEdit()
          }}
          aria-label="Edit image"
          data-testid="lightbox-edit"
          className={cn(
            'inline-flex items-center gap-1 rounded-full font-medium hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            variant === 'lightbox' ? 'px-3 py-1.5 text-sm' : 'px-2 py-1 text-xs',
          )}
        >
          <Wand2 className={iconSize} aria-hidden="true" />
          <span>Edit</span>
        </button>
      ) : null}
    </div>
  )
}

// Dropdown variant of the same actions, used on user-attachment
// thumbnails where Grok's parallel UX uses a "more" menu rather than
// an inline toolbar. Wraps the same `onDownload` / `onCopy` / `onEdit`
// handlers so behaviour stays identical across surfaces.
function ImageActionsMenu({
  actions,
  onEdit,
}: {
  actions: ImageActionsHandle
  onEdit?: () => void
}) {
  const { onDownload, onCopy } = actions
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          onClick={stop}
          aria-label="Image actions"
          data-testid="image-actions-menu-trigger"
          className="rounded-full bg-background/80 p-1.5 text-foreground ring-1 ring-foreground/10 backdrop-blur-sm hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <MoreHorizontal className="size-4" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sideOffset={6}
        data-testid="image-actions-menu"
        onClick={stop}
      >
        <DropdownMenuItem onSelect={() => void onDownload()}>
          <Download />
          <span>Save image</span>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void onCopy()}>
          <Copy />
          <span>Copy image</span>
        </DropdownMenuItem>
        {onEdit ? (
          <DropdownMenuItem onSelect={() => onEdit()}>
            <Wand2 />
            <span>Edit image</span>
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// Shared lightbox content — used by both variants so the in-dialog UX
// is identical regardless of whether the image was assistant-generated
// or user-attached. Centering uses viewport flex (fixed inset-0 + flex
// items-center justify-center) rather than the dialog primitive's
// translate-grid default; translate-grid math conflicts with an image's
// variable aspect ratio and produces off-center renders. tailwind-merge
// cancels the base centering classes via the overrides below (the
// responsive `sm:max-w-none` is load-bearing — without it the dialog
// clamps to 448px on sm+ viewports). `aria-describedby={undefined}` opts
// out of Radix's description requirement — the <img>'s alt attribute is
// the description for AT.
function LightboxView({
  dataUrl,
  mime,
  imageId,
  fullscreenAlt,
  fullscreenTestId,
  initialMode,
  editCapable,
  onClose,
}: {
  dataUrl: string
  mime: ImageMime
  imageId: string
  fullscreenAlt: string
  fullscreenTestId: string
  initialMode: 'view' | 'edit'
  editCapable: boolean
  onClose: () => void
}) {
  const [mode, setMode] = useState<'view' | 'edit'>(initialMode)
  const editButtonRef = useRef<HTMLButtonElement>(null)
  const actions = useImageActions({ dataUrl, mime, imageId })

  const onEnterEdit = useCallback(() => setMode('edit'), [])

  const onCancelEdit = useCallback(() => {
    setMode('view')
    // Defer focus restore so the textarea unmount doesn't race with the
    // focus call.
    requestAnimationFrame(() => editButtonRef.current?.focus())
  }, [])

  const onEditSubmitted = useCallback(() => {
    setMode('view')
    onClose()
  }, [onClose])

  return (
    <DialogContent
      showCloseButton={false}
      aria-describedby={undefined}
      data-testid={fullscreenTestId}
      onOpenAutoFocus={(e) => {
        // When opening directly into edit mode (Edit clicked from a
        // thumbnail), let the composer's `useEffect` focus the textarea
        // — Radix would otherwise focus the close button (first
        // focusable in the dialog) and race the composer's focus call.
        // In view mode we keep Radix's default so keyboard users land
        // on a focusable element.
        if (initialMode === 'edit') e.preventDefault()
      }}
      onClick={(e) => {
        // Click on the empty backdrop area (anywhere that isn't the
        // image, toolbar, composer, or close button) closes the
        // lightbox. The dialog fills the viewport so Radix's default
        // outside-content click handler can't see "outside" — handle it
        // here on the content root itself by checking the event target.
        if (e.target === e.currentTarget) onClose()
      }}
      // A lightbox should feel the same regardless of the app's theme —
      // the overlay is always dark, so the in-dialog UI (close button,
      // action toolbar, edit composer) reads better when pinned to
      // dark-mode tokens too. Scoping `dark` here makes every
      // `bg-background/*`, `text-foreground`, `ring-foreground/*`
      // descendant resolve to the dark palette without us having to
      // pin colors on every child.
      overlayClassName="bg-black/90"
      className="dark fixed inset-0 top-0 left-0 z-50 flex h-dvh w-screen max-w-none translate-x-0 translate-y-0 flex-col items-center justify-center gap-4 border-none bg-transparent p-4 text-foreground shadow-none ring-0 sm:max-w-none sm:p-8"
    >
      <DialogTitle className="sr-only">{fullscreenAlt}</DialogTitle>
      {/* No tooltip — Radix auto-focuses the close button when the
          dialog opens, which would fire a tooltip on every open. The X
          icon is self-explanatory; the `aria-label` carries the
          accessible name. */}
      <div className="absolute top-4 right-4 rounded-full bg-background/80 ring-1 ring-foreground/10 backdrop-blur-sm">
        <DialogClose
          aria-label="Close"
          data-testid="lightbox-close"
          className="rounded-full p-2 text-foreground hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="size-4" />
        </DialogClose>
      </div>
      <img
        src={dataUrl}
        alt={fullscreenAlt}
        className={cn(
          'rounded-md object-contain shadow-2xl transition-[max-height]',
          mode === 'edit'
            ? 'max-h-[calc(100%-10rem)] max-w-full'
            : 'max-h-[calc(100%-4rem)] max-w-full',
        )}
      />
      {mode === 'view' ? (
        <div data-testid="lightbox-actions">
          <ImageActionsToolbar
            actions={actions}
            onEdit={editCapable ? onEnterEdit : undefined}
            variant="lightbox"
          />
        </div>
      ) : (
        <LightboxEditComposer
          imageId={imageId}
          dataUrl={dataUrl}
          mime={mime}
          onCancel={onCancelEdit}
          onSubmitted={onEditSubmitted}
        />
      )}
    </DialogContent>
  )
}

// Re-export the ref attached to the lightbox's in-dialog Edit button so
// the toolbar variant inside the dialog can restore focus on Cancel.
// (Internal — exposed via the LightboxView body itself.)

interface ImageThumbnailProps {
  dataUrl: string
  mime: ImageMime
  imageId: string
  thumbnailAlt: string
  fullscreenAlt: string
  thumbnailTestId: string
  fullscreenTestId: string
  imageTestId: string
  /** Determines the thumbnail-overlay shape:
   *   - `'generated'` shows an inline icon toolbar at the bottom of the
   *     thumbnail (on hover / focus).
   *   - `'attached'` shows a "more" dropdown menu trigger at the
   *     top-right (on hover / focus).
   *  The lightbox UX is identical for both. */
  variant: 'generated' | 'attached'
  /** Attached images only: a fixed height, so a wide image can't stretch the
   *  turn — 180px alone, 120px beside document cards. */
  attachedSize?: 'thread' | 'mixed'
  /** False while the message it belongs to is being edited: editing the image
   *  would start a separate turn from inside the edit. */
  allowEdit?: boolean
}

function ImageThumbnailLightbox({
  dataUrl,
  mime,
  imageId,
  thumbnailAlt,
  fullscreenAlt,
  thumbnailTestId,
  fullscreenTestId,
  imageTestId,
  variant,
  attachedSize = 'thread',
  allowEdit = true,
}: ImageThumbnailProps) {
  const [open, setOpen] = useState(false)
  // Captured at open time so the LightboxView resets `mode` cleanly on
  // each re-open — changing this while closed must not leak into the
  // next open.
  const [initialMode, setInitialMode] = useState<'view' | 'edit'>('view')
  const { rows: uniqueRows, attestedRows } = useUniqueModels()
  // The SAME pool `pickEditBinding` will choose from, so the affordance cannot
  // appear for a submit that will find no candidate and silently send nothing.
  const selected = useSelectedModel()
  const editCapable = hasAnyEditCapableModel(
    editCandidatePool({ selected, rows: uniqueRows, attestedRows }),
  )
  const thumbActions = useImageActions({ dataUrl, mime, imageId })

  // Reset to view mode whenever the dialog closes so a re-open starts
  // fresh.
  useEffect(() => {
    if (!open) setInitialMode('view')
  }, [open])

  const openInView = useCallback(() => {
    setInitialMode('view')
    setOpen(true)
  }, [])

  const openInEdit = useCallback(() => {
    setInitialMode('edit')
    setOpen(true)
  }, [])

  const onClose = useCallback(() => setOpen(false), [])

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {/* Flex, not inline-block: an inline-block thumbnail sits on a text
          baseline and picks up the line's descender space below it, so an
          image read taller than a document card beside it. */}
      <div className="group/image-thumb relative flex w-fit max-w-full">
        <DialogTrigger asChild>
          <button
            type="button"
            onClick={openInView}
            className={cn(
              'inline-block max-w-full cursor-zoom-in border border-border bg-transparent p-0 transition-opacity hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              variant === 'generated' ? 'rounded-2xl' : 'rounded-xl',
            )}
            data-testid={thumbnailTestId}
          >
            <img
              src={dataUrl}
              alt={thumbnailAlt}
              data-testid={imageTestId}
              data-mime={mime}
              className={cn(
                'block max-w-full',
                variant === 'generated'
                  ? 'max-h-144 rounded-2xl object-contain'
                  : cn(
                      'w-auto rounded-xl object-cover',
                      attachedSize === 'mixed' ? 'h-30' : 'h-45',
                    ),
              )}
            />
          </button>
        </DialogTrigger>
        {variant === 'generated' ? (
          <div
            data-testid="image-thumb-overlay"
            className="pointer-events-none fade-reveal absolute inset-x-0 bottom-0 flex justify-center pb-4 group-hover/image-thumb:fade-revealed group-has-focus-visible/image-thumb:fade-revealed"
          >
            <div className="pointer-events-auto">
              <ImageActionsToolbar
                actions={thumbActions}
                onEdit={editCapable && allowEdit ? openInEdit : undefined}
                variant="thumbnail"
              />
            </div>
          </div>
        ) : (
          <div
            data-testid="image-thumb-overlay"
            className="pointer-events-none fade-reveal absolute top-2 right-2 group-hover/image-thumb:fade-revealed group-has-focus-visible/image-thumb:fade-revealed data-[open=true]:fade-revealed"
          >
            <div className="pointer-events-auto">
              <ImageActionsMenu
                actions={thumbActions}
                onEdit={editCapable && allowEdit ? openInEdit : undefined}
              />
            </div>
          </div>
        )}
      </div>
      {open ? (
        <LightboxView
          dataUrl={dataUrl}
          mime={mime}
          imageId={imageId}
          fullscreenAlt={fullscreenAlt}
          fullscreenTestId={fullscreenTestId}
          initialMode={initialMode}
          editCapable={editCapable && allowEdit}
          onClose={onClose}
        />
      ) : null}
    </Dialog>
  )
}

// Renders ImageItems on user turns. ImageItems on
// user turns are paste/upload attachments — the user-side counterpart
// of `AssistantImageThumb`. The `source !== 'generated'` guard is defensive
// (assistant-produced images live on assistant messages by construction,
// not user ones), but cheap insurance against any future code path that
// might cross the streams in dev or tests.
//
// User-attached images carry the same action set as assistant-generated
// images — only the thumbnail affordance differs (a "more" dropdown
// rather than an inline toolbar). The lightbox UX is identical.
export function UserAttachments({
  items,
  editing = false,
}: {
  items: ResponseItem[]
  /** The message is open in its inline editor. */
  editing?: boolean
}) {
  const images = items.filter(
    (it): it is ImageItem => it.type === 'image' && it.source !== 'generated',
  )
  const documents = items.filter((it): it is DocumentItem => it.type === 'document')
  if (images.length === 0 && documents.length === 0) return null
  return (
    <div
      data-testid="user-attachments"
      className="flex max-w-full flex-wrap items-end justify-end gap-1.5"
    >
      {documents.map((doc) => (
        <div
          key={doc.id}
          data-testid="user-attachment-document"
          className="flex w-65 max-w-full items-center gap-2.5 rounded-xl border border-border bg-card py-2 pr-3 pl-2 text-foreground"
        >
          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted">
            <FileText className="size-4 text-muted-foreground" aria-hidden="true" />
          </span>
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-[13px] font-medium" title={doc.name}>
              {doc.name}
            </span>
            <span className="text-xs text-muted-foreground">
              {documentTypeLabel(doc)} · {formatBytes(doc.bytes)}
            </span>
          </span>
        </div>
      ))}
      {images.map((img) => (
        <ImageThumbnailLightbox
          key={img.id}
          dataUrl={img.dataUrl}
          mime={img.mime}
          imageId={img.id}
          thumbnailAlt=""
          fullscreenAlt="Attached image"
          thumbnailTestId="user-attachment-thumb-trigger"
          fullscreenTestId="user-attachment-fullscreen"
          imageTestId="user-attachment-image"
          variant="attached"
          attachedSize={documents.length > 0 ? 'mixed' : 'thread'}
          allowEdit={!editing}
        />
      ))}
    </div>
  )
}

// Single-image thumbnail with the assistant's lightbox + actions chrome.
// Used by the unified assistant render walk to emit one image thumbnail
// at the image item's position in items[] — so an image item that arrived
// between two TextItems renders between them, not hoisted into a single
// fixed images region above all text. The wrapping `assistant-image-slot`
// div preserves the inline-block / max-width sizing that the prior
// `assistant-images` flex container gave each thumbnail; tests that read
// the `assistant-image` img by testid still find it inside this slot.
export function AssistantImageThumb({ image }: { image: ImageItem }) {
  return (
    <div data-testid="assistant-image-slot" className="flex flex-wrap gap-1.5">
      <ImageThumbnailLightbox
        dataUrl={image.dataUrl}
        mime={image.mime}
        imageId={image.id}
        thumbnailAlt="Generated image"
        fullscreenAlt="Generated image (enlarged)"
        thumbnailTestId="assistant-image-thumb-trigger"
        fullscreenTestId="assistant-image-fullscreen"
        imageTestId="assistant-image"
        variant="generated"
      />
    </div>
  )
}

// In-flight skeleton placeholder for a generating/editing image. Anchored
// at a specific position in the unified walk: either right after an
// in-progress image `zs_tool_call` strip (in-loop tool path — the
// image item will arrive in items[] in this slot and swap the loader for
// the thumbnail with no reflow), or as a sole block when the dedicated
// `/v1/images/*` route is in flight (no surrounding text, no
// `zs_tool_call` item; `expectImageOutput` drives it).
export function AssistantImagePlaceholder({
  progress,
  previewSrc,
}: {
  progress?: number
  previewSrc?: string
}) {
  const hasProgress = typeof progress === 'number' && Number.isFinite(progress)
  const pct = hasProgress ? Math.min(100, Math.max(0, Math.round(progress * 100))) : 0
  return (
    <div data-testid="assistant-image-slot" className="flex flex-wrap gap-1.5">
      <ImageGenerationLoader
        data-testid="assistant-image-placeholder"
        role="status"
        aria-label={hasProgress ? `Generating image, ${pct}%` : 'Generating image'}
        className="aspect-square w-xl max-w-full"
        progress={progress}
        previewSrc={previewSrc}
      />
    </div>
  )
}

// True iff this item is an in-loop image tool call (zs_image_generation
// or zs_image_edit). Used during the unified walk to decide whether to
// anchor a loader after its strip during streaming.
export function isImageToolCall(item: ResponseItem): boolean {
  return (
    item.type === 'zs_tool_call' &&
    (item.tool === ZS_IMAGE_GENERATION_TOOL || item.tool === ZS_IMAGE_EDIT_TOOL)
  )
}

const DOCUMENT_TYPE_LABELS: Record<DocumentItem['mime'], string> = {
  'application/pdf': 'PDF',
  'text/markdown': 'MD',
  'text/plain': 'TXT',
  'text/html': 'HTML',
  'text/csv': 'CSV',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCX',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'XLSX',
}

// The card's type in caps, from the mime the upload was accepted as rather than
// the file name, which may carry no extension or a misleading one.
function documentTypeLabel(doc: DocumentItem): string {
  return DOCUMENT_TYPE_LABELS[doc.mime] ?? 'FILE'
}
