import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

import { BucketHandoff, HANDOFF_VISIBLE_MS, isContentAddressedOrigin } from './bucket-handoff'
import { assertUserVerification } from '../auth/webauthn'
import { exportBucketConnection } from '../persistence/mirror/engine'
import { decodeConnectionString } from '../persistence/mirror/backends/s3/connection-string'
import type { S3MirrorConfig } from '../persistence/mirror/backends/s3/client'

vi.mock('../auth/webauthn', () => ({
  assertUserVerification: vi.fn(async () => undefined),
}))

vi.mock('../persistence/mirror/engine', () => ({
  exportBucketConnection: vi.fn(),
}))

// jsdom's canvas has no 2d context, so the real qrcode throws before it can be
// asked anything. Mocked at the module rather than stubbed inside the
// component, so the assertion below is about what the component asked for.
const toCanvas = vi.fn((..._args: unknown[]) => Promise.resolve(undefined))
vi.mock('qrcode', () => ({ default: { toCanvas: (...args: unknown[]) => toCanvas(...args) } }))

const verify = vi.mocked(assertUserVerification)
const exportConnection = vi.mocked(exportBucketConnection)

const CONFIG: S3MirrorConfig = {
  endpoint: 'https://s3.filebase.io',
  region: 'auto',
  bucket: 'mine',
  prefix: '',
  accessKeyId: 'AKIAEXAMPLE',
  secretAccessKey: 'shhhh',
  forcePathStyle: true,
}

function reveal() {
  fireEvent.click(screen.getByTestId('settings-storage-bucket-handoff-reveal'))
}

// The card shows one route at a time and opens on Scan, so anything about the
// string picks its tab first. Before the reveal on purpose: the toggle is live
// while hidden, and choosing a route is not what the passkey gates.
function revealPaste() {
  fireEvent.click(screen.getByTestId('settings-storage-bucket-handoff-tab-paste'))
  reveal()
}

function shownString(): string {
  return screen.getByTestId('settings-storage-bucket-handoff-string').textContent ?? ''
}

