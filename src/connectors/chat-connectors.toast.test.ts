import { afterEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  toast: vi.fn(),
  reconnect: vi.fn(async () => {}),
}))
vi.mock('sonner', () => ({ toast: h.toast }))
vi.mock('./folder/folder.ts', () => ({
  folderController: () => ({ view: () => ({ name: 'obsidian-vault' }), reconnect: h.reconnect }),
}))

import { OPEN_SETTINGS_EVENT } from '../chat/settings-open-signal.ts'
import { showReconnectToast } from './chat-connectors.ts'

type ToastOpts = { id: string; description: string; action: { label: string; onClick: () => void } }
const last = () => h.toast.mock.calls.at(-1) as [string, ToastOpts]

afterEach(() => vi.clearAllMocks())

describe('the reconnect toast', () => {
  it('names a hosted connector and sends the user to Settings → Connectors', async () => {
    const seen = vi.fn()
    window.addEventListener(OPEN_SETTINGS_EVENT, seen)
    showReconnectToast('linear', 'Linear')
    const [title, opts] = last()
    expect(title).toBe('Linear needs reconnecting')
    expect(opts.description).toBe("Chats can't use Linear until you reconnect.")
    expect(opts.action.label).toBe('Reconnect')
    opts.action.onClick()
    await vi.waitFor(() => expect(seen).toHaveBeenCalled())
    window.removeEventListener(OPEN_SETTINGS_EVENT, seen)
    expect((seen.mock.calls[0][0] as CustomEvent).detail).toBe('connectors')
  })

  it('names the folder and asks for access again straight from the click', async () => {
    showReconnectToast('folder', 'Local folder')
    await vi.waitFor(() => expect(h.toast).toHaveBeenCalled())
    const [title, opts] = last()
    expect(title).toBe('Local folder needs reconnecting')
    expect(opts.description).toBe("Chats can't read obsidian-vault until you allow access again.")
    opts.action.onClick()
    expect(h.reconnect).toHaveBeenCalled()
  })

  it('says a Google Drive sign-in lapsed and the picked files are kept', () => {
    showReconnectToast('drive', 'Google Drive')
    const [title, opts] = last()
    expect(title).toBe('Google Drive needs reconnecting')
    expect(opts.description).toBe('Signed out of Google. Your picked files are kept.')
  })

  it('never links to the dev page', async () => {
    const open = vi.spyOn(window, 'open')
    showReconnectToast('notion', 'Notion')
    last()[1].action.onClick()
    expect(open).not.toHaveBeenCalled()
  })
})
