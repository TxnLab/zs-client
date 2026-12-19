import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  type Listener = () => void
  interface View {
    capability: { supported: boolean; reason?: string }
    phase: string
    name: string | null
    permission: PermissionState | null
    stats: unknown
    error: string | null
    progress: { done: number; total: number } | null
  }
  const listeners = new Set<Listener>()
  const notes = {
    view: {
      capability: { supported: true },
      phase: 'none',
      name: null,
      permission: null,
      stats: null,
      error: null,
      progress: null,
    } as View,
    set(next: Partial<View>) {
      notes.view = { ...notes.view, ...next }
      for (const l of listeners) l()
    },
    controller: {
      view: () => notes.view,
      subscribe: (l: Listener) => {
        listeners.add(l)
        return () => listeners.delete(l)
      },
      refresh: vi.fn(async () => {}),
      connect: vi.fn(async () => {}),
      reconnect: vi.fn(async () => {}),
      reindex: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
    },
  }
  const driveListeners = new Set<Listener>()
  interface DriveView {
    configured: boolean
    loaded: boolean
    connected: boolean
    picked: Array<{ id: string; name: string; pickedBy: string | null }>
    otherAccount: string[]
    expiresAt: number | null
    phase: string
  }
  const drive = {
    view: {
      configured: true,
      loaded: true,
      connected: false,
      picked: [],
      otherAccount: [],
      expiresAt: null,
      phase: 'idle',
    } as DriveView,
    set(next: Partial<DriveView>) {
      drive.view = { ...drive.view, ...next }
      for (const l of driveListeners) l()
    },
    session: {
      view: () => drive.view,
      subscribe: (l: Listener) => {
        driveListeners.add(l)
        return () => driveListeners.delete(l)
      },
      refresh: vi.fn(async () => {}),
      connect: vi.fn(),
      reconnect: vi.fn(),
      pickFiles: vi.fn(),
      retry: vi.fn(),
      cancel: vi.fn(),
      removeFile: vi.fn(async () => {}),
      clearOtherAccount: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
      revokesOnDisconnect: vi.fn(() => true),
    },
  }
  return {
    notes,
    drive,
    hasConnectorConnection: vi.fn(async () => false),
    deleteConnectorConnection: vi.fn(async () => {}),
    connectVendor: vi.fn(),
    mobile: false,
    rows: [] as unknown[],
    privateAvailable: false,
    docsLive: true,
    brave: false,
    braveDesktop: false,
  }
})

vi.mock('../folder/folder.ts', () => ({ folderController: () => h.notes.controller }))
vi.mock('../drive/session.ts', () => ({ driveSession: () => h.drive.session }))
vi.mock('../connection-store.ts', () => ({
  hasConnectorConnection: h.hasConnectorConnection,
  deleteConnectorConnection: h.deleteConnectorConnection,
  saveConnectorConnection: vi.fn(async () => {}),
}))
vi.mock('../probe.ts', () => ({ connectVendor: h.connectVendor }))
vi.mock('../../operators/catalog', () => ({ useOperatorCatalog: () => ({ rows: h.rows }) }))
vi.mock('../guardrails.ts', () => ({ privateNodeAvailable: () => h.privateAvailable }))
// docsUrl() returns null while the docs site isn't live; this flips it.
vi.mock('@/lib/docs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/docs')>()
  return {
    ...actual,
    docsUrl: (topic: Parameters<typeof actual.docsUrl>[0]) =>
      h.docsLive ? actual.docsUrl(topic) : null,
  }
})
vi.mock('@/hooks/use-mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/use-mobile')>()),
  useIsMobile: () => h.mobile,
}))
vi.mock('../../sync/brave-flag', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../sync/brave-flag')>()),
  useIsBraveDesktop: () => h.braveDesktop,
  useIsBrave: () => h.brave,
}))

import { setActiveCredentialId } from '../../auth/active-credential'
import type { EncryptionCodec } from '../../persistence/codec.ts'
import { dropConnectorsCodec, installConnectorsCodec } from '../codec-store.ts'
import { getConnectorSettings, setConnectorSetting, setTrustedEverywhere } from '../settings.ts'
import { emptySkipCounts } from '../folder/walk.ts'
import {
  CLAIM_EMPHASIS,
  CLAIM_PARTS,
  CONNECTORS_CLAIM,
  ConnectorsSection,
  FOLDER_DISCONNECT_COPY,
  FolderStatsLine,
  VENDOR_APP_SETTINGS,
} from './connectors-section'
import { CONNECT_TIMEOUT_MS } from './use-connector-connect'

const stats = (over: Record<string, unknown> = {}) =>
  ({
    notes: 1280,
    chunks: 5000,
    noteBytes: 10_000_000,
    indexBytes: 38 * 1024 * 1024,
    skipped: { ...emptySkipCounts(), hidden: 3, type: 14 },
    lastIndexedAt: Date.now() - 2 * 60_000,
    stopped: null,
    visited: 1300,
    redacted: 0,
    profile: 'vault',
    mode: 'full',
    ms: { total: 1, walk: 1, read: 1, chunk: 1, bm25: 1, seal: 1 },
    ...over,
  }) as never

// A connected folder is synchronous to set up, unlike the hosted vendors.
const connectFolder = () =>
  h.notes.set({ phase: 'ready', name: 'obsidian-vault', permission: 'granted', stats: stats() })

const openMenu = async (row: HTMLElement, testId: string, item: string) => {
  fireEvent.pointerDown(within(row).getByTestId(testId), { button: 0, ctrlKey: false })
  fireEvent.click(await screen.findByRole('menuitem', { name: item }))
}