beforeEach(() => {
  verify.mockReset()
  verify.mockResolvedValue(undefined)
  exportConnection.mockReset()
  exportConnection.mockResolvedValue({ config: CONFIG, providerId: 'filebase' })
  toCanvas.mockClear()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('BucketHandoff — the passkey gate', () => {
  it('shows nothing at all until the user asks', () => {
    render(<BucketHandoff />)
    expect(screen.queryByTestId('settings-storage-bucket-handoff-string')).toBeNull()
    expect(screen.queryByTestId('settings-storage-bucket-handoff-qr')).toBeNull()
    expect(exportConnection).not.toHaveBeenCalled()
  })

  it('does not even read the credentials when verification is refused', async () => {
    // The gate has to sit BEFORE the read, not beside it. A version that
    // fetched first and checked second would put the secret in a closure on
    // every refused attempt, and would pass a test that only looked at the
    // rendered output.
    verify.mockRejectedValue(new Error('NotAllowedError'))
    render(<BucketHandoff />)
    reveal()

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    expect(exportConnection).not.toHaveBeenCalled()
    expect(screen.queryByTestId('settings-storage-bucket-handoff-string')).toBeNull()
    // And the button lives again. A mistyped PIN or a cancelled Touch ID is
    // the ordinary case here, not the exceptional one — leaving it disabled
    // reading "Checking…" removes the ability to retry at all.
    expect(
      screen.getByTestId('settings-storage-bucket-handoff-reveal').hasAttribute('disabled'),
    ).toBe(false)
  })

  it('clears a previous failure once the reveal works', async () => {
    // Otherwise the refusal message sits underneath a credential that is now
    // on screen, saying the thing the user is looking at did not happen.
    verify.mockRejectedValueOnce(new Error('NotAllowedError'))
    render(<BucketHandoff />)
    reveal()
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())

    revealPaste()
    await waitFor(() => expect(screen.getByTestId('settings-storage-bucket-handoff-string')))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says what to do when there is no bucket left to share', async () => {
    exportConnection.mockResolvedValue(null)
    render(<BucketHandoff />)
    reveal()

    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Reconnect'))
    expect(screen.queryByTestId('settings-storage-bucket-handoff-string')).toBeNull()
    expect(
      screen.getByTestId('settings-storage-bucket-handoff-reveal').hasAttribute('disabled'),
    ).toBe(false)
  })

  it('says something when the read throws rather than resolving null', async () => {
    // A rejection is a different path from a null, and the outer catch is the
    // only thing on it. Every other test here mocks a resolve, so the whole
    // arm was unreached — and the two nearby surfaces that pin this same
    // invariant (`/sync` and the setup form) make the third look covered.
    // Unhandled, the button flickers "Checking…" and returns to rest saying
    // nothing at all.
    exportConnection.mockRejectedValue(new Error('IndexedDB is gone'))
    render(<BucketHandoff />)
    reveal()

    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Could not build'))
    expect(
      screen.getByTestId('settings-storage-bucket-handoff-reveal').hasAttribute('disabled'),
    ).toBe(false)
  })
})

describe('BucketHandoff — what it hands over', () => {
  it('produces a string that decodes back to this device’s configuration', async () => {
    render(<BucketHandoff />)
    revealPaste()

    await waitFor(() => expect(screen.getByTestId('settings-storage-bucket-handoff-string')))
    const decoded = decodeConnectionString(shownString())
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) return
    expect(decoded.config.bucket).toBe('mine')
    expect(decoded.config.secretAccessKey).toBe('shhhh')
    // The preset travels too — landing on `other` would unlock Filebase's
    // single signing region on the receiving device.
    expect(decoded.providerId).toBe('filebase')
  })

  it('encodes the deep LINK in the QR, not the bare string', async () => {
    // A QR of the bare string leaves the user copying text off a screen with
    // their thumbs, which is the friction the QR exists to remove. The camera
    // has to be handed something it will offer to open.
    render(<BucketHandoff />)
    reveal()

    await waitFor(() => expect(toCanvas).toHaveBeenCalled())
    const encoded = String(toCanvas.mock.calls[0][1])
    expect(encoded.startsWith('http')).toBe(true)
    expect(new URL(encoded).pathname).toBe('/sync')
    expect(new URL(encoded).hash).not.toBe('')
    // Read off the other tab, which is the only place the bare string renders
    // — and is the same credential, since one reveal serves both.
    fireEvent.click(screen.getByTestId('settings-storage-bucket-handoff-tab-paste'))
    expect(encoded).not.toBe(shownString())
  })

  it('asks for the symbol size and correction level a long payload needs', async () => {
    // Not cosmetic and not the component default. This is the longest thing
    // the app ever encodes, and raising correction spends capacity on
    // redundancy — pushing the symbol into a denser version that a phone
    // camera reads WORSE. Falling back to the 240px/`M` used for a 58-character
    // address would degrade exactly the one QR that cannot afford it, and
    // nothing about the failure would say so: it just would not scan.
    render(<BucketHandoff />)
    reveal()

    await waitFor(() => expect(toCanvas).toHaveBeenCalled())
    expect(toCanvas.mock.calls[0][2]).toMatchObject({ width: 256, errorCorrectionLevel: 'L' })
  })

  it('offers the string for copying when the camera is not an option', async () => {
    // The stated fallback for a device that cannot scan — a desktop second
    // browser, a phone whose camera app will not open the link.
    const writeText = vi.fn((_text: string) => Promise.resolve(undefined))
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    render(<BucketHandoff />)
    revealPaste()
    await waitFor(() => expect(screen.getByTestId('settings-storage-bucket-handoff-string')))

    fireEvent.click(screen.getByTestId('settings-storage-bucket-handoff-copy'))
    await waitFor(() => expect(writeText).toHaveBeenCalled())
    // The string, not the deep link: a paste target is the form's own field.
    expect(writeText.mock.calls[0][0]).toBe(shownString())
    await waitFor(() =>
      expect(screen.getByTestId('settings-storage-bucket-handoff-copy').textContent).toContain(
        'Copied',
      ),
    )
  })

  it('goes back to offering a copy shortly after one', async () => {
    // The label is the only feedback that the copy happened, so it has to
    // revert for a second copy to be legible as a second copy. Both edges: it
    // holds long enough to read, and it does not hold forever.
    vi.useFakeTimers()
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn((_text: string) => Promise.resolve(undefined)) },
      configurable: true,
    })
    render(<BucketHandoff />)
    revealPaste()
    await vi.waitFor(() => expect(screen.getByTestId('settings-storage-bucket-handoff-string')))

    fireEvent.click(screen.getByTestId('settings-storage-bucket-handoff-copy'))
    await vi.waitFor(() =>
      expect(screen.getByTestId('settings-storage-bucket-handoff-copy').textContent).toContain(
        'Copied',
      ),
    )

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.getByTestId('settings-storage-bucket-handoff-copy').textContent).toContain(
      'Copied',
    )
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByTestId('settings-storage-bucket-handoff-copy').textContent).toContain(
      'Copy connection string',
    )

    // A second copy inside the window restarts it rather than inheriting the
    // first one's deadline. Without the pre-arm clear, the older timer fires
    // partway through and takes the confirmation down while the copy is still
    // fresh — on the surface where "did that actually copy?" is the whole
    // question. The unmount test cannot see this: its spy is installed after
    // the copy, and only counts what unmounting clears.
    fireEvent.click(screen.getByTestId('settings-storage-bucket-handoff-copy'))
    await act(async () => {})
    act(() => {
      vi.advanceTimersByTime(1000)
    })

    // Second copy at 1000ms in. The first timer would fire 500ms from here.
    fireEvent.click(screen.getByTestId('settings-storage-bucket-handoff-copy'))
    await act(async () => {})
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.getByTestId('settings-storage-bucket-handoff-copy').textContent).toContain(
      'Copied',
    )
  })

  it('survives a clipboard that refuses', async () => {
    // Insecure context, denied permission. The string is on screen to select by
    // hand, so a rejection must not take the panel down with it.
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: vi.fn(async () => {
          throw new Error('NotAllowedError')
        }),
      },
      configurable: true,
    })

    render(<BucketHandoff />)
    revealPaste()
    await waitFor(() => expect(screen.getByTestId('settings-storage-bucket-handoff-string')))

    fireEvent.click(screen.getByTestId('settings-storage-bucket-handoff-copy'))
    await waitFor(() => expect(screen.getByTestId('settings-storage-bucket-handoff-string')))
    expect(screen.getByTestId('settings-storage-bucket-handoff-copy').textContent).toContain('Copy')
  })
})

