/**
 * The request gate's server half, shared by the sponsor faucet and the
 * free-credit issuer: Turnstile's siteverify, and the caller's IP. Server-only.
 */
import { getRequestHeaders } from '@tanstack/react-start/server'

import { clientIpFromHeaders, UNKNOWN_IP } from './sponsor-gate'

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'

/**
 * Client IP for this request, or UNKNOWN_IP. Fail-open (see `sponsor-gate.ts`)
 * — throwing here would 500 the request rather than merely skipping one gate —
 * but never silently: Vercel always sets these headers, so a warn in the
 * production logs means this adapter is broken again.
 */
export function requestIp(label: string, headers?: Headers): string {
  let ip = UNKNOWN_IP
  try {
    ip = clientIpFromHeaders(headers ?? getRequestHeaders())
  } catch {
    // fall through to the warn below
  }
  if (ip === UNKNOWN_IP) {
    // The fact only — never the IP value.
    console.warn(`[${label}] client IP unresolved — IP velocity check skipped`)
  }
  return ip
}

/**
 * Asks siteverify about token. With expectedAction, a token solved under any
 * other action is refused, so a token minted for one feature can't be spent on
 * another that shares the secret.
 */
export async function verifyTurnstile(
  secret: string,
  token: string,
  ip: string,
  expectedAction?: string,
): Promise<boolean> {
  const body = new URLSearchParams({ secret, response: token })
  if (ip !== UNKNOWN_IP) body.set('remoteip', ip)
  const res = await fetch(TURNSTILE_VERIFY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  })
  if (!res.ok) return false
  const json = (await res.json()) as { success?: boolean; action?: string }
  return json.success === true && (expectedAction === undefined || json.action === expectedAction)
}
