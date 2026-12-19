/**
 * WebAuthn PRF registration and authentication.
 *
 * The PRF salt is fixed so repeated authentications with the same credential
 * deterministically produce the same 32-byte PRF output. This output is used
 * by crypto.ts as IKM for HKDF to derive the AES-GCM wrap key that protects
 * the ephemeral session key at rest in IndexedDB.
 */

import { toHex, hexToBytes } from '../lib/encoding.ts'
import { isMobileWebKit } from '../lib/is-mobile-webkit.ts'
import { isLikelyStandaloneBrowser } from '../lib/is-likely-standalone-browser.ts'

import { suggestedPrfManagers } from './passkey-managers'

const PRF_SALT = new TextEncoder().encode('prf-session-key-salt-v1')

export interface RegistrationResult {
  credentialId: string
  prfEnabled: boolean
}

export interface AuthenticationResult {
  prfOutput: Uint8Array
  prfHex: string
  credentialId: string
}

/**
 * Thrown when a PRF *assertion* yields no `prf.results.first` — the only
 * reliable proof that a credential is not PRF-capable.
 *
 * The app's entire key schedule is derived from the credential's PRF output
 * (see crypto.ts), so a credential that can't produce PRF output is unusable.
 * The create-time `getClientExtensionResults().prf.enabled` flag is NOT a
 * reliable signal: 1Password on iOS returns completely empty extension results
 * (`{}`) from `create()` yet a subsequent PRF assertion against that same
 * credential returns a stable 32-byte output (w3c/webauthn#1857). So we no
 * longer reject at create-time. `register()` always resolves; the authoritative
 * gate is the PRF assertion that `coldStart()` fires immediately after every
 * `register()` (verified: every create path pairs the two). `authenticate()`
 * throws this when that assertion comes back without PRF output — at which
 * point the credential is provably unusable (e.g. Dashlane on Android, the
 * original motivating case). The orphaned passkey lives in the user's manager,
 * harmless but unusable.
 *
 * The message is a short machine detail, not prose: every failure surface
 * renders `String(err)` as its raw diagnostic line, and that line has to stay
 * the thing a user can read off a phone screenshot. The user-facing prose lives
 * on `passkeyFailureSteer()` instead, which is what puts a sentence in the
 * sentence slot rather than in the mono one. Thrown downstream of the ceremony
 * call, so PasskeyCeremonyError never wraps it and the `[assert]` tag is ours
 * to add — accurate because authenticate() is the only thrower.
 */
export class PrfUnsupportedError extends Error {
  constructor(message = '[assert] prf.results.first absent') {
    super(message)
    this.name = 'PrfUnsupportedError'
  }
}

/** Which `navigator.credentials.*` ceremony a platform rejection came from. */
export type PasskeyCeremony = 'create' | 'assert' | 'verify'

/**
 * A `navigator.credentials.*` rejection, tagged with the ceremony that
 * produced it.
 *
 * Why: the account-create flow runs TWO ceremonies back to back —
 * `register()`'s create() and then coldStart()'s scoped assert() — under a
 * single try/catch in the route (see routes/login.tsx `onCreate`). Both fail
 * with the same opaque `NotAllowedError: The request is not allowed by the
 * user agent or the platform in the current context…`, so a report of
 * "account creation fails on Chrome for iOS but works in Safari" could not
 * say which half died — and the two have completely different causes (a
 * platform refusing create() vs. an un-gestured follow-up assertion). The tag
 * makes the rendered message self-identifying.
 *
 * `name` is deliberately the *platform's* error name rather than the class
 * name, so `String(err)` — what the sign-in card renders under the failed
 * button — reads `NotAllowedError: [assert] The request is not allowed…`.
 * That keeps the message greppable by the WebAuthn error names everyone
 * already knows, and readable in a phone screenshot. The original throwable is
 * preserved untouched on `cause`.
 *
 * Only the ceremony call itself is wrapped; everything downstream of it —
 * notably PrfUnsupportedError — is left untouched so callers' `instanceof`
 * checks keep working.
 */
export class PasskeyCeremonyError extends Error {
  readonly ceremony: PasskeyCeremony