describe('BucketHandoff — the two routes', () => {
  it('shows one route at a time, and the toggle swaps them', async () => {
    // The routes used to sit side by side, which left the panel beside the QR
    // narrower than the button in it. Only one of them can be on screen now,
    // so the toggle is the only way to reach the other — if both rendered at
    // once the card would be back to the layout this replaced.
    render(<BucketHandoff />)
    reveal()
    await waitFor(() => expect(screen.getByTestId('settings-storage-bucket-handoff-qr')))
    expect(screen.queryByTestId('settings-storage-bucket-handoff-string')).toBeNull()

    fireEvent.click(screen.getByTestId('settings-storage-bucket-handoff-tab-paste'))
    expect(screen.getByTestId('settings-storage-bucket-handoff-string')).toBeTruthy()
    expect(screen.queryByTestId('settings-storage-bucket-handoff-qr')).toBeNull()

    fireEvent.click(screen.getByTestId('settings-storage-bucket-handoff-tab-scan'))
    expect(screen.getByTestId('settings-storage-bucket-handoff-qr')).toBeTruthy()
    expect(screen.queryByTestId('settings-storage-bucket-handoff-string')).toBeNull()
  })

  it('does not spend a second passkey prompt on flipping between them', async () => {
    // One reveal gates both tabs. They are two presentations of a credential
    // already on screen, so prompting again would gate nothing — and it would
    // do it at the moment the user has just discovered their phone cannot
    // scan and is reaching for the string instead.
    render(<BucketHandoff />)
    reveal()
    await waitFor(() => expect(screen.getByTestId('settings-storage-bucket-handoff-qr')))
    expect(verify).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('settings-storage-bucket-handoff-tab-paste'))
    expect(shownString().startsWith('zsmirror1:')).toBe(true)
    expect(verify).toHaveBeenCalledTimes(1)
    expect(exportConnection).toHaveBeenCalledTimes(1)
  })

  it('lets the route be picked before the credential exists', async () => {
    // The hidden state's own copy says to switch tabs, so the toggle has to
    // work while hidden — and the reveal has to land on the tab the user
    // chose, not bounce them back to the default.
    render(<BucketHandoff />)
    fireEvent.click(screen.getByTestId('settings-storage-bucket-handoff-tab-paste'))
    expect(exportConnection).not.toHaveBeenCalled()

    reveal()
    await waitFor(() => expect(screen.getByTestId('settings-storage-bucket-handoff-string')))
    expect(screen.queryByTestId('settings-storage-bucket-handoff-qr')).toBeNull()
  })
})

