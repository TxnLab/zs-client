import type { SVGProps } from 'react'

/**
 * X (formerly Twitter) brand glyph (lucide dropped its bird icon and has no X
 * logo). Inherits `currentColor`, so style it with Tailwind text-color
 * utilities. Sizing is handled by the parent — inside a `DropdownMenuItem` the
 * surrounding CSS auto-sizes any child `svg` to `size-4`.
 */
export function XIcon({ 'aria-hidden': ariaHidden = true, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden={ariaHidden}
      {...props}
    >
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24h-6.66l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  )
}
