// Handing the authorization response from the popup back to the page that
// opened it.
//
// A popup, not a full-page redirect, so the PKCE verifier and the OAuth state
// never have to survive a navigation: they stay in the opener's memory and
// never touch storage at all. The cost is that the code has to cross windows.
//
// It is sent on TWO channels and the first valid arrival wins. `postMessage` to
// `window.opener` is the textbook path, but the opener reference is severed if
// any page in the popup's journey (the vendor's login, an SSO hop) sets
// `Cross-Origin-Opener-Policy: same-origin` — and once severed it stays null
// even after the popup is back on our origin. A same-origin `BroadcastChannel`
// does not depend on the opener at all. Which one delivered is recorded (the
// /dev probe shows it); the callback keeps sending on both.
//
// Neither channel is trusted on its own say-so. `postMessage` is checked for
// our origin and for the popup we opened; `BroadcastChannel` is same-origin by
// construction but reaches every tab, so a stale callback from another tab's
// flow is possible — the `state` match rejects it, as it rejects a forged one.

/** The OAuth redirect target (routes/connectors.callback.tsx). */
export const CONNECTOR_CALLBACK_PATH = '/connectors/callback'

/**
 * The redirect URI registered with every vendor. Dynamic client registration
 * sends it on each interactive connect, so changing it needs no migration: a
 * saved connection only ever refreshes, which carries no redirect URI, and a
 * reconnect registers a new client with this one.
 */
export function connectorRedirectUrl(): string {
  return typeof window === 'undefined'
    ? CONNECTOR_CALLBACK_PATH
    : `${window.location.origin}${CONNECTOR_CALLBACK_PATH}`
}

export const OAUTH_CALLBACK_CHANNEL = 'zs-connectors-oauth'
const MESSAGE_TYPE = 'zs-connectors-oauth-callback'

export interface OAuthCallbackMessage {
  type: typeof MESSAGE_TYPE
  /** The callback's raw query string: the SDK wants `code` and `iss` from it verbatim. */
  query: string
}

export type CallbackChannel = 'postMessage' | 'broadcast'

export function callbackMessage(query: string): OAuthCallbackMessage {
  return { type: MESSAGE_TYPE, query }
}

/**
 * The callback's params when the message is well-formed AND answers the flow
 * this page started; null for anything else, which the listener ignores rather
 * than fails on — a stray message must not abort a flow still in progress.
 */
export function acceptCallback(data: unknown, expectedState: string): URLSearchParams | null {
  if (!data || typeof data !== 'object') return null
  const msg = data as Partial<OAuthCallbackMessage>
  if (msg.type !== MESSAGE_TYPE || typeof msg.query !== 'string') return null
  const params = new URLSearchParams(msg.query)
  if (!expectedState || params.get('state') !== expectedState) return null
  return params
}

export function isTrustedPostMessage(
  event: Pick<MessageEvent, 'origin' | 'source'>,
  ownOrigin: string,
  popup: Window,
): boolean {
  return event.origin === ownOrigin && event.source === popup
}

export class OAuthCallbackTimeoutError extends Error {
  constructor() {
    super('No authorization response arrived — the popup was closed or the sign-in was abandoned.')
    this.name = 'OAuthCallbackTimeoutError'
  }
}

/**
 * Waits for the popup's response. Deliberately NOT tied to `popup.closed`:
 * a COOP-severed popup reads as closed while the user is still signing in, so
 * polling it would abort exactly the flows the second channel exists to save.
 * A timeout and the caller's abort signal end the wait instead.
 */
export function waitForOAuthCallback(opts: {
  popup: Window
  state: string
  signal: AbortSignal
  timeoutMs?: number
}): Promise<{ params: URLSearchParams; channel: CallbackChannel }> {
  const { popup, state, signal, timeoutMs = 5 * 60_000 } = opts
  return new Promise((resolve, reject) => {
    const channel =
      typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(OAUTH_CALLBACK_CHANNEL)
    const cleanup = () => {
      window.removeEventListener('message', onMessage)
      channel?.close()
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    const settle = (params: URLSearchParams, via: CallbackChannel) => {
      cleanup()
      resolve({ params, channel: via })
    }
    const onMessage = (event: MessageEvent) => {
      if (!isTrustedPostMessage(event, window.location.origin, popup)) return
      const params = acceptCallback(event.data, state)
      if (params) settle(params, 'postMessage')
    }
    const onAbort = () => {
      cleanup()
      reject(signal.reason instanceof Error ? signal.reason : new Error('cancelled'))
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new OAuthCallbackTimeoutError())
    }, timeoutMs)
    window.addEventListener('message', onMessage)
    if (channel) {
      channel.onmessage = (event: MessageEvent) => {
        const params = acceptCallback(event.data, state)
        if (params) settle(params, 'broadcast')
      }
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort)
  })
}

/**
 * The popup side: send the response on both channels, then close. Returns
 * whether the opener reference survived, which the page displays.
 */
export function deliverOAuthCallback(query: string): { openerPresent: boolean } {
  const msg = callbackMessage(query)
  const opener = window.opener as Window | null
  if (opener) opener.postMessage(msg, window.location.origin)
  if (typeof BroadcastChannel !== 'undefined') {
    const channel = new BroadcastChannel(OAUTH_CALLBACK_CHANNEL)
    channel.postMessage(msg)
    channel.close()
  }
  return { openerPresent: opener !== null }
}