describe('BucketHandoff — putting it away again', () => {
  it('clears on Hide, including the copy confirmation', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn((_text: string) => Promise.resolve(undefined)) },
      configurable: true,
    })
    render(<BucketHandoff />)
    revealPaste()
    await waitFor(() => expect(screen.getByTestId('settings-storage-bucket-handoff-string')))

    // Copy first: without it the `copied` flag is already false and the reset
    // in `hide` is unobservable. Left uncleared, the next reveal opens showing
    // a tick and "Copied" for a credential that was never put on this
    // clipboard.
    fireEvent.click(screen.getByTestId('settings-storage-bucket-handoff-copy'))
    await waitFor(() =>
      expect(screen.getByTestId('settings-storage-bucket-handoff-copy').textContent).toContain(
        'Copied',
      ),
    )

    fireEvent.click(screen.getByTestId('settings-storage-bucket-handoff-hide'))
    expect(screen.queryByTestId('settings-storage-bucket-handoff-string')).toBeNull()
    expect(screen.getByTestId('settings-storage-bucket-handoff-reveal')).toBeTruthy()

    reveal()
    await waitFor(() => expect(screen.getByTestId('settings-storage-bucket-handoff-string')))
    expect(screen.getByTestId('settings-storage-bucket-handoff-copy').textContent).toContain(
      'Copy connection string',
    )
  })

  it('hides itself again without being asked — but not before it can be used', async () => {
    // The window has two edges and both are load-bearing. Asserting only that
    // it is gone at 90s pins no lower bound at all: a hundred-millisecond
    // timer satisfies it and makes the feature unusable, since the phone has
    // not been unlocked yet. Asserting only that it survives pins no upper
    // bound, and the credential stays up on an abandoned laptop.
    vi.useFakeTimers()
    render(<BucketHandoff />)
    revealPaste()
    await vi.waitFor(() => expect(screen.getByTestId('settings-storage-bucket-handoff-string')))

    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(screen.getByTestId('settings-storage-bucket-handoff-string')).toBeTruthy()

    act(() => {
      vi.advanceTimersByTime(HANDOFF_VISIBLE_MS - 60_000)
    })
    expect(screen.queryByTestId('settings-storage-bucket-handoff-string')).toBeNull()
    // Pinned from outside, because both assertions above are written against
    // the constant and would follow it anywhere.
    expect(HANDOFF_VISIBLE_MS).toBe(90_000)
  })

  it('does not let a hidden reveal’s timer fire on the next one', async () => {
    // Hiding by hand has to cancel the timer, not just drop the reference.
    // Otherwise the second reveal inherits the FIRST one's deadline and the
    // credential vanishes mid-scan, early, with nothing to explain it.
    //
    // The window below is what makes this able to fail: 61s after the second
    // reveal is past the first timer's original 90s mark and well inside the
    // second's, so it is red exactly when the clear is missing.
    vi.useFakeTimers()
    render(<BucketHandoff />)
    revealPaste()
    await vi.waitFor(() => expect(screen.getByTestId('settings-storage-bucket-handoff-string')))

    act(() => {
      vi.advanceTimersByTime(30_000)
    })
    fireEvent.click(screen.getByTestId('settings-storage-bucket-handoff-hide'))

    reveal()
    await vi.waitFor(() => expect(screen.getByTestId('settings-storage-bucket-handoff-string')))
    act(() => {
      vi.advanceTimersByTime(61_000)
    })
    expect(screen.getByTestId('settings-storage-bucket-handoff-string')).toBeTruthy()
  })

  it('takes BOTH its timers with it when it unmounts', async () => {
    // React removes the DOM by itself, so "the credential is not in the tree"
    // is true however the cleanup is written — including not at all. What the
    // cleanup is actually for is the two pending timers.
    //
    // Both, counted. A bare `toHaveBeenCalled()` is satisfied by whichever one
    // happens to be armed, and revealing without copying arms only the hide
    // timer — so the copy timer's clear looked covered by a test that could
    // never arm it. Copy-then-navigate-away leaves `setCopied` firing on an
    // unmounted component.
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn((_text: string) => Promise.resolve(undefined)) },
      configurable: true,
    })
    const view = render(<BucketHandoff />)
    revealPaste()
    await waitFor(() => expect(screen.getByTestId('settings-storage-bucket-handoff-string')))
    fireEvent.click(screen.getByTestId('settings-storage-bucket-handoff-copy'))
    await waitFor(() =>
      expect(screen.getByTestId('settings-storage-bucket-handoff-copy').textContent).toContain(
        'Copied',
      ),
    )

    const clearSpy = vi.spyOn(globalThis, 'clearTimeout')
    // The countdown is an interval, not a timeout, so it is counted separately
    // — and it has to be counted. It is the newest of the three and the only
    // one that fires every second, so a leaked one calls `setNow` on an
    // unmounted component once a second for the rest of the page's life.
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')
    view.unmount()
    expect(clearSpy.mock.calls.filter(([id]) => id !== undefined)).toHaveLength(2)
    expect(clearIntervalSpy).toHaveBeenCalled()
    clearSpy.mockRestore()
    clearIntervalSpy.mockRestore()
  })

  it('does not arm the hide timer for a component that has already gone', async () => {
    // The passkey prompt can sit on screen for as long as the user takes.
    // Navigating away while it is up runs the cleanup FIRST, so a timer armed
    // afterwards has nothing left to clear it — and its closure holds the
    // decoded bearer credential for the full 90 seconds past unmount.
    let release!: () => void
    verify.mockImplementation(() => new Promise<void>((resolve) => (release = resolve)))
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')

    const view = render(<BucketHandoff />)
    reveal()
    await waitFor(() => expect(verify).toHaveBeenCalled())

    view.unmount()
    const armedBefore = setTimeoutSpy.mock.calls.length
    await act(async () => {
      release()
    })
    // The reveal cannot have armed anything after the teardown.
    expect(setTimeoutSpy.mock.calls.length).toBe(armedBefore)
    setTimeoutSpy.mockRestore()
  })

  it('counts down while the credential is up, and stops when it goes', async () => {
    // The countdown is the only thing on screen that says the window is
    // closing. A label frozen at 1:30 is worse than none: it reads as a
    // promise that it will stay.
    vi.useFakeTimers()
    render(<BucketHandoff />)
    revealPaste()
    await vi.waitFor(() => expect(screen.getByTestId('settings-storage-bucket-handoff-string')))
    expect(screen.getByTestId('settings-storage-bucket-handoff-countdown').textContent).toContain(
      '1:30',
    )

    act(() => {
      vi.advanceTimersByTime(26_000)
    })
    expect(screen.getByTestId('settings-storage-bucket-handoff-countdown').textContent).toContain(
      '1:04',
    )

    fireEvent.click(screen.getByTestId('settings-storage-bucket-handoff-hide'))
    expect(screen.queryByTestId('settings-storage-bucket-handoff-countdown')).toBeNull()
  })
})

