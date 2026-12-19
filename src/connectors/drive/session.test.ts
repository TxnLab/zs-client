import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('sonner', () => ({ toast: vi.fn() }))

import type { ConnectorsKey } from '../codec-store.ts'
import { TokenError, type DriveToken, type TokenRequest } from './gis.ts'
import type { GoogleOAuth2 } from './google-loader.ts'
import { pickedName } from './names.ts'
import type { PickerOutcome } from './picker.ts'
import { DriveSession, REISSUE_WINDOW_MS, TOKEN_SKEW_MS, type DriveSessionDeps } from './session.ts'
import type { DriveRecord, PickedFile } from './store.ts'

const KEY = { credentialId: 'cred', codec: {} } as unknown as ConnectorsKey
const NOW = 1_800_000_000_000
const CONFIG = { clientId: 'client.apps.googleusercontent.com', apiKey: 'key', appId: '123' }
const OAUTH2 = {} as GoogleOAuth2

function record(over: Partial<DriveRecord> = {}): DriveRecord {
  return {
    vendorId: 'drive',
    accessToken: 'old',
    expiresAt: NOW + 30 * 60_000,
    permissionId: 'me',
    picked: [
      {
        id: 'f1',
        name: 'Q4 memo',
        mimeType: 'text/plain',
        modifiedTime: null,
        size: null,
        pickedBy: 'me',
      },
    ],
    savedAt: 0,
    ...over,
  }
}

function setup(
  opts: { record?: DriveRecord | null; gisLoaded?: boolean; deps?: Partial<DriveSessionDeps> } = {},
) {
  let rec: DriveRecord | null = opts.record === undefined ? record() : opts.record
  let gis: GoogleOAuth2 | null = opts.gisLoaded === false ? null : OAUTH2
  let answer: (t: DriveToken) => void = () => {}
  let refuse: (e: unknown) => void = () => {}
  const requestToken = vi.fn(
    (_req: TokenRequest) =>
      new Promise<DriveToken>((resolve, reject) => {
        answer = resolve
        refuse = reject
      }),
  )
  const deps: DriveSessionDeps = {
    config: () => CONFIG,
    key: () => KEY,
    load: vi.fn(async () => rec),
    saveToken: vi.fn(async (_k, t, permissionId) => {
      rec = {
        ...(rec ?? record({ picked: [] })),
        accessToken: t.accessToken,
        expiresAt: t.expiresAt,
        permissionId: permissionId ?? rec?.permissionId ?? null,
      }
      return rec
    }),
    addPicked: vi.fn(async (_k, files: ReadonlyArray<Omit<PickedFile, 'pickedBy'>>) => {
      rec = {
        ...rec!,
        picked: [...rec!.picked, ...files.map((f) => ({ ...f, pickedBy: rec!.permissionId }))],
      }
      return { record: rec, added: files.length, refused: 0 }
    }),
    removePicked: vi.fn(async (_k, ids) => {
      rec = { ...rec!, picked: rec!.picked.filter((p) => !ids.includes(p.id)) }
      return rec
    }),
    clearOtherAccount: vi.fn(async () => rec),
    deleteDrive: vi.fn(async () => {
      rec = null
    }),
    permissionId: vi.fn(async () => 'me'),
    gisReady: () => gis,
    loadGis: vi.fn(async () => {
      gis = OAUTH2
      return OAUTH2
    }),
    loadPicker: vi.fn(async () => {}),
    pick: vi.fn(
      async (): Promise<PickerOutcome> => ({
        kind: 'picked',
        docs: [
          { id: 'f2', name: 'Hiring plan', mimeType: 'text/plain', modifiedTime: null, size: null },
        ],
      }),
    ),
    beforePicker: vi.fn(),
    afterPicker: vi.fn(),
    requestToken,
    revoke: vi.fn(async () => {}),
    notify: vi.fn(),
    onPickRefused: vi.fn(),
    onPickerClosed: vi.fn(),
    now: () => NOW,
    ...opts.deps,
  }
  const session = new DriveSession(deps)
  return {
    session,
    deps,
    requestToken,
    record: () => rec,
    grant: (accessToken = 'new', expiresAt = NOW + 3_600_000) => answer({ accessToken, expiresAt }),
    refuse: (reason: ConstructorParameters<typeof TokenError>[0]) => refuse(new TokenError(reason)),
  }
}

