import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'

import { QrCanvas } from './qr-canvas'

const toCanvas = vi.fn((..._args: unknown[]) => Promise.resolve(undefined))
vi.mock('qrcode', () => ({ default: { toCanvas: (...args: unknown[]) => toCanvas(...args) } }))

beforeEach(() => {
  toCanvas.mockReset()
  toCanvas.mockResolvedValue(undefined)
})

afterEach(cleanup)

describe('QrCanvas', () => {
  it('draws light-on-dark the way a scanner needs, in either theme', async () => {
    // The one option here that is not a preference. A scanner needs the quiet
    // zone to be the light half; a theme-following QR with an inverted quiet
    // zone is one many phone cameras will not see at all — and nothing about
    // that failure looks like a rendering bug.
    render(<QrCanvas value="hello" label="test code" />)
    await waitFor(() => expect(toCanvas).toHaveBeenCalled())
    expect(toCanvas.mock.calls[0][2]).toMatchObject({
      color: { dark: '#1a1a1a', light: '#ffffff' },
      margin: 1,
    })
  })

  it('passes the caller’s size and correction level through', async () => {
    // Both are per-payload: a long value needs a bigger symbol at a LOWER
    // correction level, since redundancy costs capacity. Defaults that
    // silently won would degrade exactly the callers that overrode them.
    render(<QrCanvas value="hello" label="test code" width={256} errorCorrectionLevel="L" />)
    await waitFor(() => expect(toCanvas).toHaveBeenCalled())
    expect(toCanvas.mock.calls[0][2]).toMatchObject({ width: 256, errorCorrectionLevel: 'L' })
  })

  it('defaults to the short-value settings', async () => {
    render(<QrCanvas value="hello" label="test code" />)
    await waitFor(() => expect(toCanvas).toHaveBeenCalled())
    expect(toCanvas.mock.calls[0][2]).toMatchObject({ width: 240, errorCorrectionLevel: 'M' })
  })

  it('encodes the value it was given', async () => {
    render(<QrCanvas value="the-payload" label="test code" />)
    await waitFor(() => expect(toCanvas).toHaveBeenCalled())
    expect(toCanvas.mock.calls[0][1]).toBe('the-payload')
  })

  it('redraws when the value changes, rather than leaving the old code up', async () => {
    // The callback ref only re-runs when its identity changes, so an empty
    // dependency list leaves the PREVIOUS payload on screen. This component is
    // also the deposit-address QR inside a dialog that stays open across an
    // asset change — where the failure is a user scanning a stale address and
    // sending funds to it.
    const { rerender } = render(<QrCanvas value="first" label="test code" />)
    await waitFor(() => expect(toCanvas).toHaveBeenCalledTimes(1))

    rerender(<QrCanvas value="second" label="test code" />)
    await waitFor(() => expect(toCanvas).toHaveBeenCalledTimes(2))
    expect(toCanvas.mock.calls[1][1]).toBe('second')
  })

  it('clears a previous failure when a later draw succeeds', async () => {
    // Otherwise one transient failure pins the error message permanently and
    // the QR never comes back, even though it is now drawable.
    toCanvas.mockRejectedValueOnce(new Error('too much data'))
    const { rerender } = render(<QrCanvas value="first" label="test code" />)
    await waitFor(() => expect(screen.getByText(/too much data/)).toBeTruthy())

    rerender(<QrCanvas value="second" label="test code" />)
    await waitFor(() => expect(screen.getByLabelText('test code')).toBeTruthy())
    expect(screen.queryByText(/too much data/)).toBeNull()
  })

  it('names the canvas by what scanning it does', async () => {
    render(<QrCanvas value="hello" label="Scan to set up syncing" />)
    await waitFor(() => expect(screen.getByLabelText('Scan to set up syncing')).toBeTruthy())
  })

  it('says so rather than rendering a blank square when it cannot draw', async () => {
    // A silently empty white card is indistinguishable from a QR the camera
    // simply is not seeing, and sends the user to debug their phone.
    toCanvas.mockRejectedValue(new Error('too much data'))
    render(<QrCanvas value="hello" label="test code" />)
    await waitFor(() => expect(screen.getByText(/too much data/)).toBeTruthy())
  })
})
