import { afterEach, describe, expect, it, vi } from 'vitest'

import { CLOSE_ID, HELP_ID, openPicker, PICKER_STALL_MS, type PickerApi } from './picker.ts'

const CONFIG = { clientId: 'c', apiKey: 'key', appId: '504' }

function fakeApi() {
  let callback: (data: Record<string, unknown>) => void = () => {}
  const built = { setVisible: vi.fn(), dispose: vi.fn() }
  const builder = {
    addView: vi.fn(() => builder),
    enableFeature: vi.fn(() => builder),
    setOAuthToken: vi.fn(() => builder),
    setDeveloperKey: vi.fn(() => builder),
    setAppId: vi.fn(() => builder),
    setOrigin: vi.fn(() => builder),
    setTitle: vi.fn(() => builder),
    setCallback: vi.fn((cb: typeof callback) => {
      callback = cb
      return builder
    }),
    build: vi.fn(() => built),
  }
  const view = {
    setIncludeFolders: vi.fn(),
    setSelectFolderEnabled: vi.fn(),
    setMimeTypes: vi.fn(),
    setMode: vi.fn(),
  }
  const api = {
    PickerBuilder: vi.fn(function () {
      return builder
    }),
    DocsView: vi.fn(function () {
      return view
    }),
    ViewId: { DOCS: 'docs' },
    Feature: { MULTISELECT_ENABLED: 'multi' },
    Action: { PICKED: 'picked', CANCEL: 'cancel', LOADED: 'loaded' },
  } as unknown as PickerApi
  return { api, builder, view, built, answer: (data: Record<string, unknown>) => callback(data) }
}

// Closing every Picker a test left open also drops its Esc listener.
afterEach(() => {
  vi.useRealTimers()
  for (const b of document.querySelectorAll<HTMLButtonElement>(`#${CLOSE_ID}`)) b.click()
  document.getElementById('zs-drive-picker-overlay')?.remove()
})

const closeButton = () => document.getElementById(CLOSE_ID) as HTMLButtonElement | null
const esc = () =>
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

