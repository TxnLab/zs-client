/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PasskeyCeremonyError,
  PrfUnsupportedError,
  assertUserVerification,
  authenticate,
  authenticatorServiceUnavailableSentence,
  BROWSER_HANDOFF_LEAD,
  browserHandoffSentence,
  prfUnsupportedSentence,
  isAuthenticatorServiceUnavailable,
  passkeyFailureSteer,
  register,
  shouldSuggestBrowserHandoff,
} from './webauthn'

// The PRF guard is authoritative at the ASSERTION, not at create-time.
// register() no longer rejects: a credential whose create()-time extension
// results omit `prf.enabled`/`prf.results` may still be fully PRF-capable
// (1Password on iOS returns `{}` at create yet asserts a stable PRF output).
// So register() always resolves and reports a best-effort `prfEnabled` signal;
// the real gate is authenticate(), which throws PrfUnsupportedError when an
// assertion comes back with no PRF output. These tests pin that split contract
// at the source; the route-level UX is covered in routes/-login.test.tsx.

// Minimal PublicKeyCredential stand-in: register() only reads `rawId` and
// `getClientExtensionResults()`.
function fakeCredential(prfExtension: unknown) {
  return {
    rawId: new Uint8Array([0xab, 0x12]).buffer,
    getClientExtensionResults: () => ({ prf: prfExtension }),
  }
}

function stubCreate(credential: unknown) {
  vi.stubGlobal('navigator', {
    credentials: { create: vi.fn(async () => credential) },
  })
}

