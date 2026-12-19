/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'

vi.mock('../../persistence/mirror/engine', () => ({
  disconnectMirror: vi.fn(async () => undefined),
  reconnectFolder: vi.fn(async () => undefined),
  syncNow: vi.fn(async () => undefined),
}))

// The wizard itself is exercised by `-sync.test.tsx`; what matters here is
// that the card opens the real dialog, through the real provider, carrying the
// entry the action promised. Stubbing it keeps the session, the router and the
// mirror engine out of a test about three buttons.
vi.mock('../../sync/sync-wizard', () => ({
  SyncWizard: ({ entry }: { entry: unknown }) => (
    <div data-testid="sync-wizard-stub" data-entry={JSON.stringify(entry)} />
  ),
}))

import { SyncStatusCard } from './sync-status-card'
import { SyncSetupProvider } from '../../sync/sync-setup-context'
import { disconnectMirror, reconnectFolder, syncNow } from '../../persistence/mirror/engine'
import { setMirrorStatus, resetMirrorStatus } from '../../persistence/mirror/status'
import type { MirrorStatus } from '../../persistence/mirror/status'

const disconnect = vi.mocked(disconnectMirror)
const reconnect = vi.mocked(reconnectFolder)
const check = vi.mocked(syncNow)

beforeEach(() => {
  resetMirrorStatus()
  disconnect.mockClear()
  reconnect.mockClear()
  check.mockClear()
})

afterEach(cleanup)

async function mount(status: Partial<MirrorStatus>) {
  act(() => setMirrorStatus(status))
  let utils!: ReturnType<typeof render>
  await act(async () => {
    utils = render(
      <SyncSetupProvider>
        <SyncStatusCard />
      </SyncSetupProvider>,
    )
  })
  return utils
}

/** The entry the dialog was opened with, read off the stubbed wizard. */
function openedEntry(): unknown {
  const stub = document.querySelector('[data-testid="sync-wizard-stub"]')
  if (!stub) throw new Error('the sync dialog did not open')
  return JSON.parse(stub.getAttribute('data-entry') ?? 'null')
}

describe('SyncStatusCard — the three states', () => {
  it('offers setup when nothing is connected, and opens the wizard at the start', async () => {
    const { getByTestId, getByText } = await mount({ phase: 'idle' })
    expect(getByText('Your chats stay on this device.')).toBeTruthy()
    expect(document.querySelector('[data-testid="sync-wizard-stub"]')).toBeNull()

    fireEvent.click(getByTestId('settings-storage-sync-setup'))
    expect(openedEntry()).toEqual({ lane: null, step: 'choose' })
  })

  it('names the target and says how much is in it when connected', async () => {
    const { getByTestId } = await mount({
      phase: 'active',
      connected: true,
      backend: 's3',
      targetName: 'zs-k3v9m2qp',
      mirrored: { conversations: 12, messages: 340 },
    })
    expect(getByTestId('settings-storage-sync-target').textContent).toContain('zs-k3v9m2qp')
    expect(getByTestId('settings-storage-sync-status').textContent).toContain('12 chats')
  })

  it('carries the paused sentence when sync has stopped', async () => {
    const { getByTestId } = await mount({
      phase: 'paused',
      connected: true,
      backend: 's3',
      targetName: 'zs-k3v9m2qp',
      pausedReason: 'permission-lapsed',
    })
    expect(getByTestId('settings-storage-sync-paused').textContent).toContain(
      'refusing these credentials',
    )
  })

  it('reads connected from the flag, never from the phase', async () => {
    // `paused` is also where a FAILED connection attempt lands. Inferring
    // connection from the phase renders a bucket that was never reached as
    // though it were connected, complete with a name and a Disconnect button.
    const { queryByTestId, getByTestId } = await mount({
      phase: 'paused',
      connected: false,
      backend: 's3',
      pausedReason: 'permission-lapsed',
    })
    expect(queryByTestId('settings-storage-sync-target')).toBeNull()
    expect(queryByTestId('settings-storage-sync-disconnect')).toBeNull()
    expect(getByTestId('settings-storage-sync-setup')).toBeTruthy()
  })
})