  constructor(ceremony: PasskeyCeremony, cause: unknown) {
    // Read `name`/`message` structurally rather than gating on `instanceof
    // Error`. What lands here is a DOMException, which is NOT reliably an
    // Error instance — WebIDL only made it inherit from Error in 2021, jsdom
    // still doesn't, and a cross-realm throwable never would. Going through
    // `new Error(String(cause))` on that path would fold the whole thing into
    // a message and report `name: 'Error'`, discarding the platform error
    // name — which is the single most useful field in the report.
    const thrown = cause as { name?: unknown; message?: unknown } | null | undefined
    const name = typeof thrown?.name === 'string' && thrown.name !== '' ? thrown.name : 'Error'
    const message = typeof thrown?.message === 'string' ? thrown.message : String(cause)
    super(`[${ceremony}] ${message}`, { cause })
    this.ceremony = ceremony
    this.name = name
  }
}

/**
 * True when a ceremony rejection means the browser could not reach the
 * platform authenticator service at all — it never got as far as a picker,
 * and no choice of passkey manager can rescue it. Overwhelmingly an Android
 * in-app browser (WebView); also Play Services disabled/absent, work or
 * secondary profiles, and Android < 9.
 *
 * This is classified AFTER the failure on purpose. The proactive probes —
 * `isUserVerifyingPlatformAuthenticatorAvailable()` and user-agent sniffing
 * for in-app-browser tokens — were rejected AS TRIGGERS: IUVPAA is legitimately
 * false for roaming-key and cross-device QR users, and a vendor-token list rots
 * and false-positives onto real browsers. A gate that misfires locks out a user
 * who would have got in, in front of the only entrance to the product. (A UA
 * read that can only ever WITHHOLD copy has no such failure mode and is used
 * for that below; see shouldSuggestBrowserHandoff.)
 *
 * The name alone over-matches. Chromium also answers `NotSupportedError` for
 * a device with no screen lock, a roaming key that cannot hold a resident
 * credential, or an empty allow-list on older Windows — all real browsers,
 * where "open it in your browser app" would be a false steer. The message is
 * the tell: it says the browser could not connect to the service, not that a
 * credential was refused or incapable. So both are required.
 *
 * Reads `name`/`message` structurally for the same reason PasskeyCeremonyError
 * does: what lands here is a DOMException, which is not reliably an Error
 * instance. PasskeyCeremonyError preserves the platform's `name` and only
 * prefixes the message with its ceremony tag, so this matches both the
 * wrapped and the raw form.
 */
export function isAuthenticatorServiceUnavailable(err: unknown): boolean {
  const thrown = err as { name?: unknown; message?: unknown } | null | undefined
  return (
    thrown?.name === 'NotSupportedError' &&
    typeof thrown.message === 'string' &&
    /connecting to Web Authentication service/i.test(thrown.message)
  )
}

/**
 * Title for the above. Exported so every surface that renders it — the sign-in
 * card, the session lock, /sync, /cli, the account-move screens — says the
 * same thing.
 */
export const AUTHENTICATOR_SERVICE_UNAVAILABLE_TITLE = 'This browser can’t reach your passkeys'

/**
 * Actionable steer for the above. Aligned with the iOS sentence (browserHandoffSentence)
 * so both platforms name the same one-step remedy — the host app's own
 * "Open in browser" action — and differ only in certainty: this one is
 * definitive because the cause is known. It promises no particular browser
 * (Firefox on Android rides the same Play Services path) and names no host;
 * the Copy-link button rendered beneath is the fallback for a presentation
 * with no menu.
 */
export function authenticatorServiceUnavailableSentence(): string {
  return (
    'This page is open inside another app’s built-in browser, which can’t use passkeys. ' +
    'Tap its menu ⋮ and choose Open in browser.'
  )
}

/** Title for the PRF-incapable manager. See PrfUnsupportedError. */
export const PRF_UNSUPPORTED_TITLE = 'This passkey manager isn’t supported'

/**
 * The remedy for the above, naming managers that actually support PRF on this
 * platform. Prose rather than a machine detail, so it belongs in the sentence
 * slot — PrfUnsupportedError's own message is the raw line beneath it.
 */
export function prfUnsupportedSentence(): string {
  return (
    'ZeroSignal needs the PRF extension. ' +
    `Create your passkey in ${suggestedPrfManagers()}, then try again.`
  )
}

/**
 * True when a ceremony rejection is ambiguous in a context where an in-app
 * WebView is a plausible cause: a NotAllowedError on mobile WebKit. On iOS a
 * third-party WKWebView without an associated-domains entitlement for our RP
 * ID rejects create() identically to a user cancel, so we cannot tell them
 * apart — we ask the user the one thing only they know.
 *
 * This is NOT an in-app-browser detector; it names an ambiguity. It shapes
 * copy after a failure and never gates a ceremony. `isMobileWebKit()` is a
 * platform gate (every iOS/iPadOS browser is WebKit) and includes iPadOS via
 * its maxTouchPoints recovery, which is what we want.
 *
 * `isLikelyStandaloneBrowser()` is a SUPPRESSOR, never a trigger: the error is
 * still the only thing that can produce a steer, and the UA can only withhold
 * one. It is here because the sentence names a control that does not exist in
 * Safari — a genuine canceller was being told to open a menu they do not have,
 * which is a false positive no wording fixes. Adopted on device captures,
 * narrowing an earlier ban on the `Safari/` token to exactly this direction. The ~200 ms timing heuristic
 * stays rejected outright — our own lost-gesture bugs trip it identically, see
 * crypto-preload.
 */