function stubGet(assertion: unknown) {
  vi.stubGlobal('navigator', {
    credentials: { get: vi.fn(async () => assertion) },
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('register() create-time PRF signal', () => {
  it('resolves with prfEnabled true when the authenticator reports enabled', async () => {
    stubCreate(fakeCredential({ enabled: true }))
    const result = await register()
    expect(result.prfEnabled).toBe(true)
    expect(result.credentialId).toBe('ab12')
  })

  it('resolves with prfEnabled true when the manager returns a create-time PRF result', async () => {
    stubCreate(fakeCredential({ results: { first: new Uint8Array(32).buffer } }))
    const result = await register()
    expect(result.prfEnabled).toBe(true)
    expect(result.credentialId).toBe('ab12')
  })

  it('resolves (does NOT throw) with prfEnabled false on empty create-time results', async () => {
    // The 1Password-on-iOS case: empty `{}` at create. register() must NOT
    // reject — the authoritative check is deferred to the assertion.
    stubCreate(fakeCredential({}))
    const result = await register()
    expect(result.prfEnabled).toBe(false)
    expect(result.credentialId).toBe('ab12')
  })

  it('resolves with prfEnabled false when the prf extension result is absent', async () => {
    stubCreate(fakeCredential(undefined))
    const result = await register()
    expect(result.prfEnabled).toBe(false)
  })
})

describe('authenticate() PRF gate', () => {
  // The assertion stand-in: authenticate() reads `rawId` and
  // `getClientExtensionResults()`.
  function fakeAssertion(prfExtension: unknown) {
    return {
      rawId: new Uint8Array([0xab, 0x12]).buffer,
      getClientExtensionResults: () => ({ prf: prfExtension }),
    }
  }

  it('resolves with prfOutput when the assertion returns PRF results', async () => {
    const first = new Uint8Array(32).fill(7).buffer
    stubGet(fakeAssertion({ results: { first } }))
    const result = await authenticate('ab12')
    expect(result.prfOutput).toEqual(new Uint8Array(32).fill(7))
    expect(result.credentialId).toBe('ab12')
  })

  it('throws PrfUnsupportedError when the assertion returns no PRF output', async () => {
    // empty-at-create-then-assertion-fails → genuinely-unsupported manager.
    stubGet(fakeAssertion({}))
    await expect(authenticate('ab12')).rejects.toBeInstanceOf(PrfUnsupportedError)
  })
})

function stubRejectingCreate(err: unknown) {
  vi.stubGlobal('navigator', {
    credentials: {
      create: vi.fn(async () => {
        throw err
      }),
    },
  })
}

function stubRejectingGet(err: unknown) {
  vi.stubGlobal('navigator', {
    credentials: {
      get: vi.fn(async () => {
        throw err
      }),
    },
  })
}

// The exact rejection Chrome for iOS produced while Safari on the same
// device succeeded — the case this attribution exists to disambiguate.
function notAllowed() {
  return new DOMException(
    'The request is not allowed by the user agent or the platform in the current context, ' +
      'possibly because the user denied permission.',
    'NotAllowedError',
  )
}

// The account-create flow runs create() then, via coldStart(), a scoped
// assert() — both under ONE try/catch in routes/login.tsx. Platform refusals
// from either arrive as the same opaque NotAllowedError, so the ceremony tag
// is the only thing that says which half died. These tests pin the tag and
// the rendered string shape (the sign-in card renders `String(err)`).
describe('ceremony attribution', () => {
  it('tags a create() rejection with [create] and keeps the platform error name', async () => {
    stubRejectingCreate(notAllowed())
    const err = await register().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PasskeyCeremonyError)
    expect((err as PasskeyCeremonyError).ceremony).toBe('create')
    // `name` is the platform's, not the class's, so the rendered line stays
    // greppable by the WebAuthn error names.
    expect(String(err)).toMatch(/^NotAllowedError: \[create\] The request is not allowed/)
    expect((err as PasskeyCeremonyError).cause).toBeInstanceOf(DOMException)
  })

  it('tags an assertion rejection with [assert]', async () => {
    stubRejectingGet(notAllowed())
    const err = await authenticate('ab12').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PasskeyCeremonyError)
    expect((err as PasskeyCeremonyError).ceremony).toBe('assert')
    expect(String(err)).toMatch(/^NotAllowedError: \[assert\] The request is not allowed/)
  })

  it('tags a bare user-verification rejection with [verify]', async () => {
    stubRejectingGet(notAllowed())
    const err = await assertUserVerification().catch((e: unknown) => e)
    expect((err as PasskeyCeremonyError).ceremony).toBe('verify')
  })

  it('leaves PrfUnsupportedError untagged so callers can still instanceof it', async () => {
    // PrfUnsupportedError is thrown downstream of the ceremony call, not by
    // it — wrapping it would break the steer in routes/login.tsx `onCreate`.
    stubGet({ rawId: new Uint8Array([0xab, 0x12]).buffer, getClientExtensionResults: () => ({}) })
    const err = await authenticate('ab12').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PrfUnsupportedError)
    expect(err).not.toBeInstanceOf(PasskeyCeremonyError)
  })

  it('issues the create() call synchronously so the click gesture survives', async () => {
    // The wrapper must not introduce an await before navigator.credentials
    // .create() — on WebKit that drops the user gesture and the ceremony is
    // refused. Assert the call is made in the same task as register().
    const create = vi.fn(async () => fakeCredential({ enabled: true }))
    vi.stubGlobal('navigator', { credentials: { create } })
    const pending = register()
    expect(create).toHaveBeenCalledTimes(1)
    await pending
  })
})