describe('SyncStatusCard — where Fix goes', () => {
  it('sends refused bucket credentials to the Keys step, seeded from the connection', async () => {
    const { getByTestId } = await mount({
      phase: 'paused',
      connected: true,
      backend: 's3',
      pausedReason: 'permission-lapsed',
    })
    fireEvent.click(getByTestId('settings-storage-sync-fix'))
    // `seedFromStored` is what fills the bucket and the access key id — and,
    // per amendment 1, what deliberately leaves the secret empty.
    expect(openedEntry()).toEqual({ lane: 'repair-keys', step: 'keys', seedFromStored: true })
  })

  it('sends a CORS refusal to the Console step, where the rule is applied', async () => {
    const { getByTestId } = await mount({
      phase: 'paused',
      connected: true,
      backend: 's3',
      pausedReason: 'bucket-blocked',
    })
    fireEvent.click(getByTestId('settings-storage-sync-fix'))
    expect(openedEntry()).toEqual({ lane: 'repair-cors', step: 'cors', seedFromStored: true })
  })

  it('reconnects a folder in place rather than opening a wizard step', async () => {
    // A lapsed folder permission is a browser prompt, which has to be raised
    // from a real click here. There is no step that would help.
    const { getByTestId, queryByTestId } = await mount({
      phase: 'paused',
      connected: true,
      backend: 'fs-access',
      pausedReason: 'permission-lapsed',
    })
    expect(queryByTestId('settings-storage-sync-fix')).toBeNull()
    await act(async () => {
      fireEvent.click(getByTestId('settings-storage-sync-reconnect'))
    })
    expect(reconnect).toHaveBeenCalled()
  })

  it('offers Check now for a reason no step can fix', async () => {
    // The network, a full bucket, another tab holding the lock: a Fix that
    // opened a wizard step would lead nowhere.
    const { getByTestId } = await mount({
      phase: 'paused',
      connected: true,
      backend: 's3',
      pausedReason: 'folder-unreachable',
    })
    await act(async () => {
      fireEvent.click(getByTestId('settings-storage-sync-refresh'))
    })
    expect(check).toHaveBeenCalled()
  })
})

describe('SyncStatusCard — handing over to the next device', () => {
  it('offers it for a bucket, whose whole configuration is one string', async () => {
    const { getByTestId } = await mount({
      phase: 'active',
      connected: true,
      backend: 's3',
      targetName: 'zs-k3v9m2qp',
    })
    fireEvent.click(getByTestId('settings-storage-sync-another-device'))
    // No seed: the Done screen reads the stored connection itself, behind a
    // passkey, rather than being handed a draft.
    expect(openedEntry()).toEqual({ lane: 'bucket', step: 'done' })
  })

  it('does not offer it for a folder, which has nothing to hand over', async () => {
    // A folder's second device is set up by the sync client that owns it.
    const { queryByTestId } = await mount({
      phase: 'active',
      connected: true,
      backend: 'fs-access',
      targetName: '~/Dropbox/ZeroSignal',
    })
    expect(queryByTestId('settings-storage-sync-another-device')).toBeNull()
  })
})

describe('SyncStatusCard — disconnecting', () => {
  it('confirms before it disconnects', async () => {
    const { getByTestId } = await mount({
      phase: 'active',
      connected: true,
      backend: 's3',
      targetName: 'zs-k3v9m2qp',
    })
    fireEvent.click(getByTestId('settings-storage-sync-disconnect'))
    await waitFor(() =>
      expect(getByTestId('settings-storage-sync-disconnect-confirm')).toBeTruthy(),
    )
    expect(disconnect).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.click(getByTestId('settings-storage-sync-disconnect-confirm'))
    })
    expect(disconnect).toHaveBeenCalled()
  })

  it('carries the “already saved” sentence into the confirm', async () => {
    // The question every user has at that button is whether stopping deletes
    // what is already there. It used to sit permanently under the old control;
    // the confirm is the moment it is actually being asked.
    const { getByTestId } = await mount({
      phase: 'active',
      connected: true,
      backend: 's3',
      targetName: 'zs-k3v9m2qp',
    })
    fireEvent.click(getByTestId('settings-storage-sync-disconnect'))
    await waitFor(() =>
      expect(getByTestId('settings-storage-sync-disconnect-body').textContent).toContain(
        'leaves everything already saved exactly as it is',
      ),
    )
  })
})