describe('BucketHandoff — the origin the QR points at', () => {
  it('says nothing on an ordinary address', async () => {
    render(<BucketHandoff />)
    revealPaste()
    await waitFor(() => expect(screen.getByTestId('settings-storage-bucket-handoff-string')))
    expect(screen.queryByTestId('settings-storage-bucket-handoff-origin-caution')).toBeNull()
  })

  it('recognises both gateway shapes, not just the path one', () => {
    // The subdomain form is what public gateways redirect to, and it is the
    // one where the origin itself changes per release — so testing only the
    // path form leaves the warning missing exactly where it matters most.
    expect(isContentAddressedOrigin({ hostname: 'example.com', pathname: '/ipfs/bafy/sync' })).toBe(
      true,
    )
    expect(
      isContentAddressedOrigin({ hostname: 'bafyexample.ipfs.dweb.link', pathname: '/sync' }),
    ).toBe(true)
    expect(isContentAddressedOrigin({ hostname: 'chat.example.com', pathname: '/sync' })).toBe(
      false,
    )
    // Both anchors, with inputs that actually discriminate. The obvious
    // negative — a host merely containing "ipfs" — is rejected by the strict
    // form and the loose one alike, so it asserts nothing at all. These two do:
    // `cdn.ipfsgateway.example.com` needs the trailing dot in `/\.ipfs\./`, and
    // `/docs/ipfs/guide` needs `startsWith` rather than `includes`. Loosen
    // either and an ordinary origin collects the red passkey caution — the
    // false positive that trains the warning away.
    expect(
      isContentAddressedOrigin({ hostname: 'ipfs-status.example.com', pathname: '/sync' }),
    ).toBe(false)
    expect(
      isContentAddressedOrigin({ hostname: 'cdn.ipfsgateway.example.com', pathname: '/sync' }),
    ).toBe(false)
    expect(
      isContentAddressedOrigin({ hostname: 'chat.example.com', pathname: '/docs/ipfs/guide' }),
    ).toBe(false)
  })

  it('warns when this page is on a content-addressed address', async () => {
    // A passkey is bound to its origin, and a raw gateway address is a new
    // origin every release — so the phone would land somewhere its passkey does
    // not exist and file the bucket under an account that is not the user's.
    // Nothing about the failure would name the cause.
    window.history.replaceState(null, '', '/ipfs/bafyexample/sync')
    render(<BucketHandoff />)
    reveal()

    await waitFor(() =>
      expect(screen.getByTestId('settings-storage-bucket-handoff-origin-caution')).toBeTruthy(),
    )
    window.history.replaceState(null, '', '/')
  })
})
