// Which mirror transports can this browser actually run?
//
// Follows the posture of `profile-locator.ts` / `device-account-probe.ts`:
// feature-detect, never UA-sniff, and distinguish "did it and found nothing"
// from "could not do it at all" so the UI can steer the user somewhere real
// instead of showing a control that silently does nothing. Feature detection
// also means a browser that ships the API later upgrades on its own.
//
// There are two transports and they are **independent, not a fallback chain**.
// The folder mirror needs the File System Access API, which is desktop-Chromium
// only — Safari, Firefox, iOS (every engine, since they all use WebKit) and
// Chrome on Android do not have it. The bucket mirror needs only `fetch`, so it
// runs everywhere. A browser that has both offers the user a choice: a folder
// their existing sync client already carries, or a bucket they control. Picking
// for them would be wrong in both directions — plenty of desktop users have no
// Dropbox, and plenty have no wish to run storage.

export type MirrorUnsupportedReason =
  /** No `showDirectoryPicker` — Safari, Firefox, and all mobile browsers. */
  | 'no-picker'
  /** Picker present but files are read-only — some embedded/WebView contexts. */
  | 'no-writable'
  /** The API is gated on a secure context; an http:// origin cannot use it. */
  | 'insecure-context'
  /** Server-side render, or a worker with no window. */
  | 'no-window'
  /** No `fetch` or no `DOMParser` — the two the bucket transport is built on. */
  | 'no-fetch'

export type MirrorCapability =
  | { supported: true }
  | { supported: false; reason: MirrorUnsupportedReason }

type PickerWindow = Window & {
  showDirectoryPicker?: (options?: {
    id?: string
    mode?: 'read' | 'readwrite'
    startIn?: string
  }) => Promise<FileSystemDirectoryHandle>
}

// The part every folder use shares: a window, a picker, a secure context.
function pickerUnavailable(): {
  supported: false
  reason: 'no-window' | 'no-picker' | 'insecure-context'
} | null {
  if (typeof window === 'undefined') return { supported: false, reason: 'no-window' }
  if (typeof (window as PickerWindow).showDirectoryPicker !== 'function') {
    // `isSecureContext` is checked second so the more specific, more
    // actionable message wins: an http:// origin is something the developer
    // can fix, while an unsupported browser is something the user must be
    // told about plainly.
    if (window.isSecureContext === false) return { supported: false, reason: 'insecure-context' }
    return { supported: false, reason: 'no-picker' }
  }
  return null
}

export function detectMirrorCapability(): MirrorCapability {
  const missing = pickerUnavailable()
  if (missing) return missing
  // A picker that can only hand back read-only handles is useless to us, and
  // this is a separate capability in the spec rather than an implied one.
  if (
    typeof FileSystemFileHandle === 'undefined' ||
    typeof FileSystemFileHandle.prototype?.createWritable !== 'function'
  ) {
    return { supported: false, reason: 'no-writable' }
  }
  return { supported: true }
}

export type ReadFolderUnsupportedReason =
  | 'no-window'
  | 'no-picker'
  | 'insecure-context'
  /** A phone or tablet: no mobile engine has the picker, and none is coming. */
  | 'handheld'

export type ReadFolderCapability =
  | { supported: true }
  | { supported: false; reason: ReadFolderUnsupportedReason }

/**
 * Can this browser hand us a folder to READ (the local-notes connector)?
 *
 * Deliberately not `detectMirrorCapability`: that one also demands
 * `createWritable`, which a read-only picker never uses, so a context that can
 * read but not write would be refused for nothing. Handhelds are refused
 * outright rather than hidden (unlike the mirror's folder lane): the caller
 * shows the reason, so "desktop only" beats a generic "unsupported browser".
 */
export function detectReadFolderCapability(): ReadFolderCapability {
  if (typeof window === 'undefined') return { supported: false, reason: 'no-window' }
  if (isHandheld()) return { supported: false, reason: 'handheld' }
  return pickerUnavailable() ?? { supported: true }
}

