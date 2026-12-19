/**
 * Cloudflare Turnstile widget — the onboarding proof-of-humanity challenge.
 *
 * Loads the Turnstile script on demand (no npm dependency) and renders an
 * explicit widget, surfacing the solved token via {@link onVerify}. The token
 * is single-use and short-lived; the parent passes it to the sponsor faucet
 * (`sponsor-server.ts`), which verifies it server-side before granting.
 *
 * Client-only: the script + render run inside useEffect, so SSR emits an empty
 * mount div. CSP must allow `challenges.cloudflare.com` in BOTH `script-src`
 * (the api.js) and `frame-src` (the challenge iframe) or the widget silently
 * fails and no token is ever produced.
 */
import { useEffect, useRef } from 'react'

import type { ResolvedTheme } from '@/lib/theme'

const SCRIPT_ID = 'cf-turnstile-script'
const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

interface TurnstileRenderOptions {
  sitekey: string
  callback?: (token: string) => void
  'error-callback'?: () => void
  'expired-callback'?: () => void
  theme?: 'light' | 'dark' | 'auto'
  size?: 'normal' | 'flexible' | 'compact'
}

interface TurnstileApi {
  render: (el: HTMLElement, opts: TurnstileRenderOptions) => string
  reset: (id?: string) => void
  remove: (id: string) => void
}

declare global {
  interface Window {
    turnstile?: TurnstileApi
  }
}

// Module-level single-flight so two widgets mounting in the same tick don't each
// append a duplicate <script id> (invalid HTML) or double-load the api. Reset on
// failure so a later mount can retry.
let loadPromise: Promise<TurnstileApi> | null = null

/** Load the Turnstile script once; resolve when `window.turnstile` is ready. */
function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile)
  if (loadPromise) return loadPromise
  loadPromise = new Promise<TurnstileApi>((resolve, reject) => {
    const done = () =>
      window.turnstile ? resolve(window.turnstile) : reject(new Error('turnstile unavailable'))
    const existing = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null
    const target = existing ?? document.createElement('script')
    target.addEventListener('load', done, { once: true })
    target.addEventListener('error', () => reject(new Error('turnstile script failed')), {
      once: true,
    })
    if (!existing) {
      target.id = SCRIPT_ID
      target.src = SCRIPT_SRC
      target.async = true
      target.defer = true
      document.head.appendChild(target)
    }
  })
  // Allow a fresh attempt after a failed load rather than caching the rejection.
  loadPromise.catch(() => {
    loadPromise = null
  })
  return loadPromise
}

export function TurnstileWidget({
  siteKey,
  onVerify,
  onExpire,
  onError,
  theme = 'auto',
  className,
}: {
  siteKey: string
  onVerify: (token: string) => void
  onExpire?: () => void
  onError?: () => void
  /**
   * Widget color scheme. Pass the app's resolved theme (`useResolvedTheme()`)
   * so the challenge matches the app — Turnstile's own `'auto'` follows the OS
   * `prefers-color-scheme`, which this app does not track (its `.dark` class is
   * preference-driven and defaults to dark). Captured at mount (see `themeRef`).
   */
  theme?: ResolvedTheme | 'auto'
  className?: string
}) {
  const mountRef = useRef<HTMLDivElement>(null)
  const widgetIdRef = useRef<string | null>(null)
  // Keep the latest callbacks + theme in refs so the render effect can depend
  // on `siteKey` alone — re-rendering the widget on every parent render would
  // reset the challenge and drop a solved token. Theme is therefore applied at
  // mount; a live theme flip while the widget is open won't restyle it until it
  // remounts (accepted — avoids dropping a solved token).
  const cbRef = useRef({ onVerify, onExpire, onError })
  cbRef.current = { onVerify, onExpire, onError }
  const themeRef = useRef(theme)
  themeRef.current = theme

  useEffect(() => {
    let cancelled = false
    loadTurnstile()
      .then((turnstile) => {
        if (cancelled || !mountRef.current) return
        widgetIdRef.current = turnstile.render(mountRef.current, {
          sitekey: siteKey,
          callback: (token) => cbRef.current.onVerify(token),
          'expired-callback': () => cbRef.current.onExpire?.(),
          'error-callback': () => cbRef.current.onError?.(),
          theme: themeRef.current,
          size: 'flexible',
        })
      })
      .catch(() => cbRef.current.onError?.())
    return () => {
      cancelled = true
      if (widgetIdRef.current && window.turnstile) {
        try {
          window.turnstile.remove(widgetIdRef.current)
        } catch {
          // Widget already gone (script reload / fast unmount) — nothing to clean.
        }
        widgetIdRef.current = null
      }
    }
  }, [siteKey])

  return <div ref={mountRef} className={className} />
}