const settle = () => new Promise((r) => setTimeout(r, 0))

afterEach(() => vi.clearAllMocks())

describe('Send renews a Google token that is close to expiry', () => {
  it('does nothing with more than ten minutes left', async () => {
    const t = setup({ record: record({ expiresAt: NOW + REISSUE_WINDOW_MS + 1 }) })
    await t.session.refresh()
    t.session.sendGesture()
    expect(t.requestToken).not.toHaveBeenCalled()
  })

  it('renews with nine minutes left, and with exactly ten', async () => {
    for (const left of [9 * 60_000, 10 * 60_000]) {
      const t = setup({ record: record({ expiresAt: NOW + left }) })
      await t.session.refresh()
      t.session.sendGesture()
      expect(t.requestToken).toHaveBeenCalledTimes(1)
    }
  })

  it('asks Google inside the click itself when GIS is loaded', async () => {
    const t = setup({ record: record({ expiresAt: NOW + REISSUE_WINDOW_MS - 1 }) })
    await t.session.refresh()
    t.session.sendGesture()
    // Synchronously: no await between the click and the popup.
    expect(t.requestToken).toHaveBeenCalledTimes(1)
    expect(t.requestToken.mock.calls[0][0]).toMatchObject({ prompt: '', clientId: CONFIG.clientId })
  })

  it('renews an already-expired token too', async () => {
    const t = setup({ record: record({ expiresAt: NOW - 1 }) })
    await t.session.refresh()
    t.session.sendGesture()
    expect(t.requestToken).toHaveBeenCalledTimes(1)
  })

  it('loads GIS first when it is not loaded, then asks', async () => {
    const t = setup({ record: record({ expiresAt: NOW - 1 }), gisLoaded: false })
    await t.session.refresh()
    t.session.sendGesture()
    expect(t.requestToken).not.toHaveBeenCalled()
    expect(t.deps.loadGis).toHaveBeenCalledTimes(1)
    await settle()
    expect(t.requestToken).toHaveBeenCalledTimes(1)
  })

  it('is synchronous and returns before Google answers (the turn never waits)', async () => {
    const t = setup({ record: record({ expiresAt: NOW - 1 }) })
    await t.session.refresh()
    const result = t.session.sendGesture()
    expect(result).toBeUndefined()
    expect(t.session.pendingToken()).not.toBeNull()
  })

  it('never asks when Drive is not connected', async () => {
    const t = setup({ record: null })
    await t.session.refresh()
    t.session.sendGesture()
    expect(t.requestToken).not.toHaveBeenCalled()
  })

  it('never asks when Google Drive is not configured', async () => {
    const t = setup({ record: record({ expiresAt: NOW - 1 }), deps: { config: () => null } })
    await t.session.refresh()
    t.session.sendGesture()
    expect(t.requestToken).not.toHaveBeenCalled()
  })

  it('asks once while a request is under way', async () => {
    const t = setup({ record: record({ expiresAt: NOW - 1 }) })
    await t.session.refresh()
    t.session.sendGesture()
    t.session.sendGesture()
    expect(t.requestToken).toHaveBeenCalledTimes(1)
  })

  it('seals the new token with its account, and tells only other tabs', async () => {
    const t = setup({ record: record({ expiresAt: NOW - 1 }) })
    await t.session.refresh()
    t.session.sendGesture()
    const pending = t.session.pendingToken()
    t.grant('renewed')
    expect(await pending).toEqual({ accessToken: 'renewed', expiresAt: NOW + 3_600_000 })
    expect(t.deps.saveToken).toHaveBeenCalledWith(
      KEY,
      expect.objectContaining({ accessToken: 'renewed' }),
      'me',
    )
    await settle()
    expect(t.deps.notify).toHaveBeenCalledWith('drive', { thisTab: false })
    expect(t.session.view().expiresAt).toBe(NOW + 3_600_000)
    expect(t.session.pendingToken()).toBeNull()
  })

  // A read waiting on the renewal re-reads the sealed record once it settles,
  // so it must not settle before the new token is sealed.
  it('the renewal a read waits on settles only after the new token is sealed', async () => {
    let sealed!: () => void
    const t = setup({ record: record({ expiresAt: NOW - 1 }) })
    const save = vi.mocked(t.deps.saveToken)
    const real = save.getMockImplementation()!
    save.mockImplementation((...args) => new Promise((r) => (sealed = () => r(real(...args)))))
    await t.session.refresh()
    t.session.sendGesture()
    let done = false
    void t.session.pendingToken()!.then(() => (done = true))
    t.grant('renewed')
    await settle()
    expect(save).toHaveBeenCalled()
    expect(done).toBe(false)
    sealed()
    await settle()
    expect(done).toBe(true)
    expect(t.record()?.accessToken).toBe('renewed')
  })

  it("resets this tab's tools too when an earlier call had marked Drive for reconnecting", async () => {
    const t = setup({ record: record({ expiresAt: NOW - 1 }) })
    await t.session.refresh()
    t.session.sendGesture({ resetTools: true })
    t.grant()
    await settle()
    expect(t.deps.notify).toHaveBeenCalledWith('drive', { thisTab: true })
  })

  it('a refused popup leaves nothing pending and nothing changed', async () => {
    const t = setup({ record: record({ expiresAt: NOW - 1 }) })
    await t.session.refresh()
    t.session.sendGesture()
    const pending = t.session.pendingToken()
    t.refuse('popup-blocked')
    expect(await pending).toBeNull()
    expect(t.deps.saveToken).not.toHaveBeenCalled()
    expect(t.session.view().phase).toBe('idle')
  })
})

