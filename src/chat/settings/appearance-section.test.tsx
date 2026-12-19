import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

import { getConcealTitles, setConcealTitles } from '../../lib/conceal-titles'
import { AppearanceSection } from './appearance-section'

// Persistence-focused coverage for the "Conceal chat titles in sidebar"
// switch, mirroring the localStorage harness in
// `text-settings-controls.test.tsx`. The section reads/writes the shared
// `../../lib/conceal-titles` preference API.
describe('<AppearanceSection> — conceal chat titles switch', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => {
    cleanup()
    localStorage.clear()
  })

  const toggle = () => screen.getByTestId('settings-conceal-titles-toggle')

  it('defaults to off (unchecked) when unset', () => {
    render(<AppearanceSection />)
    expect(getConcealTitles()).toBe(false)
    expect(toggle().getAttribute('data-state')).toBe('unchecked')
  })

  it('flipping the switch on persists the preference', () => {
    render(<AppearanceSection />)
    fireEvent.click(toggle())
    expect(getConcealTitles()).toBe(true)
    expect(toggle().getAttribute('data-state')).toBe('checked')
  })

  it('flipping the switch off again clears the preference', () => {
    setConcealTitles(true)
    render(<AppearanceSection />)
    expect(toggle().getAttribute('data-state')).toBe('checked')
    fireEvent.click(toggle())
    expect(getConcealTitles()).toBe(false)
    expect(toggle().getAttribute('data-state')).toBe('unchecked')
  })

  it('renders checked when a persisted preference is seeded before mount', () => {
    setConcealTitles(true)
    render(<AppearanceSection />)
    expect(toggle().getAttribute('data-state')).toBe('checked')
  })
})
