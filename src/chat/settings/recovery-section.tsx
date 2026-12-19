import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Copy, Eye, EyeOff, KeyRound } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { DocsLink } from '@/components/docs-link'
import { useSession } from '../../auth/session-provider'
import { assertUserVerification } from '../../auth/webauthn'

// Settings → Recovery. Buried/opt-in export of the user's 24-word
// recovery phrase, sourced from the worker's `exportPhrase`
// (BIP-39, 64-byte pipeline). Reveal is
// gated behind explicit user action; the phrase is held in component
// state only while shown and cleared on hide / unmount.
export function RecoverySection() {
  const session = useSession()
  const [phrase, setPhrase] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const onReveal = useCallback(async () => {
    if (!session.client) return
    setLoading(true)
    setError(null)
    try {
      try {
        await assertUserVerification()
      } catch {
        setError('Verification needed to reveal your recovery phrase.')
        return
      }
      const p = await session.client.exportPhrase()
      setPhrase(p)
    } catch {
      setError('Could not export the recovery phrase. Try again.')
    } finally {
      setLoading(false)
    }
  }, [session.client])

  const onHide = useCallback(() => {
    setPhrase(null)
    setCopied(false)
    setError(null)
  }, [])

  const onCopy = useCallback(async () => {
    if (!phrase) return
    try {
      await navigator.clipboard.writeText(phrase)
      setCopied(true)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard may be unavailable (insecure context, denied
      // permission). The phrase is still on-screen for manual capture.
    }
  }, [phrase])

  // Clear the phrase from component state on unmount (modal close,
  // category switch, route change) so it doesn't linger in the React
  // tree. Avoid logging or persisting it anywhere.
  useEffect(() => {
    return () => {
      setPhrase(null)
      setCopied(false)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const words = phrase ? phrase.split(/\s+/) : null

  return (
    <section data-testid="settings-recovery-section" className="flex flex-col gap-3">
      {/* Quiet sensitive zone — a bordered grouping that states the
          mechanism plainly rather than alarming. The phrase grid and
          actions live inside it; the reveal stays gated on the passkey. */}
      <div className="flex flex-col gap-3.5 rounded-2xl border border-(--zs-line) p-[18px] shadow-[0_0_80px_-24px_var(--zs-glow-faint)]">
        <div className="flex items-center gap-2">
          <KeyRound className="size-4 shrink-0 text-(--zs-accent-soft)" aria-hidden="true" />
          <span className="text-[13.5px] font-semibold text-foreground">Recovery phrase</span>
        </div>
        <p className="max-w-[58ch] text-[12.5px] leading-[1.55] text-muted-foreground">
          Twenty-four words that restore your account — and the assets in it — if you lose your
          passkey. Anyone who has them has your account. Write them down, store them offline, and
          never type them into anything.{' '}
          <DocsLink
            topic="recovery"
            data-testid="settings-recovery-docs-link"
            className="text-(--zs-accent-soft) hover:underline"
          >
            Learn more
          </DocsLink>
        </p>

        {phrase === null ? (
          <div className="flex flex-col gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                void onReveal()
              }}
              disabled={loading || !session.client}
              data-testid="settings-recovery-reveal"
              className="self-start"
            >
              <Eye />
              <span>{loading ? 'Loading…' : 'Reveal — requires your passkey'}</span>
            </Button>
            {error ? (
              <p data-testid="settings-recovery-error" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <ol
              data-testid="settings-recovery-phrase"
              className="grid grid-cols-2 gap-x-[18px] gap-y-[9px] rounded-xl border border-(--zs-line-2) bg-muted/30 px-4 py-3.5 text-[13px] sm:grid-cols-3 md:grid-cols-4"
            >
              {words!.map((word, i) => (
                <li key={i} className="flex items-baseline gap-2 select-text">
                  <span className="min-w-[18px] shrink-0 text-right text-[11.5px] text-muted-foreground tabular-nums">
                    {i + 1}.
                  </span>
                  <span className="text-foreground">{word}</span>
                </li>
              ))}
            </ol>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  void onCopy()
                }}
                data-testid="settings-recovery-copy"
              >
                {copied ? <Check /> : <Copy />}
                <span>{copied ? 'Copied' : 'Copy phrase'}</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onHide}
                data-testid="settings-recovery-hide"
              >
                <EyeOff />
                <span>Hide</span>
              </Button>
            </div>
            <span className="text-[11.5px] text-muted-foreground">
              Held in memory only while visible. Cleared on hide.
            </span>
          </div>
        )}
      </div>
    </section>
  )
}
