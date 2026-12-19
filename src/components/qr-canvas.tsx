import { useCallback, useEffect, useState } from 'react'
import QRCode from 'qrcode'

// One QR renderer, on a white card, for every surface that shows one.
//
// The callback ref is load-bearing and is why this is a component rather than a
// hook call at each site: the canvas is often portaled into a dialog and faded
// in, so a plain `useEffect` can fire before it is in the DOM and draw nothing.
// Attaching the draw to the ref means it runs exactly when there is a canvas.
//
// White background regardless of theme, also deliberate: a scanner needs the
// contrast to go the light-quiet-zone way round, and a dark-mode QR with an
// inverted quiet zone is one many phone cameras will not see at all.

export interface QrCanvasProps {
  /** What the code encodes. */
  value: string
  /** Accessible name — say what scanning it does, not that it is a QR code. */
  label: string
  /** Pixel width. Raise it for long payloads: more data means finer modules. */
  width?: number
  /**
   * Error-correction level. `M` suits short values; a long one (a URL carrying
   * a credential, say) needs `L`, because higher correction spends capacity on
   * redundancy and pushes the symbol into a denser version that scans worse on
   * a phone than the lower level does.
   */
  errorCorrectionLevel?: 'L' | 'M' | 'Q' | 'H'
  'data-testid'?: string
}

export function QrCanvas({
  value,
  label,
  width = 240,
  errorCorrectionLevel = 'M',
  'data-testid': testId,
}: QrCanvasProps) {
  const [error, setError] = useState<string | null>(null)

  // Clearing the error inside `draw` is not enough, and the reason is the
  // render below: while an error is showing there is no canvas, so the callback
  // ref has nothing to attach to and `draw` can never run again. One transient
  // failure would otherwise pin the message for the life of the mount, and a
  // later value that encodes perfectly well would never be drawn.
  useEffect(() => setError(null), [value, width, errorCorrectionLevel])

  const draw = useCallback(
    (canvas: HTMLCanvasElement | null) => {
      // No `setError(null)` here: while an error is showing there is no canvas
      // to attach to, so by the time this runs the effect above has already
      // cleared it. A second reset would be dead weight dressed as a defence.
      if (!canvas) return
      QRCode.toCanvas(canvas, value, {
        width,
        margin: 1,
        errorCorrectionLevel,
        color: { dark: '#1a1a1a', light: '#ffffff' },
      }).catch((err: unknown) => {
        setError(err instanceof Error ? err.message : 'QR render failed')
      })
    },
    [value, width, errorCorrectionLevel],
  )

  if (error) {
    return (
      <p className="text-xs text-destructive" data-testid={testId}>
        QR error: {error}
      </p>
    )
  }

  return (
    <div className="rounded-2xl bg-white p-4 shadow-sm">
      <canvas ref={draw} aria-label={label} className="block" data-testid={testId} />
    </div>
  )
}
