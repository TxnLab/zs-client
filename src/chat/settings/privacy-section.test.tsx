import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

import { defaultAlgodEndpoint } from '../../algorand/algod'
import {
  getAlgodEndpointOverride,
  getAlgodTokenOverride,
  setAlgodEndpointOverride,
  setAlgodTokenOverride,
} from '../../algorand/algod-endpoint-pref'
import { hasPrivacyOverride, isPrivacyEnabled } from '../../operators/privacy-config'
import { PrivacySection } from './privacy-section'

// The test env baseline (src/test/setup-env.ts) stubs VITE_ZS_PRIVACY='false',
// so with no runtime override the relay toggle starts OFF.
describe('<PrivacySection>', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => {
    cleanup()
    localStorage.clear()
  })

  const relayToggle = () => screen.getByTestId('settings-privacy-relay-toggle')
  const algodInput = () => screen.getByTestId('settings-privacy-algod-input') as HTMLInputElement

  it('recommends a VPN for full IP privacy', () => {
    render(<PrivacySection />)
    expect(screen.getByTestId('settings-privacy-vpn-note').textContent).toMatch(/VPN/)
  })

  it('links the relay and node sections out to the privacy docs', () => {
    render(<PrivacySection />)
    for (const id of ['settings-privacy-relay-docs-link', 'settings-privacy-algod-docs-link']) {
      expect(screen.getByTestId(id).getAttribute('href')).toContain('/for-users/privacy')
    }
    // The node link deep-links to the "Bring your own node" section, not just
    // the top of the page (the anchor slug must match the docs heading).
    expect(screen.getByTestId('settings-privacy-algod-docs-link').getAttribute('href')).toContain(
      '#bring-your-own-node',
    )
  })

  describe('relay toggle', () => {
    it('reflects the env default (off) and flips on to persist an override', () => {
      render(<PrivacySection />)
      expect(relayToggle().getAttribute('data-state')).toBe('unchecked')
      fireEvent.click(relayToggle())
      expect(isPrivacyEnabled()).toBe(true)
      expect(relayToggle().getAttribute('data-state')).toBe('checked')
    })

    it('renders checked when a persisted override is seeded before mount', () => {
      localStorage.setItem('hayai:ipPrivacy', '1')
      render(<PrivacySection />)
      expect(relayToggle().getAttribute('data-state')).toBe('checked')
    })

    it('offers no reset while inheriting the env default', () => {
      render(<PrivacySection />)
      expect(screen.queryByTestId('settings-privacy-relay-reset')).toBeNull()
    })

    it('reset drops the pinned choice and falls back to the env default', () => {
      render(<PrivacySection />)
      fireEvent.click(relayToggle())
      expect(hasPrivacyOverride()).toBe(true)

      fireEvent.click(screen.getByTestId('settings-privacy-relay-reset'))
      expect(hasPrivacyOverride()).toBe(false)
      // Env default is off, so the toggle follows it back down.
      expect(isPrivacyEnabled()).toBe(false)
      expect(relayToggle().getAttribute('data-state')).toBe('unchecked')
      expect(screen.queryByTestId('settings-privacy-relay-reset')).toBeNull()
    })
  })

  describe('algod endpoint', () => {
    it('shows the resolved default as the placeholder and is empty when unset', () => {
      render(<PrivacySection />)
      expect(algodInput().value).toBe('')
      expect(algodInput().getAttribute('placeholder')).toBe(defaultAlgodEndpoint())
    })

    it('commits a normalized endpoint on blur', () => {
      render(<PrivacySection />)
      fireEvent.change(algodInput(), { target: { value: 'http://localhost:4001//' } })
      fireEvent.blur(algodInput())
      expect(getAlgodEndpointOverride()).toBe('http://localhost:4001')
    })

    it('rejects a malformed URL on blur (nothing stored) and shows an error', () => {
      render(<PrivacySection />)
      fireEvent.change(algodInput(), { target: { value: 'not-a-url' } })
      fireEvent.blur(algodInput())
      expect(getAlgodEndpointOverride()).toBeNull()
      expect(screen.getByTestId('settings-privacy-algod-error')).toBeTruthy()
      expect(algodInput().getAttribute('aria-invalid')).toBe('true')
    })

    it('rejects a URL carrying a query or fragment, and says why', () => {
      // Looks like a valid URL but would break every algod request — see
      // normalizeAlgodEndpoint. The user needs to be told, not silently helped.
      render(<PrivacySection />)
      fireEvent.change(algodInput(), { target: { value: 'https://my-node.example?token=abc' } })
      fireEvent.blur(algodInput())
      expect(getAlgodEndpointOverride()).toBeNull()
      expect(screen.getByTestId('settings-privacy-algod-error').textContent).toMatch(/query string/)
    })

    it('reset clears a stored override', () => {
      setAlgodEndpointOverride('https://my-node.example')
      render(<PrivacySection />)
      expect(algodInput().value).toBe('https://my-node.example')
      fireEvent.click(screen.getByTestId('settings-privacy-algod-reset'))
      expect(getAlgodEndpointOverride()).toBeNull()
      expect(algodInput().value).toBe('')
    })

    it('shows no reset affordance when unset', () => {
      render(<PrivacySection />)
      expect(screen.queryByTestId('settings-privacy-algod-reset')).toBeNull()
    })
  })

  describe('algod api token', () => {
    const tokenInput = () =>
      screen.getByTestId('settings-privacy-algod-token-input') as HTMLInputElement

    it('is a plain text field (not a password, so managers do not offer to save it)', () => {
      render(<PrivacySection />)
      expect(tokenInput().type).toBe('text')
    })

    it('commits a trimmed token on blur', () => {
      render(<PrivacySection />)
      fireEvent.change(tokenInput(), { target: { value: '  my-token  ' } })
      fireEvent.blur(tokenInput())
      expect(getAlgodTokenOverride()).toBe('my-token')
    })

    it('reset clears a stored token', () => {
      setAlgodTokenOverride('my-token')
      render(<PrivacySection />)
      expect(tokenInput().value).toBe('my-token')
      fireEvent.click(screen.getByTestId('settings-privacy-algod-token-reset'))
      expect(getAlgodTokenOverride()).toBeNull()
      expect(tokenInput().value).toBe('')
    })

    it('shows no reset affordance when unset', () => {
      render(<PrivacySection />)
      expect(screen.queryByTestId('settings-privacy-algod-token-reset')).toBeNull()
    })
  })
})