export function shouldSuggestBrowserHandoff(err: unknown): boolean {
  const thrown = err as { name?: unknown } | null | undefined
  return thrown?.name === 'NotAllowedError' && isMobileWebKit() && !isLikelyStandaloneBrowser()
}

/**
 * The iOS-side steer. Conditional by construction — "if no passkey prompt
 * appeared" — because a genuine cancel produces the same error, and for that
 * "try again" is the right advice. Leads with the host app's own "Open in
 * browser" action; the Copy-link button rendered beneath it is the fallback
 * for the rare presentation that offers no menu at all.
 */
export const BROWSER_HANDOFF_LEAD = 'Didn’t see a passkey prompt?'

export function browserHandoffSentence(): string {
  return (
    'This page may be open inside another app’s browser. ' +
    'Tap its menu ⋮ and choose Open in browser.'
  )
}

/** What a surface adds or changes for a ceremony rejection, if anything. */
export interface PasskeyFailureSteer {
  /** Replaces the surface's default "… Try again." label. Terminal failures only. */
  title?: string
  /** Question-first emphasis leading the sentence, so a genuine canceller can stop early. */
  lead?: string
  sentence: string
  /** Retrying as-is cannot work. Tints the tile's hairline; suppresses retry-shaped copy. */
  terminal: boolean
  action?: 'copy-link'
}

/**
 * One call per surface, so no surface can get one branch and miss another. The
 * PRF branch used to be a special case in login.tsx's onCreate, which is why
 * /sync, /cli, the session lock and the account-move screens never showed it.
 *
 * Android's classifier is checked first: it is the only branch with a truthful
 * signal, and an unreachable authenticator fails before any manager is
 * consulted, so a PRF verdict there would be wrong. The iOS branch keeps the
 * surface's label — the failure may really have been a cancel — and leads with
 * the question only the user can answer. The three cannot overlap (each keys on
 * a different error name), so the order is defensive, not load-bearing.
 */
export function passkeyFailureSteer(err: unknown): PasskeyFailureSteer | null {
  if (isAuthenticatorServiceUnavailable(err)) {
    return {
      title: AUTHENTICATOR_SERVICE_UNAVAILABLE_TITLE,
      sentence: authenticatorServiceUnavailableSentence(),
      terminal: true,
      action: 'copy-link',
    }
  }
  // No Copy link: the remedy is a different passkey manager, not this page
  // opened somewhere else.
  if (err instanceof PrfUnsupportedError) {
    return { title: PRF_UNSUPPORTED_TITLE, sentence: prfUnsupportedSentence(), terminal: true }
  }
  if (shouldSuggestBrowserHandoff(err)) {
    return {
      lead: BROWSER_HANDOFF_LEAD,
      sentence: browserHandoffSentence(),
      terminal: false,
      action: 'copy-link',
    }
  }
  return null
}

/**
 * Run one `navigator.credentials.*` call, tagging any rejection with its
 * ceremony.
 *
 * `run()` is invoked SYNCHRONOUSLY — there is no await before it — so the
 * ceremony still lands in the same task as the originating click. That is
 * load-bearing on WebKit, where an intervening await drops the user gesture;
 * this wrapper must never become the thing that breaks it.
 */
async function runCeremony<T>(ceremony: PasskeyCeremony, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    throw new PasskeyCeremonyError(ceremony, err)
  }
}

