import { describe, expect, it } from 'vitest'

import {
  detectProvider,
  providerFromEntries,
  providerFromName,
  providerLabel,
} from './provider-detect'
import { createFakeFs } from './test-helpers'
import type { MirrorDirectoryHandle } from './backends/fs-access'

/** A picked directory reports only its leaf name — there is no parent, no path. */
function pickedAs(name: string, entries: string[] = []): MirrorDirectoryHandle {
  const fs = createFakeFs(name)
  for (const e of entries) fs.write(e, '')
  return fs.root
}

describe('mirror/provider-detect — markers', () => {
  it('recognises each client by a file only it creates', async () => {
    expect(providerFromEntries(['.dropbox', 'Notes'])).toBe('dropbox')
    expect(providerFromEntries(['.stfolder'])).toBe('syncthing')
    expect(providerFromEntries(['.tmp.drivedownload'])).toBe('google-drive')
    expect(providerFromEntries(['.sync_journal.db'])).toBe('nextcloud')
  })

  it('prefers a marker over the folder name', async () => {
    // A marker is evidence; a name is a guess the user could have made by hand.
    const detection = await detectProvider(pickedAs('Backups', ['.dropbox']))
    expect(detection).toEqual({ provider: 'dropbox', confidence: 'marker' })
  })

  it('does not resolve a provider from desktop.ini alone', () => {
    // Windows writes it into plenty of ordinary folders; treating it as
    // OneDrive evidence would mislabel a lot of local directories.
    expect(providerFromEntries(['desktop.ini'])).toBeNull()
  })
})

describe('mirror/provider-detect — names', () => {
  it('matches the common folder names', () => {
    expect(providerFromName('Dropbox')).toBe('dropbox')
    expect(providerFromName('Google Drive')).toBe('google-drive')
    expect(providerFromName('My Drive')).toBe('google-drive')
    expect(providerFromName('iCloud Drive')).toBe('icloud')
    expect(providerFromName('OneDrive')).toBe('onedrive')
  })

  it('matches a business OneDrive folder', () => {
    expect(providerFromName('OneDrive - Contoso Ltd')).toBe('onedrive')
  })

  it('matches a personal Dropbox folder', () => {
    expect(providerFromName('Dropbox (Personal)')).toBe('dropbox')
  })

  it('reports name matches at lower confidence than markers', async () => {
    const detection = await detectProvider(pickedAs('Dropbox'))
    expect(detection).toEqual({ provider: 'dropbox', confidence: 'name' })
  })

  it('does not match an unrelated folder', () => {
    expect(providerFromName('Projects')).toBeNull()
    expect(providerFromName('')).toBeNull()
  })
})

describe('mirror/provider-detect — the unrecognised case', () => {
  it('reports `none` rather than claiming the folder will not sync', async () => {
    // Markers live at the provider root, and users routinely pick a
    // subfolder like `Dropbox/Notes`. So an unrecognised folder is very often
    // a perfectly good synced folder — the UI must say "not recognised", not
    // "this won't reach your other computers".
    const detection = await detectProvider(pickedAs('Notes'))
    expect(detection).toEqual({ provider: 'unknown', confidence: 'none' })
  })

  it('never throws when the folder cannot be enumerated', async () => {
    const fs = createFakeFs('Dropbox')
    fs.unmount()
    // Detection is a convenience; failing it must not stand between the user
    // and connecting, so an unreadable folder falls back to its name.
    await expect(detectProvider(fs.root)).resolves.toEqual({
      provider: 'dropbox',
      confidence: 'name',
    })
  })

  it('labels the unknown case without naming a product', () => {
    expect(providerLabel('unknown')).toBe('this folder')
    expect(providerLabel('dropbox')).toBe('Dropbox')
  })
})