export function isMirrorSupported(): boolean {
  return detectMirrorCapability().supported
}

/**
 * Can this browser talk to a bucket?
 *
 * Almost always yes — `fetch` and `DOMParser` are the whole dependency list
 * (SigV4 signing rides on `@noble/hashes`, not on WebCrypto, so there is no
 * secure-context requirement to fail on). It is still a real probe rather than
 * a constant `true` so that a non-browser host — SSR, a worker without
 * `DOMParser` — is reported as unsupported instead of failing at the first
 * listing with something unreadable.
 */
export function detectBucketCapability(): MirrorCapability {
  if (typeof window === 'undefined') return { supported: false, reason: 'no-window' }
  if (typeof fetch !== 'function' || typeof DOMParser !== 'function') {
    return { supported: false, reason: 'no-fetch' }
  }
  return { supported: true }
}

export interface MirrorTransports {
  folder: MirrorCapability
  bucket: MirrorCapability
}

/**
 * Both answers at once, because the Settings surface needs both to decide what
 * to offer — and because "the mirror is unavailable" is now a conjunction. The
 * engine reports `unsupported` only when neither transport can run, which on a
 * real browser means never.
 */
export function detectMirrorTransports(): MirrorTransports {
  return { folder: detectMirrorCapability(), bucket: detectBucketCapability() }
}

/**
 * Whether the setup flow offers the folder lane at all, and how.
 *
 * `detectMirrorTransports().folder` answers "can this browser do it", which is
 * one bit short of what the lane-choice screen needs. Both of these browsers
 * report `no-picker`, and they want opposite treatment:
 *
 * - **Desktop Safari or Firefox.** The user is one browser away from the
 *   feature, so the card stays on screen carrying its reason. Removing it
 *   would silently delete an option they could actually take, and they would
 *   have no way to learn it exists.
 * - **A phone.** No mobile browser on any engine has the File System Access
 *   API, and none is going to acquire one because the user changes something.
 *   A permanently-disabled card is pure noise on the surface with the least
 *   room for it, and the honest advice there is the bucket lane plus "set it
 *   up on a computer".
 *
 * The discriminator is the platform, not the missing API, which is why this
 * cannot be derived from `MirrorCapability` alone and why it lives here beside
 * the detection rather than in the screen: it is the same class of question as
 * `detectBraveDesktop` — not "is the feature supported" but "what is worth
 * saying about it not being". Feature detection still decides `available`, so
 * a browser that ships the picker tomorrow is offered the lane on its own.
 */
export type FolderLaneState =
  | { state: 'available' }
  | { state: 'disabled'; reason: MirrorUnsupportedReason }
  | { state: 'absent' }

/**
 * Is the primary input a finger, on a device that reports itself handheld?
 *
 * `userAgentData.mobile` is a client hint the browser volunteers, not a UA
 * string being parsed — the same source `detectBraveDesktop` already trusts.
 * `pointer: coarse` covers the browsers that do not send the hint (Safari on
 * iOS, notably), and it describes the *primary* pointer, so a desktop with a
 * touchscreen attached still answers false.
 */
