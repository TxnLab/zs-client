// A Drive access token from Google Identity Services' token model.
//
// No refresh token exists in this model: a token lasts about an hour, and a
// new one comes only from `requestAccessToken`, which opens a popup and so
// needs a user gesture every time, even after consent (Google's docs; with a
// live Google session and consent already given, the popup flashes and closes
// itself). So the caller must reach `requestToken` synchronously inside a
// click once GIS is loaded; after an await, the browser may block the popup.
//
// One request at a time: a second click while a popup is open joins it rather
// than opening another.

import type { GoogleOAuth2, GoogleTokenResponse } from './google-loader.ts'

export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file'

export type TokenFailure = 'popup-blocked' | 'closed' | 'denied' | 'scope-missing' | 'failed'

export class TokenError extends Error {
  constructor(readonly reason: TokenFailure) {
    super(`drive token ${reason}`)
  }
}

export interface DriveToken {
  accessToken: string
  expiresAt: number
}

export interface TokenRequest {
  oauth2: GoogleOAuth2
  clientId: string
  /** '' asks for consent only the first time; 'select_account' lets the user pick. */
  prompt: '' | 'select_account'
  now?: () => number
  /** GIS doesn't always report a popup the user closed, and a request left
   *  hanging would hold every later click; after this it counts as closed. */
  timeoutMs?: number
}

export const TOKEN_TIMEOUT_MS = 2 * 60_000

let inFlight: Promise<DriveToken> | null = null

/** Opens Google's popup now, synchronously. Call it inside the user's click. */
export function requestToken(req: TokenRequest): Promise<DriveToken> {
  if (inFlight) return inFlight
  const now = req.now ?? Date.now
  let timer: ReturnType<typeof setTimeout> | undefined
  const run = new Promise<DriveToken>((resolve, reject) => {
    timer = setTimeout(() => reject(new TokenError('closed')), req.timeoutMs ?? TOKEN_TIMEOUT_MS)
    const settle = (response: GoogleTokenResponse) => {
      if (response.error) {
        reject(new TokenError(response.error === 'access_denied' ? 'denied' : 'failed'))
        return
      }
      const seconds = Number(response.expires_in)
      if (!response.access_token || !Number.isFinite(seconds) || seconds <= 0) {
        reject(new TokenError('failed'))
        return
      }
      // A single non-sign-in scope gets no granular checkbox, but a token
      // without drive.file would only draw 403s: refuse it here.
      if (!req.oauth2.hasGrantedAllScopes(response, DRIVE_FILE_SCOPE)) {
        reject(new TokenError('scope-missing'))
        return
      }
      resolve({ accessToken: response.access_token, expiresAt: now() + seconds * 1000 })
    }
    try {
      const client = req.oauth2.initTokenClient({
        client_id: req.clientId,
        scope: DRIVE_FILE_SCOPE,
        // Only drive.file on this token, never whatever else the user once
        // granted this client.
        include_granted_scopes: false,
        callback: settle,
        error_callback: (err) =>
          reject(
            new TokenError(
              err?.type === 'popup_failed_to_open'
                ? 'popup-blocked'
                : err?.type === 'popup_closed'
                  ? 'closed'
                  : 'failed',
            ),
          ),
      })
      client.requestAccessToken({ prompt: req.prompt })
    } catch {
      reject(new TokenError('failed'))
    }
  })
  inFlight = run
  const clear = () => {
    clearTimeout(timer)
    if (inFlight === run) inFlight = null
  }
  run.then(clear, clear)
  return run
}

/** Revokes every scope this client holds for the user; best effort. */
export function revokeToken(oauth2: GoogleOAuth2, token: string, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs)
    try {
      oauth2.revoke(token, () => {
        clearTimeout(timer)
        resolve()
      })
    } catch {
      clearTimeout(timer)
      resolve()
    }
  })
}

/** Test seam. */
export function resetTokenRequests(): void {
  inFlight = null
}
