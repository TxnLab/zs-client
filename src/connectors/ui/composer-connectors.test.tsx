import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  entries: {} as Record<string, unknown>,
  reconnect: vi.fn(async () => {}),
  drive: {
    pickFiles: vi.fn(),
    preload: vi.fn(),
    sendGesture: vi.fn(),
  },
  toolsView: { drive: { status: 'ready' } } as Record<string, { status: string }>,
}))

vi.mock('./use-connections', () => ({
  useConnectorConnections: () => ({ loaded: true, entries: h.entries, key: null }),
}))
vi.mock('../folder/folder.ts', () => ({ folderController: () => ({ reconnect: h.reconnect }) }))
vi.mock('../drive/session.ts', () => ({ driveSession: () => h.drive }))
vi.mock('../chat-connectors.ts', () => ({
  connectorToolsStore: { getView: () => h.toolsView },
}))

import { OPEN_SETTINGS_EVENT } from '../../chat/settings-open-signal'
import type { ChatVendorId } from '../chat-allowlist.ts'
import {
  ConnectorChips,
  ConnectorPlusMenu,
  ConnectorRefusalCard,
  ConnectorsThreadLine,
  driveSendGesture,
} from './composer-connectors'

function entry(vendorId: ChatVendorId, over: Record<string, unknown> = {}) {
  const label = {
    linear: 'Linear',
    notion: 'Notion',
    drive: 'Google Drive',
    folder: 'Local folder',
  }[vendorId]
  return {
    vendorId,
    label,
    name: null,
    detail: null,
    connected: true,
    needsReconnect: false,
    ...over,
  }
}

function connectEntries(over: Partial<Record<ChatVendorId, Record<string, unknown>>> = {}) {
  h.entries = {
    linear: entry('linear', over.linear),
    notion: entry('notion', over.notion),
    drive: entry('drive', { connected: false, ...over.drive }),
    folder: entry('folder', { name: 'obsidian-vault', ...over.folder }),
  }
}

function openMenu(props: Partial<Parameters<typeof ConnectorPlusMenu>[0]> = {}) {
  const onActiveChange = vi.fn()
  const onAttachFile = vi.fn()
  const onSwitchModel = vi.fn()
  render(
    <ConnectorPlusMenu
      trigger={<button type="button">+</button>}
      active={[]}
      onActiveChange={onActiveChange}
      onAttachFile={onAttachFile}
      unavailable={null}
      modelId="deepseek/deepseek-v4.1-flash"
      onSwitchModel={onSwitchModel}
      {...props}
    />,
  )
  const trigger = screen.getByRole('button', { name: '+' })
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false })
  return { onActiveChange, onAttachFile, onSwitchModel, menu: screen.getByTestId('plus-menu') }
}

beforeEach(() => {
  connectEntries()
  h.reconnect.mockClear()
  vi.clearAllMocks()
  h.toolsView = { drive: { status: 'ready' } }
})
afterEach(() => cleanup())