beforeEach(() => {
  localStorage.clear()
  installConnectorsCodec({} as EncryptionCodec, 'cred')
  h.notes.set({
    capability: { supported: true },
    phase: 'none',
    name: null,
    permission: null,
    stats: null,
    error: null,
  })
  h.hasConnectorConnection.mockResolvedValue(false)
  h.privateAvailable = false
  h.docsLive = true
  h.brave = false
  h.braveDesktop = false
  h.drive.session.revokesOnDisconnect.mockReturnValue(true)
  h.mobile = false
  h.drive.set({
    configured: true,
    connected: false,
    picked: [],
    otherAccount: [],
    expiresAt: null,
    phase: 'idle',
  })
})
afterEach(() => {
  cleanup()
  setActiveCredentialId(null)
  dropConnectorsCodec()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Settings → Connectors', () => {
  it('discloses the posture claim verbatim, once, with a Beta badge', () => {
    render(<ConnectorsSection />)
    expect(CONNECTORS_CLAIM).toBe(
      'Your connectors run from your browser. ZeroSignal never sees your tokens or your data. ' +
        'The vendor sees the API access it would see anyway. Connector content is visible to the ' +
        "operator you route to. On attested nodes the operator can't read it: it stays on the " +
        'node, or goes to one named provider whose enclave the node checked or that confirms ' +
        'zero data retention.',
    )
    expect(screen.getByText('Beta')).toBeTruthy()
    expect(screen.getAllByText(/ZeroSignal never sees your tokens/)).toHaveLength(1)
  })

  // The panel lays the claim out in three places; its words and their order
  // must still be exactly the posture's.
  it('splits the claim into sentences 1–3, 4 and 5 without changing a word', () => {
    expect(CLAIM_PARTS).toEqual({
      shared:
        'Your connectors run from your browser. ZeroSignal never sees your tokens or your data. ' +
        'The vendor sees the API access it would see anyway.',
      operator: 'Connector content is visible to the operator you route to.',
      attested:
        "On attested nodes the operator can't read it: it stays on the node, or goes to one " +
        'named provider whose enclave the node checked or that confirms zero data retention.',
    })
    expect([CLAIM_PARTS.shared, CLAIM_PARTS.operator, CLAIM_PARTS.attested].join(' ')).toBe(
      CONNECTORS_CLAIM,
    )
    render(<ConnectorsSection />)
    const panel = screen.getByTestId('connectors-claim')
    expect(panel.textContent).toContain(
      CLAIM_PARTS.shared + CLAIM_PARTS.operator + CLAIM_PARTS.attested,
    )
    expect(Array.from(panel.querySelectorAll('strong')).map((b) => b.textContent)).toEqual([
      CLAIM_EMPHASIS.operator,
      CLAIM_EMPHASIS.attested,
    ])
  })

  it('orders the header, the list, where content goes, then Approvals', () => {
    connectFolder()
    render(<ConnectorsSection />)
    const order = [
      'connectors-header',
      'connectors-list',
      'connectors-content',
      'connectors-approvals',
    ].map((id) => screen.getByTestId(id))
    for (let i = 1; i < order.length; i++) {
      expect(
        order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
    }
    expect(
      within(screen.getByTestId('connectors-header')).getByTestId('connectors-docs-link'),
    ).toBeTruthy()
    expect(
      within(screen.getByTestId('connectors-content')).getByTestId(
        'connectors-privacy-policy-link',
      ),
    ).toBeTruthy()
  })

  it('links the connectors guide and the Privacy Policy, each in a new tab', () => {
    render(<ConnectorsSection />)
    const guide = screen.getByTestId('connectors-docs-link')
    expect(guide.textContent).toBe('Connectors guide')
    expect(guide.getAttribute('href')).toBe('https://docs.zerosignal.ai/for-users/connectors')
    expect(guide.getAttribute('target')).toBe('_blank')
    const policy = screen.getByTestId('connectors-privacy-policy-link')
    expect(policy.textContent).toBe('Privacy Policy')
    expect(policy.getAttribute('href')).toBe('https://zerosignal.ai/privacy-policy')
    expect(policy.getAttribute('target')).toBe('_blank')
    expect(policy.getAttribute('rel')).toBe('noopener noreferrer')
  })

  it('leaves the guide link out while the docs site is not live, but keeps the policy', () => {
    h.docsLive = false
    render(<ConnectorsSection />)
    expect(screen.queryByTestId('connectors-docs-link')).toBeNull()
    expect(screen.getByTestId('connectors-privacy-policy-link')).toBeTruthy()
  })

  // A connected connector is in every chat's + menu; the switch is per chat.
  it('gives connector rows no switch, connected or not', async () => {
    h.hasConnectorConnection.mockResolvedValue(true)
    h.notes.set({ phase: 'ready', name: 'obsidian-vault', permission: 'granted', stats: stats() })
    render(<ConnectorsSection />)
    await screen.findByTestId('connector-menu-linear')
    const rows = screen.getByTestId('connector-rows')
    expect(within(rows).queryAllByRole('switch')).toEqual([])
    expect(within(rows).queryAllByRole('checkbox')).toEqual([])
  })

  it('offers Connect', async () => {
    render(<ConnectorsSection />)
    const linear = screen.getByTestId('connector-row-linear')
    await waitFor(() => expect(within(linear).getByText('Not connected')).toBeTruthy())
    const connect = within(linear).getByRole('button', { name: 'Connect' }) as HTMLButtonElement
    expect(connect.disabled).toBe(false)
  })

  describe('Google Drive (1d)', () => {
    const drive = () => screen.getByTestId('connector-row-drive')
    const files = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: `f${i}`, name: `Doc ${i}`, pickedBy: 'me' }))

    it('says "Not configured" and offers nothing without the Google config', () => {
      h.drive.set({ configured: false })
      render(<ConnectorsSection />)
      expect(within(drive()).getByText('Not configured')).toBeTruthy()
      expect(within(drive()).queryAllByRole('button')).toEqual([])
    })

    it('Connect starts the Google flow from the click', () => {
      render(<ConnectorsSection />)
      expect(within(drive()).getByText('Not connected')).toBeTruthy()
      fireEvent.click(within(drive()).getByRole('button', { name: 'Connect' }))
      expect(h.drive.session.connect).toHaveBeenCalledTimes(1)
    })

    it('waits with Cancel, and says so when the popup is blocked', () => {
      h.drive.set({ phase: 'waiting' })
      render(<ConnectorsSection />)
      expect(within(drive()).getByText('Finish signing in with Google in the popup.')).toBeTruthy()
      fireEvent.click(within(drive()).getByRole('button', { name: 'Cancel' }))
      expect(h.drive.session.cancel).toHaveBeenCalled()
      act(() => h.drive.set({ phase: 'blocked' }))
      expect(within(drive()).getByText('Allow popups for this site, then try again.')).toBeTruthy()
      fireEvent.click(within(drive()).getByRole('button', { name: 'Try again' }))
      expect(h.drive.session.retry).toHaveBeenCalled()
      act(() => h.drive.set({ phase: 'failed' }))
      expect(within(drive()).getByText("Google Drive didn't finish connecting.")).toBeTruthy()
    })

    it('connected with nothing picked: says so, offers Pick files, and can still disconnect', () => {
      h.drive.set({ connected: true, picked: [] })
      render(<ConnectorsSection />)
      expect(
        within(drive()).getByText('No files picked. The model can read only the files you pick.'),
      ).toBeTruthy()
      fireEvent.click(within(drive()).getByRole('button', { name: 'Pick files' }))
      expect(h.drive.session.pickFiles).toHaveBeenCalled()
      expect(within(drive()).getByTestId('connector-menu-drive')).toBeTruthy()
    })

    it('counts the picked files, and opens into the list with remove and Pick files', () => {
      h.drive.set({ connected: true, picked: files(3) })
      render(<ConnectorsSection />)
      const toggle = within(drive()).getByTestId('drive-files-toggle')
      expect(toggle.textContent).toContain('3 files picked')
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      expect(within(drive()).queryByTestId('drive-files')).toBeNull()
      fireEvent.click(toggle)
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      const list = within(drive()).getByTestId('drive-files')
      expect(
        within(list)
          .getAllByTestId('drive-file')
          .map((li) => li.textContent),
      ).toEqual(['Doc 0', 'Doc 1', 'Doc 2'])
      fireEvent.click(within(list).getByRole('button', { name: 'Remove Doc 1' }))
      expect(h.drive.session.removeFile).toHaveBeenCalledWith('f1')
      fireEvent.click(within(list).getByRole('button', { name: 'Pick files' }))
      expect(h.drive.session.pickFiles).toHaveBeenCalled()
      expect(within(list).getByText('The model can read only the files you pick.')).toBeTruthy()
    })

    it('one file reads "1 file picked"', () => {
      h.drive.set({ connected: true, picked: files(1) })
      render(<ConnectorsSection />)
      expect(within(drive()).getByTestId('drive-files-toggle').textContent).toContain(
        '1 file picked',
      )
    })

    it('warns when the account changed, and offers to clear the unreadable files', () => {
      h.drive.set({ connected: true, picked: files(2), otherAccount: ['f0'] })
      render(<ConnectorsSection />)
      const warn = within(drive()).getByTestId('drive-other-account')
      expect(warn.textContent).toContain(
        "This is a different Google account. Files picked with the other account can't be read.",
      )
      fireEvent.click(within(warn).getByRole('button', { name: 'Clear picked files' }))
      expect(h.drive.session.clearOtherAccount).toHaveBeenCalled()
    })

    // Shields keeps Google's cookies out of the Picker's iframe; said before
    // it opens, where Connect or Pick files is the next click.
    describe('on Brave', () => {
      const note = () => within(drive()).queryByTestId('drive-brave-note')
      const expand = () => {
        const toggle = within(note()!).getByRole('button', { name: 'How to allow it' })
        expect(toggle.getAttribute('aria-expanded')).toBe('false')
        expect(within(drive()).queryByTestId('drive-brave-steps')).toBeNull()
        fireEvent.click(toggle)
        expect(toggle.getAttribute('aria-expanded')).toBe('true')
        return within(drive()).getByTestId('drive-brave-steps')
      }

      it('one line by Connect, opening into the Shields steps', async () => {
        h.brave = true
        render(<ConnectorsSection />)
        expect(note()!.textContent).toContain('Brave Shields may block Google’s file picker.')
        // In the text column under the status, not a block below the row.
        expect(within(drive()).getByText('Not connected').parentElement).toBe(
          note()!.parentElement!.parentElement,
        )
        const steps = expand()
        expect(steps.textContent).toContain(
          'Open Advanced options and change Block third-party cookies to Allow all cookies.',
        )
        expect(steps.textContent).toContain('This loosens Shields for this site only')
      })

      it('by Pick files with nothing picked, but not in the picked-files list', () => {
        h.brave = true
        h.drive.set({ connected: true, picked: [] })
        const { unmount } = render(<ConnectorsSection />)
        expect(note()).toBeTruthy()
        unmount()
        h.drive.set({ connected: true, picked: files(2) })
        render(<ConnectorsSection />)
        fireEvent.click(within(drive()).getByTestId('drive-files-toggle'))
        expect(within(drive()).getByTestId('drive-files')).toBeTruthy()
        expect(note()).toBeNull()
      })

      it('not where no Picker is a click away: failed, blocked, waiting', () => {
        h.brave = true
        for (const state of [
          { connected: true, picked: [] as ReturnType<typeof files>, phase: 'failed' as const },
          { connected: false, phase: 'blocked' as const },
          { connected: false, phase: 'waiting' as const },
        ]) {
          h.drive.set(state)
          render(<ConnectorsSection />)
          expect(note()).toBeNull()
          cleanup()
        }
      })

      it('says nothing on other browsers', () => {
        render(<ConnectorsSection />)
        expect(note()).toBeNull()
        cleanup()
        h.drive.set({ connected: true, picked: [] })
        render(<ConnectorsSection />)
        expect(note()).toBeNull()
      })
    })

    it('disconnects only after the inline confirm', async () => {
      h.drive.set({ connected: true, picked: files(2) })
      render(<ConnectorsSection />)
      fireEvent.pointerDown(within(drive()).getByTestId('connector-menu-drive'), {
        button: 0,
        ctrlKey: false,
      })
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Disconnect' }))
      expect(h.drive.session.disconnect).not.toHaveBeenCalled()
      expect(within(drive()).getByText('Disconnect Google Drive?')).toBeTruthy()
      expect(within(drive()).getByText('Chats keep what they already read.')).toBeTruthy()
      fireEvent.click(within(drive()).getByRole('button', { name: 'Disconnect' }))
      expect(h.drive.session.disconnect).toHaveBeenCalledTimes(1)
    })
  })

  describe('the connect flow', () => {
    it('says so when the browser blocks the popup', () => {
      vi.spyOn(window, 'open').mockReturnValue(null)
      render(<ConnectorsSection />)
      const row = screen.getByTestId('connector-row-notion')
      fireEvent.click(within(row).getByRole('button', { name: 'Connect' }))
      expect(within(row).getByText('Allow popups for this site, then try again.')).toBeTruthy()
      expect(within(row).getByRole('button', { name: 'Try again' })).toBeTruthy()
    })

    it('waits with Cancel, and Cancel puts the row back', async () => {
      const popup = { closed: false, close: vi.fn() } as unknown as Window
      vi.spyOn(window, 'open').mockReturnValue(popup)
      h.connectVendor.mockImplementation(() => new Promise(() => {}))
      render(<ConnectorsSection />)
      const row = screen.getByTestId('connector-row-notion')
      fireEvent.click(within(row).getByRole('button', { name: 'Connect' }))
      expect(within(row).getByText('Finish signing in with Notion in the popup.')).toBeTruthy()
      fireEvent.click(within(row).getByRole('button', { name: 'Cancel' }))
      expect(within(row).getByRole('button', { name: 'Connect' })).toBeTruthy()
    })

    // The wait is the OAuth callback's, bounded at two minutes.
    it('ends a sign-in with no answer after two minutes with Try again', async () => {
      vi.useFakeTimers()
      const popup = { closed: false, close: vi.fn() } as unknown as Window
      vi.spyOn(window, 'open').mockReturnValue(popup)
      h.connectVendor.mockImplementation(
        async (_hooks: unknown, opts: { awaitCallback: (s: string) => Promise<unknown> }) => {
          await opts.awaitCallback('state')
        },
      )
      render(<ConnectorsSection />)
      const row = screen.getByTestId('connector-row-linear')
      fireEvent.click(within(row).getByRole('button', { name: 'Connect' }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 1)
      })
      expect(within(row).getByText('Finish signing in with Linear in the popup.')).toBeTruthy()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(within(row).getByText("Linear didn't finish connecting.")).toBeTruthy()
      expect(within(row).getByRole('button', { name: 'Try again' })).toBeTruthy()
      expect(CONNECT_TIMEOUT_MS).toBe(120_000)
    })
  })

  describe('where connector content goes', () => {
    it('carries the attested switch with no description, under the claim', () => {
      h.privateAvailable = true
      render(<ConnectorsSection />)
      const section = screen.getByTestId('connectors-content')
      expect(within(section).getByText('Where connector content goes')).toBeTruthy()
      expect(within(section).getByText('Only use attested nodes for connectors')).toBeTruthy()
      expect(within(section).getByTestId('connectors-private-switch')).toBeTruthy()
      expect(screen.queryByText('Attested nodes')).toBeNull()
      expect(screen.queryByText(/hardware this browser has verified/)).toBeNull()
      expect(screen.queryByTestId('connectors-no-private-node')).toBeNull()
    })

    it('says no attested node can run connectors, and pauses connectors when on', async () => {
      render(<ConnectorsSection />)
      expect(screen.getByTestId('connectors-no-private-node').textContent).toBe(
        'No attested node can run connectors right now.',
      )
      expect(screen.queryByTestId('connectors-paused')).toBeNull()
      fireEvent.click(screen.getByTestId('connectors-private-switch'))
      expect(getConnectorSettings().privateConnectors).toBe(true)
      await waitFor(() =>
        expect(screen.getByTestId('connectors-no-private-node').textContent).toBe(
          'No attested node can run connectors right now' +
            'Connectors are paused while this is on. They resume when an attested node is available.',
        ),
      )
      expect(screen.getAllByTestId('connectors-no-private-node')).toHaveLength(1)
      expect(screen.getByTestId('connectors-paused').textContent).toBe('Paused')
    })

    it('says nothing about missing nodes once one qualifies, switch on or off', () => {
      h.privateAvailable = true
      render(<ConnectorsSection />)
      expect(screen.queryByTestId('connectors-no-private-node')).toBeNull()
      fireEvent.click(screen.getByTestId('connectors-private-switch'))
      expect(screen.queryByTestId('connectors-no-private-node')).toBeNull()
      expect(screen.queryByTestId('connectors-paused')).toBeNull()
    })
  })

  describe('the approval preferences', () => {
    it('are hidden until a connector is connected', async () => {
      render(<ConnectorsSection />)
      expect(screen.queryByTestId('connectors-approvals')).toBeNull()
      cleanup()
      h.hasConnectorConnection.mockResolvedValue(true)
      render(<ConnectorsSection />)
      expect(await screen.findByTestId('connectors-approvals')).toBeTruthy()
    })

    it('stay hidden with nothing connected, even with an every-chat allowance', () => {
      setTrustedEverywhere('linear', true)
      render(<ConnectorsSection />)
      expect(screen.queryByTestId('connectors-trusted-everywhere')).toBeNull()
    })

    it('default to ask ON, review OFF, and are live (no "Not active yet")', () => {
      connectFolder()
      render(<ConnectorsSection />)
      expect(screen.getByTestId('connectors-approval-ask').getAttribute('aria-checked')).toBe(
        'true',
      )
      expect(screen.getByTestId('connectors-approval-review').getAttribute('aria-checked')).toBe(
        'false',
      )
      expect(
        within(screen.getByTestId('connectors-approvals')).queryByText('Not active yet'),
      ).toBeNull()
    })

    it('list "always allowed in every chat" connectors, each removable', () => {
      setTrustedEverywhere('linear', true)
      setTrustedEverywhere('notion', true)
      connectFolder()
      render(<ConnectorsSection />)
      const list = screen.getByTestId('connectors-trusted-everywhere')
      expect(within(list).getByText('Linear')).toBeTruthy()
      fireEvent.click(screen.getByTestId('connectors-trusted-remove-linear'))
      expect(getConnectorSettings().trustedEverywhere).toEqual(['notion'])
      expect(screen.queryByTestId('connectors-trusted-linear')).toBeNull()
      fireEvent.click(screen.getByTestId('connectors-trusted-remove-notion'))
      expect(screen.queryByTestId('connectors-trusted-everywhere')).toBeNull()
    })

    it('persist per profile', () => {
      setActiveCredentialId('cred')
      connectFolder()
      const { unmount } = render(<ConnectorsSection />)
      fireEvent.click(screen.getByTestId('connectors-approval-ask'))
      fireEvent.click(screen.getByTestId('connectors-approval-review'))
      unmount()
      expect(getConnectorSettings()).toMatchObject({ askBeforeLookup: false, reviewResults: true })
      render(<ConnectorsSection />)
      expect(screen.getByTestId('connectors-approval-ask').getAttribute('aria-checked')).toBe(
        'false',
      )
      expect(screen.getByTestId('connectors-approval-review').getAttribute('aria-checked')).toBe(
        'true',
      )
      expect(getConnectorSettings('another-profile')).toMatchObject({
        askBeforeLookup: true,
        reviewResults: false,
      })
    })

    it('drop the operator from the review description once an attested node serves', () => {
      h.privateAvailable = true
      setConnectorSetting('privateConnectors', true)
      connectFolder()
      render(<ConnectorsSection />)
      expect(screen.getByText("Check what's sent before the model reads it.")).toBeTruthy()
      expect(screen.queryByText('Check what the operator will see.')).toBeNull()
    })
  })

  describe('the local folder', () => {
    it('offers Choose folder with the read-only line', () => {
      render(<ConnectorsSection />)
      const row = screen.getByTestId('connector-row-folder')
      expect(within(row).getByText('Notes or docs, indexed on this device.')).toBeTruthy()
      expect(within(row).getByText('Read-only. ZeroSignal never changes your files.')).toBeTruthy()
      fireEvent.click(within(row).getByRole('button', { name: 'Choose folder' }))
      expect(h.notes.controller.connect).toHaveBeenCalled()
    })

    it('shows the folder and its count, with the stats behind the chevron', () => {
      connectFolder()
      render(<ConnectorsSection />)
      const row = screen.getByTestId('connector-row-folder')
      expect(within(row).getByText('obsidian-vault')).toBeTruthy()
      expect(within(row).getByTestId('folder-summary').textContent).toBe('· 1,280 files')
      const toggle = within(row).getByTestId('folder-stats-toggle')
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      expect(within(row).queryByTestId('folder-stats')).toBeNull()
      fireEvent.click(toggle)
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      const stats = within(row).getByTestId('folder-stats')
      expect(stats.textContent).toBe('14 unsupported type38 MB index, encryptedindexed 2 min ago')
      expect(stats.parentElement?.id).toBe(toggle.getAttribute('aria-controls'))
      fireEvent.click(toggle)
      expect(within(row).queryByTestId('folder-stats')).toBeNull()
    })

    it('re-indexes from the ⋯ menu, not a button on the row', async () => {
      connectFolder()
      render(<ConnectorsSection />)
      const row = screen.getByTestId('connector-row-folder')
      expect(within(row).queryByRole('button', { name: 'Re-index' })).toBeNull()
      await openMenu(row, 'connector-menu-folder', 'Re-index')
      expect(h.notes.controller.reindex).toHaveBeenCalledWith('incremental')
    })

    it('still shows an indexing error with the stats folded', () => {
      h.notes.set({
        phase: 'ready',
        name: 'obsidian-vault',
        permission: 'granted',
        stats: stats(),
        error: 'Indexing failed.',
      })
      render(<ConnectorsSection />)
      expect(
        within(screen.getByTestId('connector-row-folder')).getByText('Indexing failed.'),
      ).toBeTruthy()
    })

    // Lapsed access keeps the stored state in view, with the way back beside it.
    it('keeps the folder and stats visible when access lapsed, and asks again', () => {
      h.notes.set({
        phase: 'needs-permission',
        name: 'obsidian-vault',
        permission: 'prompt',
        stats: stats(),
      })
      render(<ConnectorsSection />)
      const row = screen.getByTestId('connector-row-folder')
      expect(within(row).getByText('obsidian-vault')).toBeTruthy()
      expect(within(row).getByTestId('folder-stats')).toBeTruthy()
      expect(within(row).getByTestId('folder-read-only')).toBeTruthy()
      expect(within(row).getByTestId('folder-steer').textContent).toContain(
        'Chrome will ask again. Choose “Allow on every visit” so access lasts after a restart.',
      )
      fireEvent.click(within(row).getByRole('button', { name: 'Allow' }))
      expect(h.notes.controller.reconnect).toHaveBeenCalled()
    })

    // Desktop Brave can pick a folder once a flag is on: the row says how
    // instead of reading as unsupported (1a-v3-brave).
    it('on desktop Brave, says what Brave blocks and opens into the flag steps', async () => {
      h.braveDesktop = true
      h.notes.set({ capability: { supported: false, reason: 'no-picker' } })
      const writeText = vi.fn(async () => {})
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
      render(<ConnectorsSection />)
      const row = screen.getByTestId('connector-row-folder')
      expect(within(row).getByText('Local folder').className).toContain('text-foreground')
      expect(within(row).queryByText('Needs desktop Chrome or Edge.')).toBeNull()
      expect(within(row).queryAllByRole('button')).toHaveLength(1)
      const note = within(row).getByTestId('folder-brave-note')
      expect(note.textContent).toBe('Brave blocks folder access by default.How to turn it on')
      const toggle = within(note).getByRole('button', { name: 'How to turn it on' })
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      expect(within(row).queryByTestId('folder-brave-steps')).toBeNull()
      fireEvent.click(toggle)
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      const steps = within(row).getByTestId('folder-brave-steps')
      expect(steps.id).toBe(toggle.getAttribute('aria-controls'))
      expect(within(steps).getByTestId('folder-brave-flag').textContent).toBe(
        'brave://flags/#file-system-access-api',
      )
      expect(steps.textContent).toContain('Set File System Access API to Enabled.')
      expect(steps.textContent).toContain('Relaunch Brave, then come back to this page.')
      expect(steps.textContent).toContain('ZeroSignal can read only the folder you pick.')
      // Not a link: Brave won't open its own brave:// pages from a web page.
      expect(within(steps).queryByRole('link')).toBeNull()
      fireEvent.click(within(steps).getByTestId('folder-brave-flag-copy'))
      expect(writeText).toHaveBeenCalledWith('brave://flags/#file-system-access-api')
      expect(await within(steps).findByText('Copied')).toBeTruthy()
      fireEvent.click(toggle)
      expect(within(row).queryByTestId('folder-brave-steps')).toBeNull()
    })

    it('on Brave without the picker for another reason, stays unsupported', () => {
      h.braveDesktop = true
      h.notes.set({ capability: { supported: false, reason: 'handheld' } })
      render(<ConnectorsSection />)
      const row = screen.getByTestId('connector-row-folder')
      expect(within(row).getByText('Needs desktop Chrome or Edge.')).toBeTruthy()
      expect(within(row).queryByTestId('folder-brave-note')).toBeNull()
    })

    it('says which browsers can pick a folder', () => {
      h.notes.set({ capability: { supported: false, reason: 'handheld' } })
      render(<ConnectorsSection />)
      expect(
        within(screen.getByTestId('connector-row-folder')).getByText(
          'Needs desktop Chrome or Edge.',
        ),
      ).toBeTruthy()
    })
  })
})

