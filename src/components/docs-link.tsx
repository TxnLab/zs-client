import type { AnchorHTMLAttributes } from 'react'

import { docsUrl, type DocsTopic } from '@/lib/docs'

/**
 * External link into the ZeroSignal docs site. Renders nothing while
 * DOCS_BASE_URL is unset (the docs site isn't live yet) — so link spots can
 * be placed in the UI ahead of time and appear automatically once the base
 * URL lands in src/lib/docs.ts. Styling is the caller's via className.
 */
export function DocsLink({
  topic,
  children,
  ...anchorProps
}: { topic: DocsTopic } & Omit<
  AnchorHTMLAttributes<HTMLAnchorElement>,
  'href' | 'target' | 'rel'
>) {
  const href = docsUrl(topic)
  if (href === null) return null
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" {...anchorProps}>
      {children}
    </a>
  )
}
