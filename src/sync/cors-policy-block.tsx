import { useCallback, useState } from 'react'
import { Check, ChevronDown, Copy } from 'lucide-react'

import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { copyCodeBlockToClipboard } from '../chat/clipboard-text'
import { corsPolicyJson } from '../persistence/mirror/backends/s3/setup'

// The CORS rule, and the block that renders any literal the user has to
// reproduce. Lifted out of `bucket-setup-guide.tsx` — the guide it belonged to
// is being deleted, but this is the one affordance on it that the console
// checklist still needs.

/**
 * Monospace, deliberately, against this flow's usual grammar: everything in a
 * `CodeBlock` is a literal the user must reproduce exactly, and a proportional
 * font turns `l`/`1` and `0`/`O` into a guess. The rule against monospace
 * governs labels and values, which are prose.
 */
export function CodeBlock({
  text,
  label,
  heading = false,
}: {
  text: string
  /**
   * What sits opposite the copy button. A node rather than a string so a block
   * that titles its own card can put an icon beside the words.
   */
  label?: React.ReactNode
  /**
   * Render the label at card-heading weight, for a block that IS the card
   * rather than an attachment inside one.
   *
   * The row above the block exists to hold the copy button, and it holds it
   * whether or not anything is labelling it. Under a card that carried its own
   * separate heading, that left the button stranded on a line of its own
   * between the title and the code, with the block's real top edge 40px below
   * where the eye had already stopped. Giving the card's title this row rather
   * than one of its own puts the control back on the thing it controls.
   */
  heading?: boolean
}) {
  const [copied, setCopied] = useState(false)
  const onCopy = useCallback(() => {
    void copyCodeBlockToClipboard(text).then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }, [text])

  return (
    <div className={cn('flex flex-col', heading ? 'gap-2' : 'gap-1')}>
      <div className="flex items-center justify-between gap-2">
        {label ? (
          <span
            className={cn(
              heading
                ? 'flex min-w-0 items-center gap-2 text-[15px] font-semibold text-foreground'
                : 'text-[11px] text-muted-foreground',
            )}
          >
            {label}
          </span>
        ) : (
          <span />
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 shrink-0 px-2 text-[11px]"
          data-testid="sync-code-copy"
          onClick={onCopy}
        >
          {copied ? <Check /> : <Copy />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </Button>
      </div>
      {/*
        Wraps rather than scrolls. A horizontally-scrolling block clips the
        command mid-flag — `--endpoint-url https://storage.e…` — so the reader
        cannot check what they are being told to run without dragging it
        sideways. The Copy button carries the text verbatim; this is for
        reading. `break-words` rather than `break-all` so a wrap lands between
        tokens where it can.
      */}
      <pre className="overflow-x-auto rounded-[10px] border border-input bg-[color-mix(in_srgb,var(--input)_30%,transparent)] p-2.5 font-mono text-[12px] leading-[1.6] break-words whitespace-pre-wrap text-foreground">
        {text}
      </pre>
    </div>
  )
}

export function CorsPolicyBlock({ folded = false }: { folded?: boolean }) {
  const origin = typeof window === 'undefined' ? null : window.location.origin
  const [locked, setLocked] = useState(false)
  // Folded where the row already offers a simpler way to get CORS on — a
  // console preset — because a JSON block sitting open under that instruction
  // reads as the instruction: it was scanned as "copy and paste this", and the
  // one-click path above it went unseen.
  const [open, setOpen] = useState(!folded)
  const policy = corsPolicyJson(locked && origin ? [origin] : ['*'])

  if (folded && !open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-expanded={false}
        data-testid="sync-cors-disclosure"
        className="flex items-center gap-1.5 self-start text-[12.5px] text-muted-foreground transition-colors hover:text-foreground"
      >
        Or paste the rule yourself
        <ChevronDown aria-hidden className="size-3.5" />
      </button>
    )
  }

  return (
    <div className="flex flex-col gap-2" data-testid="sync-cors-policy">
      <CodeBlock label="CORS rule" text={policy} />
      <p className="text-[11.5px] leading-[1.55] text-muted-foreground">
        Allowing every origin is not a weakness here: what authorises a request is its signature,
        not where it came from, and no cookie is involved. It is also what keeps working when this
        app is served from a content-addressed host, whose address changes with each release.
        {origin ? (
          <>
            {' '}
            <button
              type="button"
              className="underline underline-offset-2 hover:text-foreground"
              data-testid="sync-cors-lock"
              onClick={() => setLocked((value) => !value)}
            >
              {locked ? 'Use any origin instead' : `Restrict it to ${origin} instead`}
            </button>
          </>
        ) : null}
      </p>
    </div>
  )
}
