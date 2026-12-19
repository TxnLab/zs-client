import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  __resetDangerousStalenessForTests,
  markDangerousStaleness,
} from '../../lib/staleness-store'
import { VersionRow } from './version-row'

// Drive the version check's outputs directly: the row only reads them.
const bakedShaMock = vi.fn<() => string | null>(() => 'abcdef0123456789')
const statusMock = vi.fn<() => 'unknown' | 'current' | 'newer'>(() => 'current')
vi.mock('../../lib/version-check', () => ({
  bakedSha: () => bakedShaMock(),
  useVersionStatus: () => statusMock(),
}))

const reload = vi.fn()

beforeEach(() => {
  __resetDangerousStalenessForTests()
  bakedShaMock.mockReturnValue('abcdef0123456789')
  statusMock.mockReturnValue('current')
  reload.mockClear()
  vi.stubGlobal('location', { ...window.location, reload })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('<VersionRow>', () => {
  it('shows "<sha> · Up to date" and no Update button when current', () => {
    render(<VersionRow />)
    expect(screen.getByText('Version')).toBeTruthy()
    expect(screen.getByTestId('settings-version-value').textContent).toBe('abcdef0 · Up to date')
    expect(screen.queryByTestId('settings-version-update')).toBeNull()
  })

  it('shows only the SHA (no status claim, no button) when the check could not compare', () => {
    statusMock.mockReturnValue('unknown')
    render(<VersionRow />)
    expect(screen.getByTestId('settings-version-value').textContent).toBe('abcdef0')
    expect(screen.queryByTestId('settings-version-update')).toBeNull()
  })

  it('shows "unknown" when no SHA is baked', () => {
    bakedShaMock.mockReturnValue(null)
    statusMock.mockReturnValue('unknown')
    render(<VersionRow />)
    expect(screen.getByTestId('settings-version-value').textContent).toBe('unknown')
  })

  it('shows "Update available" + Update when the check saw a newer SHA, and it reloads', () => {
    statusMock.mockReturnValue('newer')
    render(<VersionRow />)
    expect(screen.getByTestId('settings-version-value').textContent).toBe(
      'abcdef0 · Update available',
    )
    fireEvent.click(screen.getByTestId('settings-version-update'))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('shows Update when the dangerous (fingerprint) latch is raised, even with no SHA answer', () => {
    statusMock.mockReturnValue('unknown')
    render(<VersionRow />)
    expect(screen.queryByTestId('settings-version-update')).toBeNull()
    act(() => markDangerousStaleness())
    expect(screen.getByTestId('settings-version-update')).toBeTruthy()
    expect(screen.getByTestId('settings-version-value').textContent).toBe(
      'abcdef0 · Update available',
    )
  })
})
