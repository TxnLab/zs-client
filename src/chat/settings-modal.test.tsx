import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { TooltipProvider } from '@/components/ui/tooltip'
import { SettingsModal } from './settings-modal'

const TEST_ADDRESS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWX'
const TEST_PHRASE = Array.from({ length: 24 }, (_, i) => `word${i + 1}`).join(' ')

const clipboardWriteTextMock = vi.fn(async () => {})
const exportPhraseMock = vi.fn(async () => TEST_PHRASE)
const assertUserVerificationMock = vi.fn(async () => {})

vi.mock('../auth/webauthn', () => ({
  assertUserVerification: () => assertUserVerificationMock(),
}))

vi.mock('../auth/session-provider', () => ({
  useSession: () => ({
    address: TEST_ADDRESS,
    client: { exportPhrase: exportPhraseMock },
  }),
}))

const getInactivityPostureMock = vi.fn(() => 'lock' as 'lock' | 'logout')
const setInactivityPostureMock = vi.fn()
vi.mock('../auth/inactivity-posture', () => ({
  getInactivityPosture: () => getInactivityPostureMock(),
  setInactivityPosture: (next: 'lock' | 'logout') => setInactivityPostureMock(next),
}))

const getInactivityDurationMsMock = vi.fn(() => 1_800_000)
const setInactivityDurationMsMock = vi.fn()
vi.mock('../auth/inactivity-duration', async () => {
  const actual = await vi.importActual<typeof import('../auth/inactivity-duration')>(
    '../auth/inactivity-duration',
  )
  return {
    ...actual,
    getInactivityDurationMs: () => getInactivityDurationMsMock(),
    setInactivityDurationMs: (ms: number) => setInactivityDurationMsMock(ms),
  }
})

const getThemePreferenceMock = vi.fn(() => 'system' as 'system' | 'light' | 'dark')
const setThemePreferenceMock = vi.fn()
vi.mock('../lib/theme', () => ({
  getThemePreference: () => getThemePreferenceMock(),
  setThemePreference: (pref: 'system' | 'light' | 'dark') => setThemePreferenceMock(pref),
}))

// Opening Settings refreshes the version comparison behind General's Version
// row. Keep the real module (the row reads its store) and spy on the request.
const requestVersionCheckMock = vi.fn()
vi.mock('../lib/version-check', async () => {
  const actual =
    await vi.importActual<typeof import('../lib/version-check')>('../lib/version-check')
  return { ...actual, requestVersionCheck: () => requestVersionCheckMock() }
})

beforeEach(() => {
  Object.assign(navigator, {
    clipboard: { writeText: clipboardWriteTextMock },
  })
})

async function renderModal(open: boolean) {
  const onOpenChange = vi.fn()
  const rootRoute = createRootRoute({
    component: () => (
      <TooltipProvider>
        <SettingsModal open={open} onOpenChange={onOpenChange} />
      </TooltipProvider>
    ),
  })
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await router.load()
  let utils!: ReturnType<typeof render>
  await act(async () => {
    utils = render(<RouterProvider router={router} />)
  })
  return { ...utils, onOpenChange }
}

// Desktop layout renders one section at a time; click the sidebar nav
// button before asserting on that section's controls.
async function navigateTo(
  category: 'general' | 'account' | 'session' | 'text' | 'tools' | 'recovery',
) {
  const btn = await screen.findByTestId(`settings-nav-${category}`)
  fireEvent.click(btn)
}