describe("Google's Picker", () => {
  it('records the grant under our project: appId, key and token are all set', () => {
    const f = fakeApi()
    void openPicker(f.api, CONFIG, 'ya29', { origin: 'http://localhost:3000' })
    expect(f.builder.setAppId).toHaveBeenCalledWith('504')
    expect(f.builder.setDeveloperKey).toHaveBeenCalledWith('key')
    expect(f.builder.setOAuthToken).toHaveBeenCalledWith('ya29')
    expect(f.builder.setOrigin).toHaveBeenCalledWith('http://localhost:3000')
    expect(f.view.setSelectFolderEnabled).toHaveBeenCalledWith(false)
  })

  it('returns what was picked, and null when closed', async () => {
    const f = fakeApi()
    const picked = openPicker(f.api, CONFIG, 't')
    f.answer({
      action: 'picked',
      docs: [
        { id: 'd1', name: 'Memo', mimeType: 'text/plain', lastEditedUtc: 0, sizeBytes: '12' },
        { name: 'no id' },
      ],
    })
    expect(await picked).toEqual({
      kind: 'picked',
      docs: [{ id: 'd1', name: 'Memo', mimeType: 'text/plain', modifiedTime: null, size: 12 }],
    })
    const g = fakeApi()
    const cancelled = openPicker(g.api, CONFIG, 't')
    g.answer({ action: 'cancel' })
    expect(await cancelled).toEqual({ kind: 'cancelled' })
  })

  // A closed Picker only hides itself; our backdrop rule would show every old
  // backdrop again, stacked darker and blurrier with each open.
  it('removes itself once answered, picked or cancelled, and not on other actions', async () => {
    const f = fakeApi()
    const p = openPicker(f.api, CONFIG, 't')
    f.answer({ action: 'loaded' })
    expect(f.built.dispose).not.toHaveBeenCalled()
    f.answer({ action: 'picked', docs: [] })
    await p
    expect(f.built.dispose).toHaveBeenCalledTimes(1)
    const g = fakeApi()
    const q = openPicker(g.api, CONFIG, 't')
    g.answer({ action: 'cancel' })
    await q
    expect(g.built.dispose).toHaveBeenCalledTimes(1)
  })

  // Where Google's iframe can't see the session (third-party cookies blocked),
  // it shows a sign-in screen with no Cancel and never calls back.
  describe('our own way out, whatever the iframe shows', () => {
    it('Close is on the page while the Picker is, labelled for what it closes', () => {
      void openPicker(fakeApi().api, CONFIG, 't')
      const button = closeButton()
      expect(button?.getAttribute('aria-label')).toBe('Close Google Drive')
      expect(button?.textContent).toBe('Close')
      const css = document.getElementById('zs-drive-picker-overlay')!.textContent!
      expect(css).toMatch(new RegExp(`#${CLOSE_ID} \\{[^}]*pointer-events: auto;`))
    })

    it('Close removes the Picker and resolves closed', async () => {
      const f = fakeApi()
      const p = openPicker(f.api, CONFIG, 't')
      closeButton()!.click()
      expect(await p).toEqual({ kind: 'closed', loaded: false })
      expect(f.built.dispose).toHaveBeenCalledTimes(1)
      expect(closeButton()).toBeNull()
    })

    it('Esc does the same, and stops listening once closed', async () => {
      const f = fakeApi()
      const p = openPicker(f.api, CONFIG, 't')
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      expect(f.built.dispose).not.toHaveBeenCalled()
      esc()
      expect(await p).toEqual({ kind: 'closed', loaded: false })
      expect(closeButton()).toBeNull()
      const g = fakeApi()
      const q = openPicker(g.api, CONFIG, 't')
      g.answer({ action: 'cancel' })
      await q
      esc()
      expect(f.built.dispose).toHaveBeenCalledTimes(1)
      expect(g.built.dispose).toHaveBeenCalledTimes(1)
    })

    it('a late pick after Close is ignored: nothing was picked', async () => {
      const f = fakeApi()
      const p = openPicker(f.api, CONFIG, 't')
      closeButton()!.click()
      f.answer({ action: 'picked', docs: [{ id: 'late', mimeType: 'text/plain' }] })
      expect(await p).toEqual({ kind: 'closed', loaded: false })
      expect(f.built.dispose).toHaveBeenCalledTimes(1)
    })

    it('Close over a Picker that had loaded says so', async () => {
      const f = fakeApi()
      const p = openPicker(f.api, CONFIG, 't')
      f.answer({ action: 'loaded' })
      closeButton()!.click()
      expect(await p).toEqual({ kind: 'closed', loaded: true })
    })

    it("Google's own answers take Close away too", async () => {
      const f = fakeApi()
      const p = openPicker(f.api, CONFIG, 't')
      f.answer({ action: 'picked', docs: [] })
      await p
      expect(closeButton()).toBeNull()
      const g = fakeApi()
      const q = openPicker(g.api, CONFIG, 't')
      g.answer({ action: 'cancel' })
      await q
      expect(closeButton()).toBeNull()
    })
  })

  // Where its iframe can't use Google's cookies, the Picker never says
  // `loaded` (Brave Shields), or only once the user allows them (Firefox).
  describe('help while the Picker hasn’t loaded', () => {
    const help = () => document.getElementById(HELP_ID)

    it('appears after the stall with the cookie line, and names Shields on Brave', () => {
      vi.useFakeTimers()
      void openPicker(fakeApi().api, CONFIG, 't')
      vi.advanceTimersByTime(PICKER_STALL_MS - 1)
      expect(help()).toBeNull()
      vi.advanceTimersByTime(1)
      expect(help()?.getAttribute('role')).toBe('status')
      expect(help()?.textContent).toContain('Google’s file picker hasn’t loaded.')
      expect(help()?.textContent).toContain('blocking Google’s cookies on this site')
      expect(help()?.textContent).not.toContain('Brave')
      closeButton()!.click()
      expect(help()).toBeNull()
      void openPicker(fakeApi().api, CONFIG, 't', { brave: true })
      vi.advanceTimersByTime(PICKER_STALL_MS)
      expect(help()?.textContent).toContain(
        'In Brave: Shields → Advanced options → Allow all cookies.',
      )
      expect(help()?.querySelector('.zs-help-path')?.textContent).toBe(
        'Shields → Advanced options → Allow all cookies',
      )
      expect(help()?.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
    })

    it('never appears once the Picker has loaded', () => {
      vi.useFakeTimers()
      const f = fakeApi()
      void openPicker(f.api, CONFIG, 't')
      f.answer({ action: 'loaded' })
      vi.advanceTimersByTime(PICKER_STALL_MS * 2)
      expect(help()).toBeNull()
    })

    it('goes the moment a late load arrives (Firefox, after Allow cookies)', () => {
      vi.useFakeTimers()
      const f = fakeApi()
      void openPicker(f.api, CONFIG, 't')
      vi.advanceTimersByTime(PICKER_STALL_MS)
      expect(help()).toBeTruthy()
      f.answer({ action: 'loaded' })
      expect(help()).toBeNull()
      expect(closeButton()).toBeTruthy()
    })

    it('never appears after the Picker has answered', async () => {
      vi.useFakeTimers()
      const f = fakeApi()
      const p = openPicker(f.api, CONFIG, 't')
      f.answer({ action: 'cancel' })
      await p
      vi.advanceTimersByTime(PICKER_STALL_MS)
      expect(help()).toBeNull()
    })
  })
})
