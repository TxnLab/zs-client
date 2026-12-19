import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  detectBrave,
  detectBraveDesktop,
  detectBucketCapability,
  detectFolderLane,
  detectMirrorCapability,
  detectMirrorTransports,
  detectReadFolderCapability,
  isMirrorSupported,
  pickDirectory,
  pickMirrorDirectory,
} from './capability'

// jsdom has no File System Access API, so every case here installs exactly
// the globals the code probes. That is the point: this module's whole job is
// deciding what a browser can do, and the failure mode it guards against —
// calling a WebIDL method detached from `window` — typechecks perfectly and
// only breaks at runtime, in a real browser.

function stubPicker(impl: (options?: unknown) => Promise<unknown>) {
  vi.stubGlobal('window', {
    isSecureContext: true,
    showDirectoryPicker(options?: unknown) {
      // Reject a detached call the way Chrome's bindings do. `this` must be
      // the window object.
      if (this !== (globalThis as { window?: unknown }).window) {
        throw new TypeError('Illegal invocation')
      }
      return impl(options)
    },
  })
  vi.stubGlobal(
    'FileSystemFileHandle',
    class {
      createWritable() {}
    },
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('mirror/capability — detection', () => {
  it('reports no-picker where the API is absent', () => {
    vi.stubGlobal('window', { isSecureContext: true })
    expect(detectMirrorCapability()).toEqual({ supported: false, reason: 'no-picker' })
    expect(isMirrorSupported()).toBe(false)
  })

  it('reports insecure-context ahead of no-picker, since that one is fixable', () => {
    vi.stubGlobal('window', { isSecureContext: false })
    expect(detectMirrorCapability()).toEqual({ supported: false, reason: 'insecure-context' })
  })

  it('reports no-writable when handles cannot be written to', () => {
    vi.stubGlobal('window', { isSecureContext: true, showDirectoryPicker: () => {} })
    vi.stubGlobal('FileSystemFileHandle', class {})
    expect(detectMirrorCapability()).toEqual({ supported: false, reason: 'no-writable' })
  })

  it('reports supported when both pieces are present', () => {
    stubPicker(async () => ({ name: 'ZeroSignal' }))
    expect(detectMirrorCapability()).toEqual({ supported: true })
  })
})

describe('mirror/capability — the two transports are independent', () => {
  it('keeps the bucket available on a browser with no picker', () => {
    // Safari, Firefox, iOS, Chrome on Android. This is the whole reason the
    // bucket backend exists, so it must not be gated behind the folder's
    // availability — which is what the single `detectMirrorCapability` gate
    // used to do implicitly, by standing the mirror down entirely.
    vi.stubGlobal('window', { isSecureContext: true })
    const transports = detectMirrorTransports()
    expect(transports.folder.supported).toBe(false)
    expect(transports.bucket.supported).toBe(true)
  })

  it('does not require a secure context for the bucket', () => {
    // Signing rides on @noble/hashes rather than WebCrypto, so there is no
    // secure-context requirement to inherit. Reporting one would deny the
    // transport on a plain-http origin where it in fact works.
    vi.stubGlobal('window', { isSecureContext: false })
    expect(detectBucketCapability()).toEqual({ supported: true })
  })

  it('reports the bucket unsupported where DOMParser is missing', () => {
    // Not a hypothetical: listings are XML, and `DOMParser` is the only thing
    // that reads them. Without a probe this would fail at the first pass with
    // a ReferenceError instead of a status the UI can render.
    vi.stubGlobal('window', { isSecureContext: true })
    vi.stubGlobal('DOMParser', undefined)
    expect(detectBucketCapability()).toEqual({ supported: false, reason: 'no-fetch' })
  })

  it('reports the bucket unsupported where fetch is missing', () => {
    // The other half of the same condition, which the DOMParser case above
    // leaves entirely unexercised — the `typeof fetch` clause can be deleted
    // with it green.
    vi.stubGlobal('window', { isSecureContext: true })
    vi.stubGlobal('fetch', undefined)
    expect(detectBucketCapability()).toEqual({ supported: false, reason: 'no-fetch' })
  })

  it('reports both unsupported with no window at all', () => {
    vi.stubGlobal('window', undefined)
    const transports = detectMirrorTransports()
    expect(transports.folder).toEqual({ supported: false, reason: 'no-window' })
    expect(transports.bucket).toEqual({ supported: false, reason: 'no-window' })
  })
})

describe('mirror/capability — opening the picker', () => {
  it('invokes showDirectoryPicker as a METHOD on window', async () => {
    // The regression that reached a real browser: detaching the function
    // (`const p = window.showDirectoryPicker; p(…)`) leaves `this` undefined,
    // and Chrome's WebIDL binding throws `TypeError: Illegal invocation`
    // before the dialog ever opens. It typechecks and reads as equivalent,
    // so only a `this`-sensitive stub catches it.
    stubPicker(async () => ({ name: 'ZeroSignal' }))
    await expect(pickMirrorDirectory()).resolves.toEqual({ name: 'ZeroSignal' })
  })

  it('passes the options the picker needs', async () => {
    const seen: unknown[] = []
    stubPicker(async (options) => {
      seen.push(options)
      return { name: 'ZeroSignal' }
    })
    await pickMirrorDirectory()
    expect(seen[0]).toMatchObject({ mode: 'readwrite' })
  })

  it('treats a dismissed dialog as a normal outcome, not a failure', async () => {
    stubPicker(async () => {
      throw new DOMException('The user aborted a request.', 'AbortError')
    })
    await expect(pickMirrorDirectory()).resolves.toBeNull()
  })

  it('propagates a real failure so the caller can surface it', async () => {
    stubPicker(async () => {
      throw new DOMException('nope', 'SecurityError')
    })
    await expect(pickMirrorDirectory()).rejects.toThrow()
  })

  it('returns null rather than throwing on an unsupported browser', async () => {
    vi.stubGlobal('window', { isSecureContext: true })
    await expect(pickMirrorDirectory()).resolves.toBeNull()
  })
})

describe('mirror/capability — Brave', () => {
  function stubNavigator(nav: Record<string, unknown>) {
    vi.stubGlobal('navigator', nav)
  }

  it('recognises Brave through its own probe, not the user-agent string', async () => {
    // Brave reports itself as Chrome in the UA on purpose, so a UA test would
    // answer "Chrome" and send the user off to install a browser they are
    // already running.
    stubNavigator({
      userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/128.0 Safari/537.36',
      brave: { isBrave: () => Promise.resolve(true) },
    })
    await expect(detectBraveDesktop()).resolves.toBe(true)
  })

  it('says no on every other browser', async () => {
    stubNavigator({ userAgent: 'Chrome' })
    await expect(detectBraveDesktop()).resolves.toBe(false)
  })

  it('says no when the probe exists but denies it', async () => {
    stubNavigator({ brave: { isBrave: () => Promise.resolve(false) } })
    await expect(detectBraveDesktop()).resolves.toBe(false)
  })

  it('says no on Brave for Android, where no flag would help', async () => {
    // Chromium on Android has no File System Access API to enable, so the
    // flag instructions would be a dead end rather than a fix.
    stubNavigator({
      brave: { isBrave: () => Promise.resolve(true) },
      userAgentData: { mobile: true },
    })
    await expect(detectBraveDesktop()).resolves.toBe(false)
  })

  it('treats a throwing probe as unknown rather than propagating', async () => {
    stubNavigator({
      brave: {
        isBrave: () => Promise.reject(new Error('blocked')),
      },
    })
    await expect(detectBraveDesktop()).resolves.toBe(false)
  })

  // Shields keeps third-party cookies out on a phone too (the Drive Picker).
  it('detectBrave keeps Brave for Android, and says no elsewhere or on a throw', async () => {
    stubNavigator({
      brave: { isBrave: () => Promise.resolve(true) },
      userAgentData: { mobile: true },
    })
    await expect(detectBrave()).resolves.toBe(true)
    stubNavigator({ userAgent: 'Chrome' })
    await expect(detectBrave()).resolves.toBe(false)
    stubNavigator({ brave: { isBrave: () => Promise.reject(new Error('blocked')) } })
    await expect(detectBrave()).resolves.toBe(false)
  })
})

describe('mirror/capability — whether the folder lane is worth offering', () => {
  /** A browser with no picker, plus whatever platform signals the case needs. */
  function stubPlatform({
    coarsePointer = false,
    mobileHint,
  }: { coarsePointer?: boolean; mobileHint?: boolean } = {}) {
    vi.stubGlobal('window', {
      isSecureContext: true,
      matchMedia: (query: string) => ({ matches: coarsePointer && query.includes('coarse') }),
    })
    vi.stubGlobal(
      'navigator',
      mobileHint === undefined ? {} : { userAgentData: { mobile: mobileHint } },
    )
  }

  it('offers the lane wherever the picker actually exists', () => {
    stubPicker(async () => ({}))
    expect(detectFolderLane()).toEqual({ state: 'available' })
  })

  it('keeps the lane on a desktop browser that lacks it, carrying the reason', () => {
    // Safari and Firefox are one browser away from the feature. Dropping the
    // card would delete an option the user could take today, with nothing left
    // on screen to tell them it exists.
    stubPlatform()
    expect(detectFolderLane()).toEqual({ state: 'disabled', reason: 'no-picker' })
  })

  it('drops the lane entirely on a phone, where no browser has it', () => {
    // Not a browser limitation the user can act on: every mobile engine lacks
    // the API. A permanently-disabled card is noise on the narrowest surface.
    stubPlatform({ mobileHint: true })
    expect(detectFolderLane()).toEqual({ state: 'absent' })
  })

  it('reads a coarse primary pointer as handheld when the hint is absent', () => {
    // Safari on iOS sends no `userAgentData`, so the media query is the only
    // signal — and it is the one browser this case exists for.
    stubPlatform({ coarsePointer: true })
    expect(detectFolderLane()).toEqual({ state: 'absent' })
  })

  it('keeps the lane on a desktop with a touchscreen bolted on', () => {
    // `pointer: coarse` describes the PRIMARY pointer. A desktop reporting a
    // mouse is a desktop, whatever else is plugged into it.
    stubPlatform({ coarsePointer: false, mobileHint: false })
    expect(detectFolderLane()).toEqual({ state: 'disabled', reason: 'no-picker' })
  })

  it('passes an insecure context through as the reason, since that one is fixable', () => {
    vi.stubGlobal('window', { isSecureContext: false, matchMedia: () => ({ matches: false }) })
    vi.stubGlobal('navigator', {})
    expect(detectFolderLane()).toEqual({ state: 'disabled', reason: 'insecure-context' })
  })

  it('says absent rather than inventing a reason during a server render', () => {
    // Every probe is guessing with no window. A disabled card explaining a
    // limitation of Node is worse than a lane that appears on hydration.
    vi.stubGlobal('window', undefined)
    expect(detectFolderLane()).toEqual({ state: 'absent' })
  })
})

// The local-folder connector only reads, so write support is not its question.
describe('mirror/capability — a folder to read', () => {
  it('is supported with a picker even where handles cannot be written', () => {
    vi.stubGlobal('window', {
      isSecureContext: true,
      showDirectoryPicker: () => {},
      matchMedia: () => ({ matches: false }),
    })
    vi.stubGlobal('FileSystemFileHandle', class {})
    expect(detectMirrorCapability()).toEqual({ supported: false, reason: 'no-writable' })
    expect(detectReadFolderCapability()).toEqual({ supported: true })
  })

  it('reports Safari/Firefox as no-picker, an http origin as insecure-context', () => {
    vi.stubGlobal('window', { isSecureContext: true, matchMedia: () => ({ matches: false }) })
    expect(detectReadFolderCapability()).toEqual({ supported: false, reason: 'no-picker' })
    vi.stubGlobal('window', { isSecureContext: false, matchMedia: () => ({ matches: false }) })
    expect(detectReadFolderCapability()).toEqual({ supported: false, reason: 'insecure-context' })
  })

  it('refuses a handheld outright, even one that ships a picker', () => {
    vi.stubGlobal('window', {
      isSecureContext: true,
      showDirectoryPicker: () => {},
      matchMedia: () => ({ matches: false }),
    })
    vi.stubGlobal('navigator', { userAgentData: { mobile: true } })
    expect(detectReadFolderCapability()).toEqual({ supported: false, reason: 'handheld' })
    vi.stubGlobal('navigator', {})
    vi.stubGlobal('window', {
      isSecureContext: true,
      matchMedia: (q: string) => ({ matches: q.includes('coarse') }),
    })
    expect(detectReadFolderCapability()).toEqual({ supported: false, reason: 'handheld' })
  })

  it('reports no-window on the server', () => {
    vi.stubGlobal('window', undefined)
    expect(detectReadFolderCapability()).toEqual({ supported: false, reason: 'no-window' })
  })

  it('opens the picker read-only under its own id, as a method on window', async () => {
    const seen: unknown[] = []
    stubPicker(async (options) => {
      seen.push(options)
      return { name: 'Vault' }
    })
    await expect(pickDirectory({ id: 'zs-folder', mode: 'read' })).resolves.toEqual({
      name: 'Vault',
    })
    expect(seen[0]).toEqual({ id: 'zs-folder', mode: 'read', startIn: 'documents' })
  })

  it('keeps the mirror picker read-write under its own id', async () => {
    const seen: unknown[] = []
    stubPicker(async (options) => {
      seen.push(options)
      return {}
    })
    await pickMirrorDirectory()
    expect(seen[0]).toEqual({ id: 'zs-mirror', mode: 'readwrite', startIn: 'documents' })
  })
})