describe('the disconnect confirms (1c)', () => {
  it.each(['linear', 'notion'] as const)(
    '%s confirms, and links where to remove ZeroSignal at the vendor',
    async (vendorId) => {
      h.hasConnectorConnection.mockResolvedValue(true)
      render(<ConnectorsSection />)
      const row = () => screen.getByTestId(`connector-row-${vendorId}`)
      const label = vendorId === 'linear' ? 'Linear' : 'Notion'
      await screen.findByTestId(`connector-menu-${vendorId}`)
      await openMenu(row(), `connector-menu-${vendorId}`, 'Disconnect')
      expect(within(row()).getByText(`Disconnect ${label}?`)).toBeTruthy()
      expect(within(row()).getByText('Chats keep what they already read.')).toBeTruthy()
      expect(row().textContent).toContain(`Also remove ZeroSignal in ${label}'s settings`)
      const link = within(row()).getByTestId(`connector-vendor-settings-${vendorId}`)
      expect(link.textContent).toBe(`${label}'s settings`)
      expect(link.getAttribute('href')).toBe(VENDOR_APP_SETTINGS[vendorId])
      expect(link.getAttribute('target')).toBe('_blank')
      expect(link.getAttribute('rel')).toBe('noopener noreferrer')
      expect(h.deleteConnectorConnection).not.toHaveBeenCalled()
      fireEvent.click(within(row()).getByRole('button', { name: 'Disconnect' }))
      await waitFor(() =>
        expect(h.deleteConnectorConnection).toHaveBeenCalledWith('cred', vendorId),
      )
    },
  )

  it('Cancel puts the row back without disconnecting', async () => {
    h.hasConnectorConnection.mockResolvedValue(true)
    render(<ConnectorsSection />)
    const row = () => screen.getByTestId('connector-row-linear')
    await screen.findByTestId('connector-menu-linear')
    await openMenu(row(), 'connector-menu-linear', 'Disconnect')
    fireEvent.click(within(row()).getByRole('button', { name: 'Cancel' }))
    expect(within(row()).getByText('Connected')).toBeTruthy()
    expect(h.deleteConnectorConnection).not.toHaveBeenCalled()
  })

  it('goes back to the row once the disconnect lands', async () => {
    h.hasConnectorConnection.mockResolvedValue(true)
    render(<ConnectorsSection />)
    const row = () => screen.getByTestId('connector-row-linear')
    await screen.findByTestId('connector-menu-linear')
    await openMenu(row(), 'connector-menu-linear', 'Disconnect')
    h.hasConnectorConnection.mockResolvedValue(false)
    fireEvent.click(within(row()).getByRole('button', { name: 'Disconnect' }))
    expect(within(row()).getByRole('button', { name: 'Disconnect' })).toHaveProperty(
      'disabled',
      true,
    )
    expect(within(row()).getByRole('button', { name: 'Cancel' })).toHaveProperty('disabled', true)
    await waitFor(() => expect(within(row()).getByText('Not connected')).toBeTruthy())
    expect(within(row()).queryByText('Disconnect Linear?')).toBeNull()
  })

  // A failed delete leaves the connection as it was.
  it('a failed disconnect puts the connected row back, not the confirm', async () => {
    h.notes.controller.disconnect.mockRejectedValueOnce(new Error('locked'))
    connectFolder()
    render(<ConnectorsSection />)
    const row = () => screen.getByTestId('connector-row-folder')
    await openMenu(row(), 'connector-menu-folder', 'Disconnect')
    fireEvent.click(within(row()).getByRole('button', { name: 'Disconnect' }))
    await waitFor(() => expect(within(row()).getByTestId('connector-menu-folder')).toBeTruthy())
    expect(within(row()).queryByText('Disconnect Local folder?')).toBeNull()
  })

  it('drops a confirm left open when the connector is disconnected elsewhere', async () => {
    connectFolder()
    render(<ConnectorsSection />)
    const row = () => screen.getByTestId('connector-row-folder')
    await openMenu(row(), 'connector-menu-folder', 'Disconnect')
    expect(within(row()).getByText('Disconnect Local folder?')).toBeTruthy()
    act(() => h.notes.set({ phase: 'none', name: null, stats: null }))
    expect(within(row()).getByRole('button', { name: 'Choose folder' })).toBeTruthy()
    act(() => connectFolder())
    expect(within(row()).queryByText('Disconnect Local folder?')).toBeNull()
    expect(within(row()).getByTestId('connector-menu-folder')).toBeTruthy()
  })

  it('Google Drive has no vendor line while its token can still be revoked', async () => {
    h.drive.set({ connected: true, picked: [] })
    render(<ConnectorsSection />)
    const row = () => screen.getByTestId('connector-row-drive')
    await openMenu(row(), 'connector-menu-drive', 'Disconnect')
    expect(within(row()).getByText('Disconnect Google Drive?')).toBeTruthy()
    expect(row().textContent).not.toContain('Also remove ZeroSignal')
    expect(within(row()).queryByRole('link')).toBeNull()
  })

  it('Google Drive links the Google Account once the token can no longer be revoked', async () => {
    h.drive.session.revokesOnDisconnect.mockReturnValue(false)
    h.drive.set({ connected: true, picked: [] })
    render(<ConnectorsSection />)
    const row = () => screen.getByTestId('connector-row-drive')
    await openMenu(row(), 'connector-menu-drive', 'Disconnect')
    expect(row().textContent).toContain('Also remove ZeroSignal in your Google Account')
    const link = within(row()).getByTestId('connector-vendor-settings-drive')
    expect(link.textContent).toBe('your Google Account')
    expect(link.getAttribute('href')).toBe('https://myaccount.google.com/connections')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toBe('noopener noreferrer')
  })

  it('the local folder confirms before deleting its index', async () => {
    connectFolder()
    render(<ConnectorsSection />)
    const row = () => screen.getByTestId('connector-row-folder')
    await openMenu(row(), 'connector-menu-folder', 'Disconnect')
    expect(h.notes.controller.disconnect).not.toHaveBeenCalled()
    expect(within(row()).getByText('Disconnect Local folder?')).toBeTruthy()
    expect(
      within(row()).getByText(
        "Deletes the folder's index on this device. Your files stay as they are.",
      ),
    ).toBeTruthy()
    expect(FOLDER_DISCONNECT_COPY).toBe(
      "Deletes the folder's index on this device. Your files stay as they are.",
    )
    expect(row().textContent).not.toContain('Also remove ZeroSignal')
    fireEvent.click(within(row()).getByRole('button', { name: 'Disconnect' }))
    await waitFor(() => expect(h.notes.controller.disconnect).toHaveBeenCalledTimes(1))
  })

  it('on a phone, puts Cancel and Disconnect under the text as a 44px pair', async () => {
    h.mobile = true
    connectFolder()
    render(<ConnectorsSection />)
    const row = () => screen.getByTestId('connector-row-folder')
    await openMenu(row(), 'connector-menu-folder', 'Disconnect')
    const cancel = within(row()).getByRole('button', { name: 'Cancel' })
    const pair = cancel.parentElement!
    expect(pair.className).toContain('grid-cols-2')
    expect(within(pair).getByRole('button', { name: 'Disconnect' }).className).toContain('h-11')
    expect(cancel.className).toContain('h-11')
  })
})