// The Android in-app-browser lockout: WebView cannot bind to Play Services'
// FIDO2 / Credential Manager, so every ceremony rejects with NotSupportedError
// before a picker is drawn — a total lockout for a passkey-only product, where
// "try again" can never work. Only the classifier's branch is testable here:
// jsdom has no platform authenticator service to fail to bind to, so the
// condition that produces this error cannot be reproduced in the suite.
describe('isAuthenticatorServiceUnavailable', () => {
  // The exact string from the beta tester's screenshot (2026-09-10).
  function notSupported() {
    return new DOMException('Error connecting to Web Authentication service.', 'NotSupportedError')
  }

  it('is true for a NotSupportedError wrapped by PasskeyCeremonyError', () => {
    expect(
      isAuthenticatorServiceUnavailable(new PasskeyCeremonyError('assert', notSupported())),
    ).toBe(true)
  })

  it('is true for the raw NotSupportedError DOMException', () => {
    expect(isAuthenticatorServiceUnavailable(notSupported())).toBe(true)
  })

  it('is false for NotAllowedError — cancel, timeout, or no credential for this RP', () => {
    expect(
      isAuthenticatorServiceUnavailable(new PasskeyCeremonyError('assert', notAllowed())),
    ).toBe(false)
    expect(isAuthenticatorServiceUnavailable(notAllowed())).toBe(false)
  })

  it('is false for a NotSupportedError that is a capability refusal, not the service failing', () => {
    // Real Chrome, real browser app: no screen lock, or a roaming key that
    // cannot hold a resident credential. Same name, different message — and
    // "open it in your browser app" would be a false steer.
    const refusal = new DOMException(
      'Resident credentials or empty allowCredentials lists are not supported on this device.',
      'NotSupportedError',
    )
    expect(isAuthenticatorServiceUnavailable(refusal)).toBe(false)
    expect(isAuthenticatorServiceUnavailable(new PasskeyCeremonyError('create', refusal))).toBe(
      false,
    )
  })

  it('is false for PrfUnsupportedError — the ceremony succeeded, the manager lacks PRF', () => {
    expect(isAuthenticatorServiceUnavailable(new PrfUnsupportedError())).toBe(false)
  })

  it('is false for a plain Error', () => {
    expect(isAuthenticatorServiceUnavailable(new Error('boom'))).toBe(false)
  })

  it('is false for null and undefined', () => {
    expect(isAuthenticatorServiceUnavailable(null)).toBe(false)
    expect(isAuthenticatorServiceUnavailable(undefined)).toBe(false)
  })

  it('classifies the rejection authenticate() actually produces, with the raw line intact', async () => {
    stubRejectingGet(notSupported())
    const err = await authenticate().catch((e: unknown) => e)
    expect(isAuthenticatorServiceUnavailable(err)).toBe(true)
    // The line the sign-in card renders beneath the hint — kept verbatim, since
    // it is what made this failure diagnosable from a phone screenshot.
    expect(String(err)).toBe(
      'NotSupportedError: [assert] Error connecting to Web Authentication service.',
    )
  })

  it('does not classify a create() refusal that is not the service failing', async () => {
    stubRejectingCreate(notAllowed())
    const err = await register().catch((e: unknown) => e)
    expect(isAuthenticatorServiceUnavailable(err)).toBe(false)
  })
})

// The iOS half. A third-party WKWebView without an associated-domains
// entitlement for our RP ID rejects create() with the SAME NotAllowedError a
// user cancel produces, so this can only name an ambiguity, never detect the
// WebView. jsdom cannot BE an entitlement-less WKWebView, so what is pinned here
// is the classification, driven by the same navigator knobs as
// is-mobile-webkit.test.
//
// The two iOS agents are the axis of the suppressor: the WebView string is a
// device capture and omits `Safari/`, real Safari carries it. Which one a case
// uses is therefore load-bearing wherever the iOS branch is under test, and
// irrelevant in the Android and PRF cases, which classify on the error alone.
// Token-level coverage lives in is-likely-standalone-browser.test.
const IOS_WEBVIEW_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_6_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/23G90 Twitter for iPhone/12.25'
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
function inIosWebView() {
  vi.stubGlobal('navigator', { userAgent: IOS_WEBVIEW_UA, maxTouchPoints: 5 })
}
function onIosHomeScreen() {
  // Our own installed web app: the agent is shaped like a WKWebView's, and
  // navigator.standalone is the only thing that says otherwise.
  vi.stubGlobal('navigator', {
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    maxTouchPoints: 5,
    standalone: true,
  })
}
function onIosSafari() {
  vi.stubGlobal('navigator', { userAgent: IPHONE_UA, maxTouchPoints: 5 })
}
function onDesktop() {
  vi.stubGlobal('navigator', { userAgent: DESKTOP_CHROME_UA, maxTouchPoints: 0 })
}

