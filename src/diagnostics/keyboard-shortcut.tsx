// Global keyboard shortcut that navigates to `/debug` when
// diagnostics are in the build (`diagnosticsEnabled()`) AND the user has flipped the discoverability
// toggle in Settings → Developer. The route itself is reachable
// regardless of the toggle; this shortcut is one of the discovery
// surfaces. `Cmd/Ctrl+Shift+D`.

import { useEffect } from 'react'
import { useRouter } from '@tanstack/react-router'

import { diagnosticsEnabled } from './enabled'
import { useDiagnosticsDiscoverable } from './discoverability'

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

export function DiagnosticsShortcut(): null {
  const router = useRouter()
  const discoverable = useDiagnosticsDiscoverable()
  const enabled = diagnosticsEnabled() && discoverable

  useEffect(() => {
    if (!enabled) return
    if (typeof window === 'undefined') return
    const handler = (e: KeyboardEvent) => {
      const cmdLike = IS_MAC ? e.metaKey : e.ctrlKey
      if (!cmdLike || !e.shiftKey) return
      // Use e.code so the binding survives non-US keyboard layouts.
      if (e.code !== 'KeyD') return
      e.preventDefault()
      void router.navigate({ to: '/debug' })
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [enabled, router])

  return null
}