export async function register(): Promise<RegistrationResult> {
  const publicKey: PublicKeyCredentialCreationOptions = {
    challenge: crypto.getRandomValues(new Uint8Array(32)),
    rp: { name: 'ZeroSignal', id: window.location.hostname },
    user: {
      id: crypto.getRandomValues(new Uint8Array(16)),
      name: 'zerosignal',
      displayName: 'ZeroSignal',
    },
    pubKeyCredParams: [
      { alg: -7, type: 'public-key' },
      { alg: -257, type: 'public-key' },
    ],
    authenticatorSelection: {
      residentKey: 'required',
      userVerification: 'required',
    },
    // Request PRF evaluation in-band so managers that DO populate
    // create-time results can confirm capability with no extra ceremony.
    // Managers that return empty results here (e.g. 1Password on iOS) are
    // NOT rejected — the authoritative gate is the assertion in coldStart().
    extensions: {
      prf: { eval: { first: PRF_SALT } },
    },
  }
  const credential = (await runCeremony('create', () =>
    navigator.credentials.create({ publicKey }),
  )) as PublicKeyCredential | null

  if (!credential) {
    throw new Error('Registration cancelled by user')
  }

  const extensionResults = credential.getClientExtensionResults() as Record<string, unknown>
  const prf = extensionResults.prf as {
    enabled?: boolean
    results?: { first?: ArrayBuffer }
  }
  // Best-effort, create-time capability signal — true if the manager reported
  // either the `enabled` flag or a PRF result in-band. It is informational
  // only: no caller gates control flow on it. Create-time `enabled` is an
  // unreliable proxy (see PrfUnsupportedError), so we never throw here; the
  // PRF assertion in coldStart() is the authoritative gate.
  const prfEnabled = !!prf?.enabled || !!prf?.results?.first

  return {
    credentialId: toHex(new Uint8Array(credential.rawId)),
    prfEnabled,
  }
}

/**
 * Drive a WebAuthn PRF assertion.
 *
 * `allowCredentialId` (hex, as returned by `register()`) scopes the call to
 * that specific credential — required for any `authenticate()` that follows
 * a `register()` in the same flow, so the browser's picker can't resolve
 * to a different passkey for this RP and silently bind the just-built
 * IDB warm record to the wrong credential's PRF. Omitted on the sign-in
 * path ("Continue with passkey"), where discoverable-credentials picker
 * UX is the intended account-selection mechanism.
 */
export async function authenticate(allowCredentialId?: string): Promise<AuthenticationResult> {
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: crypto.getRandomValues(new Uint8Array(32)),
    rpId: window.location.hostname,
    userVerification: 'required',
    extensions: {
      prf: {
        eval: { first: PRF_SALT },
      },
    },
  }
  if (allowCredentialId) {
    publicKey.allowCredentials = [
      {
        type: 'public-key',
        id: hexToBytes(allowCredentialId) as BufferSource,
      },
    ]
  }
  const assertion = (await runCeremony('assert', () =>
    navigator.credentials.get({ publicKey }),
  )) as PublicKeyCredential | null

  if (!assertion) {
    throw new Error('Authentication cancelled by user')
  }

  const extensionResults = assertion.getClientExtensionResults() as Record<string, unknown>
  const prfResults = extensionResults.prf as {
    results?: { first: ArrayBuffer }
  }

  // An assertion that returns no PRF output is the authoritative proof that
  // this credential is not PRF-capable. This is the gate the registration path
  // relies on (coldStart() asserts right after register()), and the correct
  // signal for every other caller too — they all require PRF output. See
  // PrfUnsupportedError.
  if (!prfResults?.results?.first) {
    throw new PrfUnsupportedError()
  }

  const prfOutput = new Uint8Array(prfResults.results.first)
  return {
    prfOutput,
    prfHex: toHex(prfOutput),
    credentialId: toHex(new Uint8Array(assertion.rawId)),
  }
}

// Fresh user-verification check with NO PRF evaluation. Used to gate
// high-value, deliberate actions (recovery-phrase export, handing an app its
// Connect key) behind an explicit biometric/PIN ceremony. Resolves on a valid
// UV assertion; throws on cancel/failure.
//
// Unscoped, any passkey for this RP passes, including another ZeroSignal
// profile's on the same device. `allowCredentialId` (hex) narrows it to the
// session's own credential, and the returned id is checked too, since the
// browser's honouring of allowCredentials is the authenticator's word.
export async function assertUserVerification(allowCredentialId?: string): Promise<void> {
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: crypto.getRandomValues(new Uint8Array(32)),
    rpId: window.location.hostname,
    userVerification: 'required',
  }
  if (allowCredentialId) {
    publicKey.allowCredentials = [
      { type: 'public-key', id: hexToBytes(allowCredentialId) as BufferSource },
    ]
  }
  const assertion = (await runCeremony('verify', () =>
    navigator.credentials.get({ publicKey }),
  )) as PublicKeyCredential | null
  if (!assertion) throw new Error('User verification cancelled')
  if (allowCredentialId && toHex(new Uint8Array(assertion.rawId)) !== allowCredentialId) {
    throw new Error('User verification answered by another passkey')
  }
}
