import { Check, Copy, ExternalLink, Terminal } from 'lucide-react'
import { useCallback, useState } from 'react'

import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { copyCodeBlockToClipboard } from '../chat/clipboard-text'
import { providerById } from '../persistence/mirror/backends/s3/providers'
import type { S3FormValues } from '../persistence/mirror/backends/s3/setup'
import {
  consoleChecklist,
  terminalChecklist,
  terminalCommand,
  terminalSummary,
  versioningNote,
  type ChecklistItem,
  type ConsoleRoute,
} from './console-checklists'
import { CodeBlock, CorsPolicyBlock } from './cors-policy-block'
import { consoleFor } from './provider-notes'

// Screen 5 — the heart of the redesign, and the one step a browser is forbidden
// from performing on the user's behalf (a `PUT` to `?cors` is a cross-origin
// request like any other, so it needs the very rule it would be installing).
//
// Two routes to the same end, swapped by a toggle rather than stacked: when the
// terminal tool runs, the CORS and versioning rows are things it does, so
// showing them alongside would have the user perform steps already performed.

export function ConsoleScreen({
  draft,
  bucketName,
  ticks,
  onToggleTick,
  route,
  onRouteChange,
}: {
  draft: S3FormValues
  bucketName: string
  ticks: ReadonlySet<string>
  onToggleTick: (id: string) => void
  /**
   * Held by the lane rather than here, because the step heading above this
   * screen is the shell's and has to say the same thing the toggle does. A
   * second consequence, and a welcome one: walking to Keys and coming back —
   * which is exactly what `Fix →` does — no longer silently returns the user
   * to the console list they had switched away from.
   */
  route: ConsoleRoute
  onRouteChange: (route: ConsoleRoute) => void
}) {
  const provider = providerById(draft.providerId)
  const console_ = consoleFor(draft.providerId)
  const items =
    route === 'console'
      ? consoleChecklist(draft.providerId, bucketName)
      : terminalChecklist(draft.providerId, bucketName)

  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="How to do these steps"
          className="flex gap-1 rounded-full bg-muted p-1"
        >
          {(['console', 'terminal'] as const).map((option) => (
            <button
              key={option}
              type="button"
              role="tab"
              aria-selected={route === option}
              data-testid={`sync-route-${option}`}
              onClick={() => onRouteChange(option)}
              className={cn(
                'rounded-full px-3.5 py-1.5 text-[13px] font-medium transition-colors',
                route === option
                  ? 'bg-background text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.08)]'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {option === 'console' ? 'In the console' : 'In a terminal'}
            </button>
          ))}
        </div>
        {console_.home ? (
          <a
            href={console_.home}
            target="_blank"
            rel="noreferrer noopener"
            data-testid="sync-console-home"
            className="flex shrink-0 items-center gap-1 text-[13px] text-(--zs-accent) hover:underline"
          >
            Open {provider.label}
            <ExternalLink aria-hidden className="size-3.5" />
          </a>
        ) : null}
      </div>

      <div
        className="flex flex-col rounded-[18px] border border-border bg-card px-5 py-0"
        data-testid="sync-checklist"
      >
        {items.map((item) => (
          <ChecklistRow
            key={item.id}
            item={item}
            checked={ticks.has(item.id)}
            onToggle={() => onToggleTick(item.id)}
          />
        ))}
      </div>

      {/* Under the list rather than in it: nothing here is an action, and the
          terminal tool sets versioning itself. */}
      {route === 'console' && versioningNote(draft.providerId) ? (
        <p
          className="text-[12.5px] leading-[1.55] text-muted-foreground"
          data-testid="sync-versioning-note"
        >
          {versioningNote(draft.providerId)}
        </p>
      ) : null}

      {route === 'terminal' ? (
        <div
          className="flex flex-col gap-3 rounded-[18px] border border-border bg-card p-5"
          data-testid="sync-terminal-card"
        >
          {/* Named, not offered: this is the command row 3 above points down
              at, and the two lines are written as a pair. It was "Or run this
              in a terminal" from when the command sat BESIDE the console
              checklist as an alternative to it — an "or" whose referent went
              away when step 5 became two lists behind a toggle, leaving the
              card offering an alternative to itself. */}
          <CodeBlock
            heading
            label={
              <>
                <Terminal aria-hidden className="size-[18px] shrink-0 text-(--zs-accent)" />
                The setup command
              </>
            }
            text={terminalCommand(draft.providerId, bucketName, draft)}
          />
          <p className="text-[13px] leading-snug text-muted-foreground">
            {terminalSummary(draft.providerId)}
          </p>
        </div>
      ) : null}
    </>
  )
}

function ChecklistRow({
  item,
  checked,
  onToggle,
}: {
  item: ChecklistItem
  checked: boolean
  onToggle: () => void
}) {
  const [copied, setCopied] = useState(false)
  const onCopy = useCallback(() => {
    if (!item.copy) return
    void copyCodeBlockToClipboard(item.copy).then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }, [item.copy])

  return (
    <div
      className="flex gap-3.5 border-b border-(--zs-line) py-3.5 last:border-b-0"
      data-testid={`sync-checklist-${item.id}`}
    >
      {/* Ticked purely for the user's own tracking. It gates nothing — a
          checklist that blocked Next would be a form asking the user to attest
          to work it cannot verify. */}
      <button
        type="button"
        role="checkbox"
        aria-checked={checked}
        aria-label={item.text}
        onClick={onToggle}
        data-testid={`sync-tick-${item.id}`}
        className={cn(
          'mt-0.5 grid size-[18px] shrink-0 place-items-center rounded-[5px] border-[1.5px] transition-colors',
          checked ? 'border-primary bg-primary text-primary-foreground' : 'border-input',
        )}
      >
        {checked ? <Check aria-hidden className="size-3 [stroke-width:3]" /> : null}
      </button>

      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-foreground">{item.text}</span>
          {item.copy ? (
            <>
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[12.5px] text-foreground">
                {item.copy}
              </code>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 rounded-full px-2 text-[11.5px]"
                data-testid={`sync-copy-${item.id}`}
                onClick={onCopy}
              >
                {copied ? <Check /> : <Copy />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </Button>
            </>
          ) : null}
          {item.open?.url ? (
            <a
              href={item.open.url}
              target="_blank"
              rel="noreferrer noopener"
              data-testid={`sync-open-${item.id}`}
              className="flex items-center gap-1 text-[12px] text-(--zs-accent) hover:underline"
            >
              {item.open.label}
              <ExternalLink aria-hidden className="size-3" />
            </a>
          ) : null}
        </div>

        {item.detail ? (
          <p className="text-[12.5px] leading-[1.55] text-muted-foreground">{item.detail}</p>
        ) : null}
        {item.code ? <CodeBlock text={item.code} /> : null}
        {item.cors ? <CorsPolicyBlock folded={item.cors === 'folded'} /> : null}
      </div>
    </div>
  )
}