describe('the + menu', () => {
  it('lists Attach file, each connected connector, Manage connectors and the web-search footer', () => {
    connectEntries({ notion: { connected: false } })
    const { menu } = openMenu()
    expect(within(menu).getByText('Attach file')).toBeTruthy()
    expect(within(menu).getByText('Use in this chat')).toBeTruthy()
    expect(within(menu).getByTestId('plus-menu-row-linear')).toBeTruthy()
    expect(within(menu).queryByTestId('plus-menu-row-notion')).toBeNull()
    expect(within(menu).getByTestId('plus-menu-row-folder').textContent).toContain('obsidian-vault')
    expect(within(menu).getByText('Manage connectors')).toBeTruthy()
    expect(within(menu).getByText('Web search is off in chats that use connectors.')).toBeTruthy()
    expect(document.getElementById(menu.getAttribute('aria-describedby') ?? '')?.textContent).toBe(
      'Web search is off in chats that use connectors.',
    )
    expect(within(menu).getByTestId('plus-menu-row-linear').getAttribute('role')).toBe(
      'menuitemcheckbox',
    )
  })

  describe('Google Drive', () => {
    it('is a switch like any connector, and switching it on loads Google sign-in', () => {
      connectEntries({ drive: { connected: true } })
      const { menu, onActiveChange } = openMenu()
      const row = within(menu).getByTestId('plus-menu-row-drive')
      expect(row.textContent).toBe('Google Drive')
      fireEvent.click(row)
      expect(onActiveChange).toHaveBeenCalledWith(['drive'])
      expect(h.drive.preload).toHaveBeenCalledTimes(1)
    })

    it('switching another connector on loads nothing of Google', () => {
      connectEntries({ drive: { connected: true } })
      const { menu } = openMenu()
      fireEvent.click(within(menu).getByTestId('plus-menu-row-linear'))
      expect(h.drive.preload).not.toHaveBeenCalled()
    })

    it('offers Pick files from Google Drive when connected, from the click', () => {
      connectEntries({ drive: { connected: true } })
      const { menu } = openMenu()
      fireEvent.click(within(menu).getByTestId('plus-menu-drive-pick'))
      expect(h.drive.pickFiles).toHaveBeenCalledTimes(1)
    })

    it('offers no Pick files when not connected, or while it needs reconnecting', () => {
      const { menu } = openMenu()
      expect(within(menu).queryByTestId('plus-menu-drive-pick')).toBeNull()
      cleanup()
      connectEntries({ drive: { connected: true, needsReconnect: true } })
      const again = openMenu()
      expect(within(again.menu).queryByTestId('plus-menu-drive-pick')).toBeNull()
    })

    it("Send's renewal resets this tab's tools only after a refused call", () => {
      driveSendGesture()
      expect(h.drive.sendGesture).toHaveBeenLastCalledWith({ resetTools: false })
      h.toolsView = { drive: { status: 'needs-reconnect' } }
      driveSendGesture()
      expect(h.drive.sendGesture).toHaveBeenLastCalledWith({ resetTools: true })
    })
  })

  // Nothing to switch on: just the two actions, no section, reasons or footer.
  // The folder's profile, under its name: the user sees what a chat will search.
  it('shows the folder’s summary under its name once indexed', () => {
    connectEntries({
      folder: { name: 'hayai-client', detail: 'project · 212 files (code not searched yet)' },
    })
    const { menu } = openMenu()
    const row = within(menu).getByTestId('plus-menu-row-folder')
    expect(row.textContent).toContain('hayai-client')
    const detail = within(row).getByTestId('plus-menu-detail-folder')
    expect(detail.textContent).toBe('project · 212 files (code not searched yet)')
    // Wraps rather than cutting off "(code not searched yet)" in a narrow menu.
    expect(detail.className).not.toContain('truncate')
    expect(detail.className).toContain('whitespace-normal')
    // Hosted connectors have no summary line.
    expect(within(menu).queryByTestId('plus-menu-detail-linear')).toBeNull()
  })

  it('shows the summary on a folder that needs reconnecting too', () => {
    connectEntries({ folder: { needsReconnect: true, detail: '1,280 files' } })
    const { menu } = openMenu()
    expect(within(menu).getByTestId('plus-menu-detail-folder').textContent).toBe('1,280 files')
    expect(within(menu).getByTestId('plus-menu-row-folder').textContent).toContain('Reconnect')
  })

  it('shows only Attach file and Manage connectors when nothing is connected', () => {
    connectEntries({
      linear: { connected: false },
      notion: { connected: false },
      folder: { connected: false },
    })
    for (const unavailable of [null, 'model', 'private-no-node'] as const) {
      const { menu } = openMenu({ unavailable })
      expect(
        within(menu)
          .getAllByRole('menuitem')
          .map((i) => i.textContent),
      ).toEqual(['Attach file', 'Manage connectors'])
      expect(menu.textContent).not.toContain('Use in this chat')
      expect(menu.textContent).not.toContain('Web search is off')
      expect(within(menu).queryByTestId('plus-menu-unavailable')).toBeNull()
      expect(menu.getAttribute('aria-describedby')).toBeNull()
      cleanup()
    }
  })

  it('switches a connector on or off for this chat, in the fixed vendor order', () => {
    const { menu, onActiveChange } = openMenu({ active: ['folder'] })
    const linear = within(menu).getByTestId('plus-menu-row-linear')
    expect(linear.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(linear)
    expect(onActiveChange).toHaveBeenLastCalledWith(['linear', 'folder'])
    // The menu stays open for the next switch.
    expect(screen.getByTestId('plus-menu')).toBeTruthy()
    fireEvent.click(within(screen.getByTestId('plus-menu')).getByTestId('plus-menu-row-folder'))
    expect(onActiveChange).toHaveBeenLastCalledWith([])
  })

  it('attaches a file from the menu', () => {
    const { menu, onAttachFile } = openMenu()
    fireEvent.click(within(menu).getByTestId('plus-menu-attach'))
    expect(onAttachFile).toHaveBeenCalled()
  })

  it('opens Settings on Connectors from Manage connectors', () => {
    const seen = vi.fn()
    window.addEventListener(OPEN_SETTINGS_EVENT, seen)
    const { menu } = openMenu()
    fireEvent.click(within(menu).getByTestId('plus-menu-manage'))
    window.removeEventListener(OPEN_SETTINGS_EVENT, seen)
    expect((seen.mock.calls[0][0] as CustomEvent).detail).toBe('connectors')
  })

  // 5b left: said where you'd turn a connector on, and nowhere else.
  it('says a model that cannot use connectors, with Switch model instead of the switches', () => {
    const { menu, onSwitchModel } = openMenu({
      unavailable: 'model',
      modelId: 'google/gemini-3.8-flash',
    })
    expect(within(menu).getByTestId('plus-menu-unavailable').textContent).toContain(
      'Not available with gemini-3.8-flash.',
    )
    expect(within(menu).queryByTestId('plus-menu-row-linear')).toBeNull()
    // Arrowing to the button reads the reason too.
    const button = within(menu).getByRole('menuitem', { name: 'Switch model' })
    const reason = document.getElementById(button.getAttribute('aria-describedby') ?? '')
    expect(reason?.textContent).toContain('Not available with gemini-3.8-flash.')
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Switch model' }))
    expect(onSwitchModel).toHaveBeenCalled()
  })

  it('says this model’s node doesn’t qualify, with Switch model', () => {
    const { menu } = openMenu({ unavailable: 'private-other-node' })
    expect(within(menu).getByTestId('plus-menu-unavailable').textContent).toBe(
      "Connectors are set to attested nodes only, and this model's node doesn't qualify." +
        'Switch model',
    )
    expect(within(menu).queryByTestId('plus-menu-row-linear')).toBeNull()
  })

  it('says no attested node can run them, with Connector settings (5c)', () => {
    const { menu } = openMenu({ unavailable: 'private-no-node' })
    expect(within(menu).getByTestId('plus-menu-unavailable').textContent).toContain(
      'Connectors are set to attested nodes only, and no attested node can run them right now.',
    )
    expect(within(menu).getByRole('menuitem', { name: 'Connector settings' })).toBeTruthy()
    expect(within(menu).queryByTestId('plus-menu-row-linear')).toBeNull()
  })

  // Stays listed, with the way back; the folder's permission prompt needs the
  // click it comes from.
  it('offers Reconnect for a connector that needs it', () => {
    connectEntries({ folder: { needsReconnect: true } })
    const { menu, onActiveChange } = openMenu({ active: ['folder'] })
    const row = within(menu).getByTestId('plus-menu-row-folder')
    expect(row.textContent).toContain('Reconnect')
    fireEvent.click(row)
    expect(h.reconnect).toHaveBeenCalled()
    expect(onActiveChange).not.toHaveBeenCalled()
  })

  it('sends a hosted connector that needs reconnecting to Settings', () => {
    connectEntries({ linear: { needsReconnect: true } })
    const seen = vi.fn()
    window.addEventListener(OPEN_SETTINGS_EVENT, seen)
    const { menu } = openMenu()
    fireEvent.click(within(menu).getByTestId('plus-menu-row-linear'))
    window.removeEventListener(OPEN_SETTINGS_EVENT, seen)
    expect(seen).toHaveBeenCalled()
    expect(h.reconnect).not.toHaveBeenCalled()
  })
})

describe('the connector chips', () => {
  it('show the connectors on in this chat, each removable', () => {
    const onRemove = vi.fn()
    render(<ConnectorChips active={['linear', 'folder']} onRemove={onRemove} paused={false} />)
    expect(screen.getByTestId('connector-chip-linear').textContent).toContain('Linear')
    expect(screen.getByTestId('connector-chip-folder').textContent).toContain('obsidian-vault')
    fireEvent.click(screen.getByRole('button', { name: 'Stop using Linear in this chat' }))
    expect(onRemove).toHaveBeenCalledWith('linear')
  })

  it('leave out a connector that is no longer connected', () => {
    connectEntries({ notion: { connected: false } })
    render(<ConnectorChips active={['notion']} onRemove={vi.fn()} paused={false} />)
    expect(screen.queryByTestId('connector-chips')).toBeNull()
  })

  // 5b right: the chip stays, dashed, with the reason.
  it('read "paused" when the model or Private connectors keeps them off', () => {
    render(<ConnectorChips active={['linear']} onRemove={vi.fn()} paused />)
    const chip = screen.getByTestId('connector-chip-linear')
    expect(chip.textContent).toContain('Linear· paused')
    expect(chip.getAttribute('data-paused')).toBe('true')
  })

  it('read "needs reconnecting" for one that does, still in the chat', () => {
    connectEntries({ folder: { needsReconnect: true } })
    render(<ConnectorChips active={['folder']} onRemove={vi.fn()} paused={false} />)
    const chip = screen.getByTestId('connector-chip-folder')
    expect(chip.textContent).toContain('· needs reconnecting')
    expect(chip.getAttribute('data-paused')).toBe('true')
  })
})

describe('the in-thread withheld states', () => {
  it('say web search is off from here on, with New chat (5a)', () => {
    const onNewChat = vi.fn()
    render(<ConnectorsThreadLine onNewChat={onNewChat} />)
    expect(screen.getByTestId('connectors-web-off-line').textContent).toBe(
      'Web search is off from here on: this chat used connectors·New chat',
    )
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
    expect(onNewChat).toHaveBeenCalled()
  })

  // 5d: one card, the way out, no Retry.
  it('refuse a tainted turn with Continue in a new chat and no Retry', () => {
    const onContinue = vi.fn()
    render(<ConnectorRefusalCard privateNodeAvailable={false} onContinue={onContinue} />)
    const card = screen.getByTestId('connector-refusal-card')
    expect(card.textContent).toContain('This chat can only continue on an attested node.')
    expect(card.textContent).toContain(
      'It used connectors, which are set to attested nodes only, and no node that can run connectors qualifies right now. Nothing was sent or charged.',
    )
    expect(within(card).queryByRole('button', { name: /retry/i })).toBeNull()
    expect(
      within(card)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Continue in a new chat', 'Connector settings'])
    fireEvent.click(within(card).getByRole('button', { name: 'Continue in a new chat' }))
    expect(onContinue).toHaveBeenCalled()
  })

  // Unchecked isn't a judgement: say so, whatever the availability says, and
  // lead with Try again.
  it('say the key hasn’t been checked yet on a pending refusal, with Try again', () => {
    const onRetry = vi.fn()
    for (const available of [false, true]) {
      cleanup()
      render(
        <ConnectorRefusalCard
          privateNodeAvailable={available}
          pending
          onRetry={onRetry}
          onContinue={vi.fn()}
        />,
      )
      const card = screen.getByTestId('connector-refusal-card')
      expect(card.textContent).toContain('This chat can only continue on an attested node.')
      expect(card.textContent).toContain(
        "It used connectors, which are set to attested nodes only, and this node's key hasn't been checked yet. Nothing was sent or charged. Try again in a moment.",
      )
      expect(
        within(card)
          .getAllByRole('button')
          .map((b) => b.textContent),
      ).toEqual(['Try again', 'Continue in a new chat', 'Connector settings'])
    }
    fireEvent.click(screen.getByTestId('connector-refusal-retry'))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('say it is this node when an attested node exists', () => {
    render(<ConnectorRefusalCard privateNodeAvailable onContinue={vi.fn()} />)
    expect(screen.getByTestId('connector-refusal-card').textContent).toContain(
      "It used connectors, which are set to attested nodes only, and this node doesn't qualify. Nothing was sent or charged.",
    )
  })
})
