import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'

import { AddressQrDialog } from './funding-screens'

// What a QR encodes is the one thing about it that cannot be reviewed by eye:
// a swapped or truncated prop renders a perfectly plausible square, and here
// the payload is a deposit address. Being wrong means funds sent somewhere the
// user does not control, with the scan appearing to work.
//
// The dialog draws through the shared `QrCanvas`, so what is left to get wrong
// is exactly the prop wiring — which is what this assertion pins.

const toCanvas = vi.fn((..._args: unknown[]) => Promise.resolve(undefined))
vi.mock('qrcode', () => ({ default: { toCanvas: (...args: unknown[]) => toCanvas(...args) } }))

const ADDRESS = 'ZSTESTADDRESS7777777777777777777777777777777777777777AAAA'

beforeEach(() => {
  toCanvas.mockReset()
  toCanvas.mockResolvedValue(undefined)
})

afterEach(cleanup)

describe('the deposit-address QR dialog', () => {
  it('encodes the address itself in the account dialog', async () => {
    render(<AddressQrDialog address={ADDRESS} open onOpenChange={() => {}} />)
    await waitFor(() => expect(toCanvas).toHaveBeenCalled())
    // `toBe`, not `toContain`: a truncated address passes a containment check
    // and is still an address the user does not own.
    expect(toCanvas.mock.calls[0][1]).toBe(ADDRESS)
  })
})