describe('shouldSuggestBrowserHandoff', () => {
  it('is true for NotAllowedError in an iOS WebView, wrapped or raw', () => {
    inIosWebView()
    expect(shouldSuggestBrowserHandoff(new PasskeyCeremonyError('create', notAllowed()))).toBe(true)
    expect(shouldSuggestBrowserHandoff(notAllowed())).toBe(true)
  })

  it('is false for the same rejection in real iOS Safari', () => {
    // The false positive this suppressor exists for: in Safari the rejection is
    // overwhelmingly a cancel, and the sentence would name a ⋮ menu that is not
    // there. The UA can only withhold — it never turns a non-NotAllowedError
    // into a steer.
    onIosSafari()
    expect(shouldSuggestBrowserHandoff(new PasskeyCeremonyError('create', notAllowed()))).toBe(
      false,
    )
    expect(shouldSuggestBrowserHandoff(notAllowed())).toBe(false)
  })

  it('is false in our own Home-Screen web app', () => {
    // The surface this matters most on is the session lock, which is the
    // primary unlock path for an installed user: dismiss Face ID and the old
    // gate told them to find a ⋮ in an app that has no browser chrome at all.
    onIosHomeScreen()
    expect(shouldSuggestBrowserHandoff(new PasskeyCeremonyError('assert', notAllowed()))).toBe(
      false,
    )
  })

  it('is false for the same error on desktop — the menu it names does not exist there', () => {
    onDesktop()
    expect(shouldSuggestBrowserHandoff(new PasskeyCeremonyError('create', notAllowed()))).toBe(
      false,
    )
  })

  it('is false for the Android service failure, which the terminal branch owns', () => {
    inIosWebView()
    const service = new DOMException(
      'Error connecting to Web Authentication service.',
      'NotSupportedError',
    )
    expect(shouldSuggestBrowserHandoff(new PasskeyCeremonyError('assert', service))).toBe(false)
  })

  it('is false for PrfUnsupportedError, a plain Error, null and undefined', () => {
    // In the WebView, where the suppressor is not withholding anything: the
    // user agent can only ever take a steer away, never turn another error into
    // one.
    inIosWebView()
    expect(shouldSuggestBrowserHandoff(new PrfUnsupportedError())).toBe(false)
    expect(shouldSuggestBrowserHandoff(new Error('boom'))).toBe(false)
    expect(shouldSuggestBrowserHandoff(null)).toBe(false)
    expect(shouldSuggestBrowserHandoff(undefined)).toBe(false)
  })
})

describe('passkeyFailureSteer', () => {
  it('replaces the title for the Android service failure', () => {
    inIosWebView()
    const service = new DOMException(
      'Error connecting to Web Authentication service.',
      'NotSupportedError',
    )
    const steer = passkeyFailureSteer(new PasskeyCeremonyError('assert', service))
    expect(steer?.title).toBe('This browser can’t reach your passkeys')
    expect(steer?.sentence).toBe(authenticatorServiceUnavailableSentence())
    // Terminal: no choice of manager rescues an authenticator the browser
    // cannot reach, so the tile tints its hairline and the move screens stop
    // offering a retry.
    expect(steer?.terminal).toBe(true)
    expect(steer?.action).toBe('copy-link')
  })

  it('keeps the title and leads with the question for an iOS-WebView NotAllowedError', () => {
    inIosWebView()
    const steer = passkeyFailureSteer(new PasskeyCeremonyError('create', notAllowed()))
    expect(steer?.title).toBeUndefined()
    expect(steer?.sentence).toBe(browserHandoffSentence())
    // Conditional by construction: a genuine cancel gets the same sentence, so
    // it leads with a question only they can answer rather than an accusation
    // — and the lead is separated out so the tile can weight it, letting a
    // canceller stop after four words.
    expect(steer?.lead).toBe(BROWSER_HANDOFF_LEAD)
    expect(steer?.lead).toMatch(/\?$/)
    expect(steer?.sentence).toMatch(/Open in browser/)
    // NOT terminal: it may really have been a cancel, and a bordered red box
    // for someone who just dismissed a sheet says "something broke" when
    // nothing did.
    expect(steer?.terminal).toBe(false)
    expect(steer?.action).toBe('copy-link')
  })

  it('names the PRF verdict, with no Copy link', () => {
    // Folded in from a branch that used to live only in login.tsx's onCreate,
    // which is why /sync, /cli, the session lock and the move screens never
    // showed it. One classifier, so a surface cannot render one branch and
    // miss another.
    onDesktop()
    const steer = passkeyFailureSteer(new PrfUnsupportedError())
    expect(steer?.title).toBe('This passkey manager isn’t supported')
    expect(steer?.sentence).toBe(prfUnsupportedSentence())
    expect(steer?.terminal).toBe(true)
    // The remedy is a different passkey manager, not this page opened
    // somewhere else, so a Copy link here would point nowhere.
    expect(steer?.action).toBeUndefined()
  })

  it('is null for a desktop cancel', () => {
    onDesktop()
    expect(passkeyFailureSteer(new PasskeyCeremonyError('assert', notAllowed()))).toBeNull()
  })

  it('is null for the same cancel in real iOS Safari', () => {
    // The suppression has to be visible at the classifier every surface calls,
    // not only at the predicate behind it: /login, the session lock, /sync,
    // /cli and the move screens read this and nothing else.
    onIosSafari()
    expect(passkeyFailureSteer(new PasskeyCeremonyError('assert', notAllowed()))).toBeNull()
  })
})

