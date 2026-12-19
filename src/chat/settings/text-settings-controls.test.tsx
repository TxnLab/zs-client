import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

import {
  getTemperature,
  getTopP,
  setTemperature,
  setTopP,
} from '../../stream/text-generation-params'
import { TextSettingsControls } from './text-settings-controls'

describe('<TextSettingsControls> — Sampling mode-reveal', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => {
    cleanup()
    localStorage.clear()
  })

  it('defaults to Model default — no slider, no value, nothing on the wire', () => {
    render(<TextSettingsControls />)
    expect(getTemperature()).toBeNull()
    expect(getTopP()).toBeNull()
    expect(screen.getByTestId('text-settings-mode-default').getAttribute('aria-checked')).toBe(
      'true',
    )
    expect(screen.queryByTestId('text-settings-temperature-slider')).toBeNull()
    expect(screen.queryByTestId('text-settings-top-p-slider')).toBeNull()
    expect(screen.queryByTestId('text-settings-sampling-value')).toBeNull()
  })

  it('picking Temperature sends temperature at the init default and reveals its slider', () => {
    render(<TextSettingsControls />)
    fireEvent.click(screen.getByTestId('text-settings-mode-temperature'))
    expect(getTemperature()).toBe(1)
    expect(getTopP()).toBeNull()
    expect(screen.getByTestId('text-settings-temperature-slider')).toBeTruthy()
    expect(screen.getByTestId('text-settings-sampling-value').textContent).toContain('1.0')
  })

  it('Temperature and Top P are mutually exclusive — choosing one clears the other', () => {
    render(<TextSettingsControls />)
    fireEvent.click(screen.getByTestId('text-settings-mode-temperature'))
    expect(getTemperature()).toBe(1)
    fireEvent.click(screen.getByTestId('text-settings-mode-topP'))
    expect(getTemperature()).toBeNull()
    expect(getTopP()).toBe(1)
    expect(screen.getByTestId('text-settings-top-p-slider')).toBeTruthy()
    expect(screen.queryByTestId('text-settings-temperature-slider')).toBeNull()
  })

  it('"Use model default" clears the active param back to unset', () => {
    render(<TextSettingsControls />)
    fireEvent.click(screen.getByTestId('text-settings-mode-temperature'))
    expect(getTemperature()).toBe(1)
    fireEvent.click(screen.getByTestId('text-settings-sampling-clear'))
    expect(getTemperature()).toBeNull()
    expect(getTopP()).toBeNull()
    expect(screen.getByTestId('text-settings-mode-default').getAttribute('aria-checked')).toBe(
      'true',
    )
  })

  it('moving the revealed slider persists an explicit value', () => {
    render(<TextSettingsControls />)
    fireEvent.click(screen.getByTestId('text-settings-mode-temperature'))
    // Radix slider steps by the control's `step` (0.1) on ArrowRight.
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowRight' })
    expect(getTemperature()).toBe(1.1)
    expect(screen.getByTestId('text-settings-sampling-value').textContent).toContain('1.1')
  })

  it('remembers the dialed-in value when toggling to Model default and back', () => {
    render(<TextSettingsControls />)
    fireEvent.click(screen.getByTestId('text-settings-mode-temperature'))
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowRight' }) // 1.1
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowRight' }) // 1.2
    expect(getTemperature()).toBe(1.2)
    fireEvent.click(screen.getByTestId('text-settings-mode-default'))
    expect(getTemperature()).toBeNull()
    fireEvent.click(screen.getByTestId('text-settings-mode-temperature'))
    // Restored from session memory rather than snapping back to the init 1.0.
    expect(getTemperature()).toBe(1.2)
  })

  it('migrates a legacy store with both set — temperature wins, top_p released', () => {
    setTemperature(0.5)
    setTopP(0.8)
    render(<TextSettingsControls />)
    expect(getTemperature()).toBe(0.5)
    expect(getTopP()).toBeNull()
    expect(screen.getByTestId('text-settings-mode-temperature').getAttribute('aria-checked')).toBe(
      'true',
    )
  })

  it('compact variant renders the mode as a select (composer popover)', () => {
    render(<TextSettingsControls compact />)
    expect(screen.getByTestId('text-settings-mode-select')).toBeTruthy()
    expect(screen.queryByTestId('text-settings-mode-toggle')).toBeNull()
  })
})
