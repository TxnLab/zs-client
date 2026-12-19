// Brave hints in Settings → Connectors: one pattern for each
// row Brave gets in the way of. A muted line in the row's text column says
// what Brave blocks, a "How to…" trigger opens the steps under it on the card,
// and it starts collapsed so a Brave user who isn't connecting that row reads
// one line, not a procedure.
//
// Google Drive: Brave Shields keeps third-party cookies out of the file
// picker, a docs.google.com iframe that needs the user's Google session
// cookies; with Shields up it asks them to sign in and never hands a pick
// back. A top frame can't tell whether Shields is up for this site, so it is
// said on Brave before the Picker opens. The labels are Brave's own (Shields
// panel, 2026-10).
//
// Local folder: desktop Brave ships the File System Access API switched off,
// so a capable browser reads as unsupported and gets the fix instead.

import { Check, ChevronDown, Copy } from 'lucide-react'
import { useId, useState, type ReactNode } from 'react'

import { Button } from '@/components/ui/button'
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard'
import { cn } from '@/lib/utils'

import { BRAVE_FLAG_URL } from '../../sync/brave-flag'

export const DRIVE_BRAVE_LINE = 'Brave Shields may block Google’s file picker.'
export const FOLDER_BRAVE_LINE = 'Brave blocks folder access by default.'

/**
 * The hint's two halves: `line` goes in the row's text column (subtitle or
 * note), `steps` under the row's header, where a tall block can't push the
 * row's action off centre. Both are null unless `show`.
 */
export function useBraveHint({
  show,
  line,
  trigger,
  testId,
  steps,
}: {
  show: boolean
  line: string
  trigger: string
  /** Emits `${testId}-note` (the line) and `${testId}-steps`. */
  testId: string
  steps: ReactNode
}): { line: ReactNode; steps: ReactNode } {
  const [open, setOpen] = useState(false)
  const id = useId()
  if (!show) return { line: null, steps: null }
  return {
    line: (
      <span
        className="flex min-w-0 flex-wrap items-center gap-x-1.5"
        data-testid={`${testId}-note`}
      >
        {line}
        <button
          type="button"
          className="-mx-1 flex items-center gap-1 rounded px-1 text-foreground hover:underline"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((o) => !o)}
        >
          {trigger}
          <ChevronDown
            className={cn('size-3.5 transition-transform', open && 'rotate-180')}
            aria-hidden="true"
          />
        </button>
      </span>
    ),
    steps: open ? (
      <div
        id={id}
        className="flex flex-col gap-2 text-[12.5px] leading-[1.55] text-muted-foreground sm:pl-11"
        data-testid={`${testId}-steps`}
      >
        {steps}
      </div>
    ) : null,
  }
}

export function DriveBraveSteps() {
  return (
    <>
      <ol className="flex list-decimal flex-col gap-1 pl-4">
        <li>Open Brave Shields: the lion icon in the address bar.</li>
        <li>
          Open <span className="text-foreground">Advanced options</span> and change{' '}
          <span className="text-foreground">Block third-party cookies</span> to{' '}
          <span className="text-foreground">Allow all cookies</span>.
        </li>
        <li>Brave reloads the page. Then pick files again.</li>
      </ol>
      <p>
        Otherwise the file picker asks you to sign in a second time. This loosens Shields for this
        site only, and Google’s code loads here only for Google Drive.
      </p>
    </>
  )
}

export function FolderBraveSteps() {
  return (
    <>
      <ol className="flex list-decimal flex-col gap-1.5 pl-4">
        <li>
          Paste this into Brave’s address bar:
          <FlagField />
        </li>
        <li>
          Set <span className="text-foreground">File System Access API</span> to{' '}
          <span className="text-foreground">Enabled</span>.
        </li>
        <li>Relaunch Brave, then come back to this page.</li>
      </ol>
      <p>
        Brave keeps it off to reduce fingerprinting. Turning it on doesn’t give sites access:
        ZeroSignal can read only the folder you pick.
      </p>
    </>
  )
}

// Copy, not a link: Brave won't open its own brave:// pages from a web page.
function FlagField() {
  const { copied, copy } = useCopyToClipboard(BRAVE_FLAG_URL)
  return (
    <span className="my-1.5 flex w-fit max-w-full items-center gap-2 rounded-lg border border-border py-1 pr-1 pl-3">
      <code
        className="min-w-0 truncate font-mono text-[13px] text-foreground select-all"
        data-testid="folder-brave-flag"
      >
        {BRAVE_FLAG_URL}
      </code>
      <Button
        size="xs"
        variant="ghost"
        className="text-muted-foreground hover:text-foreground"
        onClick={() => void copy()}
        data-testid="folder-brave-flag-copy"
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </span>
  )
}
