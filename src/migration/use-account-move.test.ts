/* @vitest-environment jsdom */
import { describe, expect, it } from 'vitest'

import { mintFailureSteer, normalizePhrase } from './use-account-move'
import { PasskeyCeremonyError, PrfUnsupportedError } from '../auth/webauthn'

// What an IME in full-width mode types: each ASCII letter shifted to its
// full-width form, words split by the ideographic space.
function fullWidth(ascii: string): string {
  return Array.from(ascii, (c) =>
    c === ' ' ? String.fromCharCode(0x3000) : String.fromCharCode(c.charCodeAt(0) + 0xfee0),
  ).join('')
}

describe('normalizePhrase', () => {
  it('folds full-width input back to the ASCII words', () => {
    const typed = fullWidth('Abandon ability able')
    expect(typed).not.toMatch(/[a-z]/i)
    expect(normalizePhrase(typed)).toBe('abandon ability able')
  })

  it('collapses any run of whitespace to one space', () => {
    expect(normalizePhrase('  abandon\n\tability   able \n')).toBe('abandon ability able')
  })
})

function notAllowed() {
  return new DOMException('The request is not allowed by the user agent.', 'NotAllowedError')
}

function serviceUnavailable() {
  return new DOMException('Error connecting to Web Authentication service.', 'NotSupportedError')
}

describe('mintFailureSteer', () => {
  it('steers a PRF-incapable manager even though it failed the scoped assert', () => {
    // The regression this pins: PrfUnsupportedError is not a
    // PasskeyCeremonyError, so a gate that only asks about `ceremony` drops it
    // silently. Its own message is a machine detail now, so without a steer the
    // user gets "you're signed in, so you can try the move again" — which
    // cannot work, since the same manager fails identically — over an opaque
    // one-liner, and nothing tells them why.
    const steer = mintFailureSteer(new PrfUnsupportedError())
    expect(steer?.title).toBe('This passkey manager isn’t supported')
    expect(steer?.sentence).toMatch(/PRF extension/)
    // Terminal, so ErrorScreen relabels its primary to "Start over" rather than
    // inviting a retry that is guaranteed to fail.
    expect(steer?.terminal).toBe(true)
  })

  it('steers a create() that failed outright', () => {
    const steer = mintFailureSteer(new PasskeyCeremonyError('create', serviceUnavailable()))
    expect(steer?.title).toBe('This browser can’t reach your passkeys')
    expect(steer?.terminal).toBe(true)
  })

  it('stays silent for a scoped assert that died for any other reason', () => {
    // The original exclusion, kept: there the new passkey really does exist and
    // the user really is signed in, so the default sub-copy is true and a steer
    // reframing the whole move would talk over it.
    expect(mintFailureSteer(new PasskeyCeremonyError('assert', notAllowed()))).toBeNull()
    expect(mintFailureSteer(new PasskeyCeremonyError('assert', serviceUnavailable()))).toBeNull()
  })

  it('stays silent for a plain failure that is not a ceremony at all', () => {
    expect(mintFailureSteer(new Error('network died'))).toBeNull()
    expect(mintFailureSteer(null)).toBeNull()
  })
})
