/**
 * The guided 24-cell recovery-phrase input. Pasting 24 space-separated words
 * into any cell distributes them across the cells from that index; typing a
 * space advances focus to the next cell. The words array is owned by the route
 * so it stays the single source for the worker call — this component only
 * renders the cells, manages focus, and reports edits.
 */
import { useRef } from 'react'

import { cn } from '@/lib/utils'

export const WORD_COUNT = 24

function distribute(words: string[], from: number, tokens: string[]): string[] {
  const next = words.slice()
  tokens.forEach((word, k) => {
    if (from + k < WORD_COUNT) next[from + k] = word.toLowerCase()
  })
  return next
}

export function PhraseGrid({
  words,
  badIndex,
  disabled = false,
  onChange,
}: {
  words: string[]
  badIndex: number
  /** Freezes the cells while the phrase is being reconstructed. */
  disabled?: boolean
  onChange: (next: string[]) => void
}) {
  const gridRef = useRef<HTMLDivElement>(null)
  const filled = words.filter(Boolean).length

  const focusCell = (index: number) => {
    // Defer so the value commit lands before we move focus.
    setTimeout(() => {
      const inputs = gridRef.current?.querySelectorAll('input')
      inputs?.[Math.min(index, WORD_COUNT - 1)]?.focus()
    }, 0)
  }

  const handleChange = (index: number, raw: string) => {
    if (/\s/.test(raw)) {
      const tokens = raw.trim().split(/\s+/)
      onChange(distribute(words, index, tokens))
      focusCell(index + tokens.length)
    } else {
      const next = words.slice()
      next[index] = raw.toLowerCase()
      onChange(next)
    }
  }

  const handlePaste = (index: number, event: React.ClipboardEvent) => {
    const text = event.clipboardData.getData('text')
    if (/\s/.test(text.trim())) {
      event.preventDefault()
      const tokens = text.trim().split(/\s+/)
      onChange(distribute(words, index, tokens))
      focusCell(index + tokens.length - 1)
    }
  }

  return (
    <div className="flex flex-col gap-[18px]">
      <div
        ref={gridRef}
        data-testid="recover-phrase-input"
        className={cn(
          // Auto-fill multi-column at md+ (matches desktop in the 600px column);
          // 2-column only on phones (<md).
          'grid grid-cols-[repeat(auto-fill,minmax(132px,1fr))] gap-[9px] @max-[767px]:grid-cols-2',
          disabled && 'pointer-events-none opacity-60',
        )}
      >
        {words.map((word, i) => {
          const bad = badIndex === i
          return (
            <label
              key={i}
              className={cn(
                'flex h-[46px] items-center gap-[9px] rounded-[10px] border px-3 transition-[border-color,box-shadow] duration-150 focus-within:border-[color-mix(in_srgb,var(--zs-accent)_55%,var(--zs-line))] focus-within:shadow-[0_0_0_3px_var(--zs-glow-faint)]',
                bad
                  ? 'border-[color-mix(in_srgb,var(--destructive)_55%,var(--zs-line))]'
                  : 'border-(--zs-line)',
                word
                  ? 'bg-[color-mix(in_srgb,var(--muted)_75%,transparent)]'
                  : 'bg-[color-mix(in_srgb,var(--muted)_45%,transparent)]',
              )}
            >
              <span className="w-[18px] shrink-0 text-right font-mono text-[12px] text-muted-foreground">
                {i + 1}
              </span>
              <input
                value={word}
                spellCheck={false}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                disabled={disabled}
                aria-label={`Word ${i + 1}`}
                onChange={(e) => handleChange(i, e.target.value)}
                onPaste={(e) => handlePaste(i, e)}
                className={cn(
                  'min-w-0 flex-1 border-0 bg-transparent p-0 font-mono text-[15px] outline-none',
                  bad ? 'text-destructive' : 'text-foreground',
                )}
              />
            </label>
          )
        })}
      </div>

      {/* Fill progress bar (words / 24). */}
      <div className="h-1 overflow-hidden rounded-full bg-(--zs-line)">
        <span
          className="block h-full rounded-full bg-(--zs-accent) transition-[width] duration-300"
          style={{ width: `${(filled / WORD_COUNT) * 100}%` }}
        />
      </div>
    </div>
  )
}
