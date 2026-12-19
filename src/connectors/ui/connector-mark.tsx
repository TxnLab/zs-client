// The connector's mark, in one place so Settings, the + menu, the composer
// chips and the thread's cards can't drift apart.
//
// Vendor marks are full-colour files kept in ./marks and shown as images (an
// inline copy of the Linear icon would repeat its gradient and filter ids on
// every row). They sit only beside the vendor's name, to say which connector a
// row is about, and imply no relationship with or endorsement by the vendor.
// - Linear: linear-icon.svg from Linear-Brand-Assets.zip v3 (linear.app/brand),
//   unmodified; the brand page names the icon for chip-shaped uses.
// - Notion: notion-icon.svg, Notion's own logo SVG with a white outer stroke
//   added so the black cube reads on a dark theme, as its
//   favicon does.
// - The local folder is generic (any Markdown folder, not only Obsidian), so it
//   gets a neutral folder glyph rather than any app's logo.
// - Google Drive: google-drive-icon.png, the logo Google's Drive API branding
//   guide publishes (developers.google.com/workspace/drive/api/guides/branding,
//   gstatic productlogos/drive_2026/v2, 128px), unmodified. The guide allows
//   resizing only, and use "to indicate that a file is stored in Google Drive".

import { Folder } from 'lucide-react'

import { cn } from '@/lib/utils'

import type { ChatVendorId } from '../chat-allowlist.ts'
import driveIcon from './marks/google-drive-icon.png'
import linearIcon from './marks/linear-icon.svg'
import notionIcon from './marks/notion-icon.svg'

export type MarkedConnector = ChatVendorId

const IMAGES: Record<'linear' | 'notion' | 'drive', string> = {
  linear: linearIcon,
  notion: notionIcon,
  drive: driveIcon,
}

export function ConnectorMark({
  vendorId,
  size = 'md',
  className,
}: {
  vendorId: MarkedConnector
  /** md: Settings rows (32px). sm: menu rows, chips and thread lines (18px). */
  size?: 'sm' | 'md'
  className?: string
}) {
  const box = size === 'md' ? 'size-8' : 'size-[18px]'
  if (vendorId !== 'folder') {
    return (
      <img
        src={IMAGES[vendorId]}
        alt=""
        aria-hidden="true"
        draggable={false}
        data-mark={vendorId}
        // Linear's icon is a square tile; Notion's cube is its own shape.
        className={cn(
          'shrink-0 select-none',
          vendorId === 'linear' && 'rounded-[22%]',
          box,
          className,
        )}
      />
    )
  }
  return (
    <span
      aria-hidden="true"
      data-mark="folder"
      className={cn(
        'inline-flex shrink-0 items-center justify-center text-muted-foreground',
        box,
        className,
      )}
    >
      <Folder className={size === 'md' ? 'size-5' : 'size-3.5'} />
    </span>
  )
}
