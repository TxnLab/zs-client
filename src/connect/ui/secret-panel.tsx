// A grant's secret on screen, with what to do with it. The secret is in its
// caller's state only while this is up, and nothing here logs or keeps it.

import { Check, Copy } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'

import { SECRET_ENV_NAME, SECRET_WARNING } from '../agent-row-copy'

export function SecretPanel({ token, label }: { token: string; label: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    [],
  )
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(token)
    } catch {
      // No clipboard here, or permission refused. It can be selected by hand.
      return
    }
    setCopied(true)
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => setCopied(false), 1_500)
  }
  return (
    <section
      aria-label={label}
      className="border-border flex flex-col gap-3 rounded-[18px] border px-4 py-3.5"
    >
      <code
        data-testid="grant-secret"
        className="bg-muted/40 rounded-xl px-3 py-2.5 font-sans text-[13px] leading-5 break-all select-all"
      >
        {token}
      </code>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={() => void copy()}>
          {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
          <span aria-live="polite">{copied ? 'Copied' : 'Copy secret'}</span>
        </Button>
      </div>
      <p className="text-muted-foreground text-[12.5px] leading-4.5">
        Save it as the secret {SECRET_ENV_NAME} where zs-proxy runs, such as your CI job’s settings.{' '}
        {SECRET_WARNING}
      </p>
    </section>
  )
}