describe('<SettingsModal>', () => {
  afterEach(() => {
    cleanup()
    clipboardWriteTextMock.mockClear()
    exportPhraseMock.mockClear()
    exportPhraseMock.mockResolvedValue(TEST_PHRASE)
    assertUserVerificationMock.mockClear()
    assertUserVerificationMock.mockResolvedValue(undefined)
    getInactivityPostureMock.mockClear()
    setInactivityPostureMock.mockClear()
    getInactivityDurationMsMock.mockClear()
    setInactivityDurationMsMock.mockClear()
    getThemePreferenceMock.mockClear()
    setThemePreferenceMock.mockClear()
    getInactivityPostureMock.mockReturnValue('lock')
    getInactivityDurationMsMock.mockReturnValue(1_800_000)
    getThemePreferenceMock.mockReturnValue('system')
    requestVersionCheckMock.mockClear()
  })

  it('requests a fresh version check when opened, not while closed', async () => {
    await renderModal(false)
    expect(requestVersionCheckMock).not.toHaveBeenCalled()
    cleanup()
    await renderModal(true)
    await waitFor(() => expect(requestVersionCheckMock).toHaveBeenCalledTimes(1))
  })

  it('renders nothing when closed', async () => {
    await renderModal(false)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('renders the category nav with General / Account / Session / Text / Tools / Recovery', async () => {
    await renderModal(true)
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
    expect(screen.getByTestId('settings-nav-general')).toBeTruthy()
    expect(screen.getByTestId('settings-nav-account')).toBeTruthy()
    expect(screen.getByTestId('settings-nav-session')).toBeTruthy()
    expect(screen.getByTestId('settings-nav-text')).toBeTruthy()
    expect(screen.getByTestId('settings-nav-tools')).toBeTruthy()
    expect(screen.getByTestId('settings-nav-recovery')).toBeTruthy()
  })

  it('Account section shows the full untruncated address', async () => {
    await renderModal(true)
    await navigateTo('account')
    await waitFor(() => expect(screen.getByTestId('settings-account-address')).toBeTruthy())
    expect(screen.getByTestId('settings-account-address').textContent).toBe(TEST_ADDRESS)
  })

  it('Copy address writes the full address to the clipboard and shows a confirmation', async () => {
    await renderModal(true)
    await navigateTo('account')
    const copyBtn = await screen.findByTestId('settings-copy-address')
    expect(copyBtn.textContent).toContain('Copy address')
    fireEvent.click(copyBtn)
    await waitFor(() => expect(clipboardWriteTextMock).toHaveBeenCalledWith(TEST_ADDRESS))
    await waitFor(() =>
      expect(screen.getByTestId('settings-copy-address').textContent).toContain('Copied'),
    )
  })

  it('Session: inactivity radio reflects current posture and commits on selection', async () => {
    getInactivityPostureMock.mockReturnValue('lock')
    await renderModal(true)
    await navigateTo('session')
    const lockRadio = await screen.findByRole('radio', {
      name: /lock the session/i,
    })
    const logoutRadio = await screen.findByRole('radio', {
      name: /end the session/i,
    })
    expect(lockRadio.getAttribute('aria-checked')).toBe('true')
    expect(logoutRadio.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(logoutRadio)
    expect(setInactivityPostureMock).toHaveBeenCalledWith('logout')
  })

  it('Session: inactivity duration select reflects the persisted value', async () => {
    getInactivityDurationMsMock.mockReturnValue(900_000)
    await renderModal(true)
    await navigateTo('session')
    const trigger = await screen.findByTestId('settings-inactivity-duration-select')
    expect(trigger.textContent).toContain('15 minutes')
  })

  it('Session: inactivity duration select defaults to 30 minutes', async () => {
    await renderModal(true)
    await navigateTo('session')
    const trigger = await screen.findByTestId('settings-inactivity-duration-select')
    expect(trigger.textContent).toContain('30 minutes')
  })

  it('General: appearance toggle reflects current preference and commits on selection', async () => {
    getThemePreferenceMock.mockReturnValue('system')
    await renderModal(true)
    // General is the default-active category on desktop and contains Appearance.
    const systemBtn = await screen.findByRole('radio', {
      name: /System theme/,
    })
    const darkBtn = await screen.findByRole('radio', {
      name: /Dark theme/,
    })
    expect(systemBtn.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(darkBtn)
    expect(setThemePreferenceMock).toHaveBeenCalledWith('dark')
  })

  it('Text category renders the Sampling mode picker, defaulting to Model default', async () => {
    await renderModal(true)
    await navigateTo('text')
    expect(await screen.findByTestId('settings-text-section')).toBeTruthy()
    expect(screen.getByTestId('text-settings-controls')).toBeTruthy()
    expect(screen.getByTestId('text-settings-mode-toggle')).toBeTruthy()
    // Default state: "Model default" selected, neither slider revealed
    // (Temperature and Top P are mutually exclusive; default sends neither).
    expect(screen.getByTestId('text-settings-mode-default').getAttribute('aria-checked')).toBe(
      'true',
    )
    expect(screen.queryByTestId('text-settings-temperature-slider')).toBeNull()
    expect(screen.queryByTestId('text-settings-top-p-slider')).toBeNull()
  })

  it('Recovery: shows warning copy and reveals the phrase only on explicit action', async () => {
    await renderModal(true)
    await navigateTo('recovery')
    expect(screen.queryByTestId('settings-recovery-phrase')).toBeNull()
    expect(exportPhraseMock).not.toHaveBeenCalled()
    expect(screen.getByTestId('settings-recovery-section').textContent).toContain(
      'Twenty-four words that restore your account',
    )
    const revealBtn = await screen.findByTestId('settings-recovery-reveal')
    fireEvent.click(revealBtn)
    await waitFor(() => expect(exportPhraseMock).toHaveBeenCalledTimes(1))
    const phraseEl = await screen.findByTestId('settings-recovery-phrase')
    for (let i = 1; i <= 24; i++) {
      expect(phraseEl.textContent).toContain(`word${i}`)
    }
  })

  it('Recovery: cancelled user verification surfaces an error and does not export the phrase', async () => {
    assertUserVerificationMock.mockRejectedValueOnce(new Error('User verification cancelled'))
    await renderModal(true)
    await navigateTo('recovery')
    fireEvent.click(await screen.findByTestId('settings-recovery-reveal'))
    await waitFor(() =>
      expect(screen.getByTestId('settings-recovery-error').textContent).toContain(
        'Verification needed',
      ),
    )
    expect(exportPhraseMock).not.toHaveBeenCalled()
    expect(screen.queryByTestId('settings-recovery-phrase')).toBeNull()
  })

  it('Recovery: hide clears the phrase from view', async () => {
    await renderModal(true)
    await navigateTo('recovery')
    fireEvent.click(await screen.findByTestId('settings-recovery-reveal'))
    await screen.findByTestId('settings-recovery-phrase')
    fireEvent.click(screen.getByTestId('settings-recovery-hide'))
    await waitFor(() => expect(screen.queryByTestId('settings-recovery-phrase')).toBeNull())
    expect(screen.getByTestId('settings-recovery-reveal')).toBeTruthy()
  })

  it('Close button in the content TopBar calls onOpenChange(false)', async () => {
    const { onOpenChange } = await renderModal(true)
    const close = await screen.findByTestId('settings-close')
    fireEvent.click(close)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
