import { ExternalLink } from 'lucide-react'

import { providerById } from '../persistence/mirror/backends/s3/providers'
import type { S3FormValues } from '../persistence/mirror/backends/s3/setup'
import { consoleChecklist } from './console-checklists'
import { CorsPolicyBlock } from './cors-policy-block'
import { consoleFor } from './provider-notes'

// The repair lane's first beat: the CORS rule, alone.
//
// Setup's Console screen puts this row third, under "create a bucket" and
// "find your keys" — correct for someone starting, wrong for someone whose
// bucket has been syncing for weeks and whose rule has just been narrowed. The
// row itself is the SAME row, read from `consoleChecklist` rather than written
// twice, so a provider whose console moves its CORS tab is corrected in one
// place for both lanes.

export function CorsScreen({ draft }: { draft: S3FormValues }) {
  const provider = providerById(draft.providerId)
  const console_ = consoleFor(draft.providerId)
  const row = consoleChecklist(draft.providerId, draft.bucket).find((item) => item.id === 'cors')

  return (
    <>
      <div className="flex flex-col gap-1.5">
        <p className="text-[13px] leading-[1.55] text-muted-foreground">
          The bucket answered, and the key was accepted. What this browser cannot do is write —
          which is the CORS rule, and nothing else.
        </p>
        {/* Only once the stored connection has landed. A repair opens with no
            bucket name at all rather than with a plausible wrong one — naming
            the wrong bucket on the screen that exists to mend a specific one is
            the worst thing this line could do. */}
        {draft.bucket ? (
          <p className="font-mono text-[12px] text-muted-foreground" data-testid="sync-cors-target">
            {draft.bucket} · {provider.label}
          </p>
        ) : null}
      </div>

      <div
        className="flex flex-col gap-3 rounded-[18px] border border-border bg-card p-5"
        data-testid="sync-cors-repair"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[14px] font-medium text-foreground">{row?.text}</span>
          {console_.buckets ? (
            <a
              href={console_.buckets}
              target="_blank"
              rel="noreferrer noopener"
              data-testid="sync-cors-open"
              className="flex items-center gap-1 text-[12px] text-(--zs-accent) hover:underline"
            >
              Open {provider.label}
              <ExternalLink aria-hidden className="size-3" />
            </a>
          ) : null}
        </div>
        {row?.detail ? (
          <p className="text-[12.5px] leading-[1.55] text-muted-foreground">{row.detail}</p>
        ) : null}
        {/* Unfolded here even where setup folds it. During setup the rule is the
            fallback behind a one-click preset; on this lane the rule is the
            thing that is wrong, and the user arrived to look at it. */}
        <CorsPolicyBlock />
      </div>
    </>
  )
}
