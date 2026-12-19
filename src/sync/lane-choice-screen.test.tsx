/* @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'

import { LaneChoiceScreen } from './lane-choice-screen'

afterEach(cleanup)

describe('LaneChoiceScreen — the privacy disclosure', () => {
  it('keeps the panel in the layout while it is closed', () => {
    // This screen is centred in its pane, so a panel that mounts on the click
    // shoves all three lane cards upward as it appears. The box is reserved
    // whether or not the panel is showing; unmounting it is what caused the
    // shift, and is the change this test exists to catch.
    const { getByTestId } = render(<LaneChoiceScreen onChoose={() => {}} />)
    const panel = getByTestId('sync-privacy-panel')

    expect(panel.className).toContain('invisible')
    expect(panel.getAttribute('aria-hidden')).toBe('true')
  })

  it('shows it on the click, and says so', () => {
    const { getByTestId } = render(<LaneChoiceScreen onChoose={() => {}} />)
    fireEvent.click(getByTestId('sync-privacy-disclosure'))

    const panel = getByTestId('sync-privacy-panel')
    expect(panel.className).not.toContain('invisible')
    expect(panel.getAttribute('aria-hidden')).toBe('false')
    expect(getByTestId('sync-privacy-disclosure').getAttribute('aria-expanded')).toBe('true')
  })
})
