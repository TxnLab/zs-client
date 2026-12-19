import Avatar from 'boring-avatars'

// Curated palette tuned to read against both the light and dark sidebar
// tokens without clashing with the muted theme.
const PALETTE = ['#7C3AED', '#22D3EE', '#F59E0B', '#EF4444', '#1E293B']

// The parent <SidebarMenuButton> forces `[&_svg]:size-4` (16px) on every
// descendant SVG. The `!` prefix overrides that so the avatar can grow
// large when the sidebar is expanded and shrink back to the icon-rail
// size when collapsed.
const SIZE_CLASSES =
  '!size-9 shrink-0 transition-[width,height] duration-150 ease-out group-data-[collapsible=icon]:!size-7'

export function ProfileAvatar({
  address,
  className = SIZE_CLASSES,
}: {
  address: string | null
  /** The avatar's size, for a place other than the sidebar's profile row. */
  className?: string
}) {
  if (!address) {
    return <div aria-hidden className={`${className} rounded-full bg-muted`} />
  }

  return (
    <Avatar
      name={address}
      variant="marble"
      // Intrinsic SVG size — CSS in SIZE_CLASSES is authoritative for
      // displayed dimensions. The numeric `size` controls viewBox detail.
      size={40}
      colors={PALETTE}
      title={false}
      className={className}
    />
  )
}