describe('PrfUnsupportedError', () => {
  it('stringifies to a one-line machine detail, not prose', () => {
    // Every surface renders String(err) as its raw diagnostic line. The prose
    // moved to passkeyFailureSteer so that line stays the thing a user can
    // read off a phone screenshot; a paragraph in a clamped mono slot is
    // neither readable nor diagnosable.
    const line = String(new PrfUnsupportedError())
    expect(line).toBe('PrfUnsupportedError: [assert] prf.results.first absent')
    expect(line).not.toContain('\n')
    // authenticate() is the only thrower, so the ceremony tag is accurate
    // even though PasskeyCeremonyError never wraps this one.
    expect(line).toContain('[assert]')
  })
})

describe('authenticatorServiceUnavailableSentence', () => {
  it('names the in-app browser as the cause and its Open in browser action as the way out', () => {
    const sentence = authenticatorServiceUnavailableSentence()
    // Definitive here (the cause is known), conditional on iOS (it is not);
    // the remedy sentence is the same on both. No browser is promised and no
    // host is named — Copy link beneath is the fallback.
    expect(sentence).toMatch(/^This page is open inside another app’s built-in browser/)
    expect(sentence).toContain('Tap its menu ⋮ and choose Open in browser.')
    expect(browserHandoffSentence()).toContain('Tap its menu ⋮ and choose Open in browser.')
    expect(sentence).not.toMatch(/try again/i)
  })

  it('keeps ⋮ as a bare character so the copy stays greppable', () => {
    // The surfaces swap it for a chip at render time. Keeping the character in
    // the string is what lets tests, screenshots and copy reviews all
    // talk about the same thing; the parens it used to wear are gone because a
    // bracketed chip inside parens reads as two nested containers.
    expect(authenticatorServiceUnavailableSentence()).toContain('⋮')
    expect(browserHandoffSentence()).toContain('⋮')
    expect(authenticatorServiceUnavailableSentence()).not.toContain('(⋮)')
    expect(browserHandoffSentence()).not.toContain('(⋮)')
  })
})

// The Connect handoff hands a key to another origin on this check, so it must
// be the session's own passkey, not any passkey this RP holds on the device.
describe('assertUserVerification scoped to a credential', () => {
  it('asks the browser for that credential only', async () => {
    stubGet({ rawId: new Uint8Array([0xab, 0x12]).buffer })
    await assertUserVerification('ab12')
    const get = (navigator.credentials.get as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
      publicKey: PublicKeyCredentialRequestOptions
    }
    expect(get.publicKey.userVerification).toBe('required')
    expect(get.publicKey.allowCredentials).toHaveLength(1)
    expect(new Uint8Array(get.publicKey.allowCredentials![0].id as ArrayBuffer)).toEqual(
      new Uint8Array([0xab, 0x12]),
    )
  })

  it('refuses an assertion from another passkey', async () => {
    stubGet({ rawId: new Uint8Array([0xcd, 0x34]).buffer })
    await expect(assertUserVerification('ab12')).rejects.toThrow(/another passkey/)
  })

  it('stays unscoped without one, as the recovery export uses it', async () => {
    stubGet({ rawId: new Uint8Array([0xcd, 0x34]).buffer })
    await expect(assertUserVerification()).resolves.toBeUndefined()
    const get = (navigator.credentials.get as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
      publicKey: PublicKeyCredentialRequestOptions
    }
    expect(get.publicKey.allowCredentials).toBeUndefined()
  })
})