function isHandheld(): boolean {
  if (typeof window === 'undefined') return false
  const nav = typeof navigator === 'undefined' ? undefined : (navigator as BraveNavigator)
  if (nav?.userAgentData?.mobile === true) return true
  if (typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(pointer: coarse)').matches
}

export function detectFolderLane(): FolderLaneState {
  const cap = detectMirrorCapability()
  if (cap.supported) return { state: 'available' }
  // No window at all is a server render, where every probe above is guessing.
  // Absent is the one answer that cannot render a wrong reason at a user: the
  // lane appears on hydration if it is real, rather than a disabled card
  // explaining a limitation of Node.
  if (cap.reason === 'no-window') return { state: 'absent' }
  return isHandheld() ? { state: 'absent' } : { state: 'disabled', reason: cap.reason }
}

type BraveNavigator = Navigator & {
  brave?: { isBrave?: () => Promise<boolean> }
  userAgentData?: { mobile?: boolean }
}

/**
 * Is this desktop Brave?
 *
 * Note what this is NOT for: it never decides whether the mirror is
 * supported — `detectMirrorCapability` above stays purely feature-detected, so
 * Brave with the flag already on is simply supported and never reaches here.
 * This picks the *remedy* to offer once the feature is known to be missing,
 * and Brave's is unusually specific: it is a Chromium browser that ships the
 * File System Access API switched off (`brave://flags/#file-system-access-api`,
 * an anti-fingerprinting default). Telling that user "use a Chromium browser"
 * is both wrong and unactionable — they already are.
 *
 * `navigator.brave.isBrave()` is Brave's own vendor probe, not UA sniffing:
 * Brave deliberately reports itself as Chrome in the user-agent string
 * precisely so that sniffing fails, which is why this is the documented way to
 * ask. Absent everywhere else, so a false answer is the safe default.
 *
 * Mobile is excluded because the flag is not the problem there: Chromium on
 * Android has no File System Access API at all, so flipping it would change
 * nothing and the generic message is the honest one.
 */
export async function detectBraveDesktop(): Promise<boolean> {
  if (typeof navigator === 'undefined') return false
  if ((navigator as BraveNavigator).userAgentData?.mobile === true) return false
  return detectBrave()
}

/**
 * Is this Brave, desktop or phone? For what Shields does everywhere, such as
 * keeping third-party cookies out of Google Drive's file picker. The same
 * vendor probe as `detectBraveDesktop`, without the platform cut.
 */
export async function detectBrave(): Promise<boolean> {
  if (typeof navigator === 'undefined') return false
  const nav = navigator as BraveNavigator
  if (typeof nav.brave?.isBrave !== 'function') return false
  try {
    return await nav.brave.isBrave()
  } catch {
    // A probe that throws tells us nothing; fall back to the generic copy.
    return false
  }
}

/**
 * Open the directory picker. Must be called from inside a user gesture — the
 * browser rejects it otherwise, and there is no way to ask again without one.
 *
 * `startIn: 'documents'` is only a hint about where the dialog opens. It
 * cannot preselect a Dropbox or Drive folder: a page can neither enumerate
 * the filesystem nor read an absolute path, and `showDirectoryPicker` returns
 * a handle whose only readable identity is its leaf `name`. Recognising what
 * the user picked therefore happens *after* the fact, by probing for provider
 * markers — see provider-detect.ts.
 */
export async function pickMirrorDirectory(): Promise<FileSystemDirectoryHandle | null> {
  const cap = detectMirrorCapability()
  if (!cap.supported) return null
  return pickDirectory({ id: 'zs-mirror', mode: 'readwrite' })
}

/**
 * The picker itself, for any folder use: `id` lets the browser remember where
 * each use's dialog last opened, independently. Null when dismissed or when
 * there is no picker; callers check their own capability first.
 */
export async function pickDirectory(options: {
  id: string
  mode: 'read' | 'readwrite'
}): Promise<FileSystemDirectoryHandle | null> {
  if (typeof window === 'undefined') return null
  const win = window as PickerWindow
  if (!win.showDirectoryPicker) return null
  try {
    // Invoked as a METHOD on `window`, never as a detached function.
    // `showDirectoryPicker` is a WebIDL operation, so calling it with `this`
    // undefined — which is what `const p = window.showDirectoryPicker; p(…)`
    // does — throws `TypeError: Illegal invocation` before the dialog ever
    // opens. It typechecks and it looks equivalent, which is exactly why it
    // is worth a comment and a test.
    return await win.showDirectoryPicker({
      id: options.id,
      mode: options.mode,
      startIn: 'documents',
    })
  } catch (err) {
    // Dismissing the dialog is an AbortError and is a normal outcome, not a
    // failure worth surfacing.
    if (err instanceof DOMException && err.name === 'AbortError') return null
    throw err
  }
}