describe('the folder stats line', () => {
  it('says how far indexing got when it stopped at the file cap', () => {
    render(
      <FolderStatsLine
        stats={stats({
          notes: 10_000,
          stopped: 'notes',
          skipped: { ...emptySkipCounts(), hidden: 9, type: 40, size: 2, name: 1 },
        })}
      />,
    )
    const line = screen.getByTestId('folder-stats')
    expect(line.textContent).toContain('Indexed the first 10,000 files')
    expect(line.textContent).toContain('40 unsupported type')
  })

  it('counts the documents that gave no text, by reason', () => {
    render(
      <FolderStatsLine
        stats={stats({
          skipped: { ...emptySkipCounts(), notext: 12, failed: 2, timeout: 1, budget: 30 },
        })}
      />,
    )
    const text = screen.getByTestId('folder-stats').textContent
    expect(text).toContain('12 scanned documents (no text)')
    expect(text).toContain("2 couldn't be read")
    expect(text).toContain('1 took too long to read')
    expect(text).toContain('30 over the index limit')
    render(<FolderStatsLine stats={stats({ skipped: { ...emptySkipCounts(), notext: 1 } })} />)
    expect(screen.getAllByTestId('folder-stats')[1].textContent).toContain(
      '1 scanned document (no text)',
    )
  })

  // Saved by phase 1, before these reasons existed: shown until the next index.
  it('reads stats saved before documents were indexed', () => {
    const {
      notext: _n,
      failed: _f,
      timeout: _t,
      budget: _b,
      ...phase1
    } = {
      ...emptySkipCounts(),
      type: 3,
    }
    render(<FolderStatsLine stats={stats({ skipped: phase1 as never })} />)
    const text = screen.getByTestId('folder-stats').textContent
    expect(text).toContain('3 unsupported type')
    expect(text).not.toContain('undefined')
    expect(text).not.toContain('NaN')
  })

  it('says the scan stopped, and to choose a smaller folder', () => {
    render(<FolderStatsLine stats={stats({ notes: 812, stopped: 'scan', visited: 50_000 })} />)
    expect(screen.getByTestId('folder-stats').textContent).toContain(
      'Stopped after scanning 50,000 items. Choose a smaller folder.',
    )
  })

  it('counts each skip reason and the secrets redacted, and leaves out the zeros', () => {
    render(
      <FolderStatsLine
        stats={stats({
          skipped: {
            ...emptySkipCounts(),
            hidden: 5,
            ignored: 412,
            dependency: 3,
            secret: 2,
            code: 1480,
            type: 0,
          },
          redacted: 1,
        })}
      />,
    )
    const text = screen.getByTestId('folder-stats').textContent
    expect(text).toContain('1,480 code files')
    expect(text).toContain('412 ignored (.gitignore)')
    expect(text).toContain('3 dependency folders')
    expect(text).toContain('2 key files skipped')
    expect(text).toContain('1 secret redacted')
    expect(text).not.toContain('unsupported')
    expect(text).not.toContain('Stopped')
  })
})