describe('which Google account', () => {
  it('a failed account lookup does not block the grant', async () => {
    const t = setup({
      record: record({ expiresAt: NOW - 1 }),
      deps: { permissionId: vi.fn(async () => Promise.reject(new Error('down'))) },
    })
    await t.session.refresh()
    t.session.reconnect()
    t.grant()
    await settle()
    expect(t.deps.saveToken).toHaveBeenCalledWith(KEY, expect.anything(), undefined)
    expect(t.record()?.permissionId).toBe('me')
  })

  it('reconnecting as another account flags the files picked with the first', async () => {
    const t = setup({ deps: { permissionId: vi.fn(async () => 'someone-else') } })
    await t.session.refresh()
    t.session.reconnect()
    expect(t.requestToken.mock.calls[0][0].prompt).toBe('select_account')
    t.grant()
    await settle()
    expect(t.session.view().otherAccount).toEqual(['f1'])
  })
})

describe('connect, pick, remove, disconnect', () => {
  it('Connect asks Google, then opens the Picker, and adds what was picked', async () => {
    const t = setup({ record: null })
    await t.session.refresh()
    t.session.connect()
    expect(t.session.view().phase).toBe('waiting')
    expect(t.requestToken.mock.calls[0][0].prompt).toBe('select_account')
    t.grant('first')
    await settle()
    expect(t.deps.pick).toHaveBeenCalledWith(CONFIG, 'first')
    expect(t.deps.addPicked).toHaveBeenCalled()
    expect(t.session.view().picked.map((p) => p.id)).toEqual(['f2'])
    expect(t.session.view().phase).toBe('idle')
    expect(pickedName('f2')).toBe('Hiring plan')
  })

  it('Connect with no profile key asks nothing of Google and says it didn’t finish', async () => {
    const t = setup({ record: null, deps: { key: () => null } })
    t.session.connect()
    await settle()
    expect(t.requestToken).not.toHaveBeenCalled()
    expect(t.session.view().phase).toBe('failed')
  })

  it('a blocked popup says so; anything else is "didn\'t finish"', async () => {
    const t = setup({ record: null })
    t.session.connect()
    t.refuse('popup-blocked')
    await settle()
    expect(t.session.view().phase).toBe('blocked')
    t.session.retry()
    t.refuse('closed')
    await settle()
    expect(t.session.view().phase).toBe('failed')
  })

  it('Cancel returns the row to idle, and a late answer changes nothing visible', async () => {
    const t = setup({ record: null })
    t.session.connect()
    t.session.cancel()
    expect(t.session.view().phase).toBe('idle')
    t.refuse('closed')
    await settle()
    expect(t.session.view().phase).toBe('idle')
  })

  it('Settings steps aside while the Picker is up, and comes back after, even if it fails', async () => {
    const order: string[] = []
    const t = setup({
      deps: {
        beforePicker: vi.fn(() => order.push('aside')),
        afterPicker: vi.fn(() => order.push('back')),
        pick: vi.fn(async () => {
          order.push('pick')
          throw new Error('picker broke')
        }),
      },
    })
    await t.session.refresh()
    t.session.pickFiles()
    await settle()
    expect(order).toEqual(['aside', 'pick', 'back'])
  })

  it('our Close over a Picker that never loaded: Settings back, nothing added, the hint', async () => {
    const t = setup({
      deps: {
        pick: vi.fn(async (): Promise<PickerOutcome> => ({ kind: 'closed', loaded: false })),
      },
    })
    await t.session.refresh()
    t.session.pickFiles()
    await settle()
    expect(t.deps.afterPicker).toHaveBeenCalledTimes(1)
    expect(t.deps.addPicked).not.toHaveBeenCalled()
    expect(t.session.view().picked.map((p) => p.id)).toEqual(['f1'])
    expect(t.session.view().phase).toBe('idle')
    expect(t.deps.onPickerClosed).toHaveBeenCalledTimes(1)
    // Each stalled attempt says it: the signal is the Picker's, not a guess.
    t.session.pickFiles()
    await settle()
    expect(t.deps.onPickerClosed).toHaveBeenCalledTimes(2)
  })

  it('no hint for our Close over a Picker that had loaded', async () => {
    const t = setup({
      deps: { pick: vi.fn(async (): Promise<PickerOutcome> => ({ kind: 'closed', loaded: true })) },
    })
    await t.session.refresh()
    t.session.pickFiles()
    await settle()
    expect(t.deps.afterPicker).toHaveBeenCalledTimes(1)
    expect(t.deps.onPickerClosed).not.toHaveBeenCalled()
  })

  it("no hint after Google's own Cancel, or a pick", async () => {
    const t = setup({
      deps: { pick: vi.fn(async (): Promise<PickerOutcome> => ({ kind: 'cancelled' })) },
    })
    await t.session.refresh()
    t.session.pickFiles()
    await settle()
    expect(t.deps.afterPicker).toHaveBeenCalledTimes(1)
    expect(t.deps.addPicked).not.toHaveBeenCalled()
    const u = setup()
    await u.session.refresh()
    u.session.pickFiles()
    await settle()
    expect(u.deps.addPicked).toHaveBeenCalled()
    expect(t.deps.onPickerClosed).not.toHaveBeenCalled()
    expect(u.deps.onPickerClosed).not.toHaveBeenCalled()
  })

  it('nothing steps aside when the Picker never opens', async () => {
    const t = setup({ deps: { loadPicker: vi.fn(async () => Promise.reject(new Error('x'))) } })
    await t.session.refresh()
    t.session.pickFiles()
    await settle()
    expect(t.deps.beforePicker).not.toHaveBeenCalled()
    expect(t.deps.afterPicker).not.toHaveBeenCalled()
  })

  it('Pick files with a fresh token opens the Picker with no sign-in', async () => {
    const t = setup()
    await t.session.refresh()
    t.session.pickFiles()
    await settle()
    expect(t.requestToken).not.toHaveBeenCalled()
    expect(t.deps.pick).toHaveBeenCalledWith(CONFIG, 'old')
  })

  it('Pick files with a stale token asks Google first, inside the click', async () => {
    const t = setup({ record: record({ expiresAt: NOW + 30_000 }) })
    await t.session.refresh()
    t.session.pickFiles()
    expect(t.requestToken).toHaveBeenCalledTimes(1)
    t.grant('fresh')
    await settle()
    expect(t.deps.pick).toHaveBeenCalledWith(CONFIG, 'fresh')
  })

  it('a snapshot fresher than the sealed record asks for Try again, which signs in', async () => {
    const t = setup()
    await t.session.refresh()
    // The token ran out after the in-memory snapshot was taken.
    const stale = record({ expiresAt: NOW - 1 })
    ;(t.deps.load as ReturnType<typeof vi.fn>).mockResolvedValue(stale)
    t.session.pickFiles()
    await settle()
    expect(t.deps.pick).not.toHaveBeenCalled()
    expect(t.session.view().phase).toBe('failed')
    t.session.retry()
    expect(t.requestToken).toHaveBeenCalledTimes(1)
  })

  it('removing a file drops it from the picked set', async () => {
    const t = setup()
    await t.session.refresh()
    await t.session.removeFile('f1')
    expect(t.deps.removePicked).toHaveBeenCalledWith(KEY, ['f1'])
    expect(t.session.view().picked).toEqual([])
    expect(t.deps.notify).toHaveBeenCalledWith('drive')
  })

  it('Disconnect revokes the token with Google, then clears the record', async () => {
    const t = setup()
    await t.session.refresh()
    await t.session.disconnect()
    expect(t.deps.revoke).toHaveBeenCalledWith(OAUTH2, 'old')
    expect(t.deps.deleteDrive).toHaveBeenCalledWith(KEY)
    expect(t.session.view().connected).toBe(false)
    expect(t.deps.notify).toHaveBeenCalledWith('drive')
  })

  it('Disconnect clears the record even when the revoke fails', async () => {
    const t = setup({ deps: { revoke: vi.fn(async () => Promise.reject(new Error('offline'))) } })
    await t.session.disconnect()
    expect(t.deps.deleteDrive).toHaveBeenCalledWith(KEY)
  })

  // Settings shows the Google Account line exactly when Disconnect can't revoke.
  it.each([
    [TOKEN_SKEW_MS + 1, true],
    [TOKEN_SKEW_MS, false],
    [-1, false],
  ])(
    'says whether Disconnect revokes, by the rule disconnect applies (%i ms left)',
    async (left, revokes) => {
      const t = setup({ record: record({ expiresAt: NOW + left }) })
      await t.session.refresh()
      expect(t.session.revokesOnDisconnect()).toBe(revokes)
      await t.session.disconnect()
      expect(t.deps.revoke).toHaveBeenCalledTimes(revokes ? 1 : 0)
    },
  )

  it('says Disconnect revokes nothing before the record is read', () => {
    expect(setup().session.revokesOnDisconnect()).toBe(false)
  })

  it('Disconnect skips the revoke for a token that already expired', async () => {
    const t = setup({ record: record({ expiresAt: NOW - 1 }) })
    await t.session.disconnect()
    expect(t.deps.revoke).not.toHaveBeenCalled()
    expect(t.deps.deleteDrive).toHaveBeenCalled()
  })
})