describe('the folder subtitle', () => {
  it('names the profile for a project, and says code is not searched yet', () => {
    h.notes.set({
      phase: 'ready',
      name: 'hayai-client',
      permission: 'granted',
      stats: stats({
        notes: 212,
        profile: 'project',
        skipped: { ...emptySkipCounts(), code: 1480 },
      }),
    })
    render(<ConnectorsSection />)
    expect(screen.getByTestId('folder-summary').textContent).toBe(
      '· project · 212 files (code not searched yet)',
    )
  })

  it('leaves the code note off a mixed folder with no code counted', () => {
    h.notes.set({
      phase: 'ready',
      name: 'notes-and-code',
      permission: 'granted',
      stats: stats({ notes: 1, profile: 'mixed' }),
    })
    render(<ConnectorsSection />)
    expect(screen.getByTestId('folder-summary').textContent).toBe('· mixed · 1 file')
  })
})

describe('the folder while indexing', () => {
  it('counts the files done, and fills the bar to match', () => {
    h.notes.set({
      phase: 'indexing',
      name: 'Papers',
      permission: 'granted',
      progress: { done: 312, total: 1040 },
    })
    render(<ConnectorsSection />)
    const row = screen.getByTestId('connector-row-folder')
    expect(within(row).getByTestId('folder-progress').textContent).toBe(' · 312 of 1,040 files')
    const bar = row.querySelector('[aria-hidden="true"] > div') as HTMLElement
    expect(bar.style.width).toBe('30%')
  })

  it('pulses until the walk knows how many files there are', () => {
    h.notes.set({ phase: 'indexing', name: 'Papers', permission: 'granted', progress: null })
    render(<ConnectorsSection />)
    const row = screen.getByTestId('connector-row-folder')
    expect(within(row).queryByTestId('folder-progress')).toBeNull()
    expect(row.querySelector('.animate-pulse')).not.toBeNull()
  })

  it('says one file in the singular', () => {
    h.notes.set({
      phase: 'indexing',
      name: 'One',
      permission: 'granted',
      progress: { done: 0, total: 1 },
    })
    render(<ConnectorsSection />)
    expect(screen.getByTestId('folder-progress').textContent).toBe(' · 0 of 1 file')
  })
})
