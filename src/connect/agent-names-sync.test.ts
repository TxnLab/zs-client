import 'fake-indexeddb/auto'
import algosdk from 'algosdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../auth/age-identity'
import type { CompanionFiles } from '../persistence/mirror/companion'

const engine = vi.hoisted(() => ({
  set: vi.fn(),
  stop: vi.fn(),
  dirty: vi.fn(),
}))
vi.mock('../persistence/mirror/engine', () => ({
  setMirrorCompanion: (companion: unknown) => {
    engine.set(companion)
    return engine.stop
  },
  noteCompanionDirty: () => engine.dirty(),
}))

import {
  forgetGrantName,
  grantNamesChanged,
  listGrantNames,
  onGrantNamesMerged,
  saveGrantName,
  type GrantRef,
} from './agent-names'
import { grantNameCompanion, startGrantNameSync } from './agent-names-sync'
import { run, withDb } from './app-store'
import { connectCodecs } from './connect-codecs'

const MAIN_KEY = new Uint8Array(32).fill(1)
const MAIN = algosdk.encodeAddress(MAIN_KEY)
const ROOT = new Uint8Array(32).fill(8)
const client = {
  status: async (): Promise<{ publicKey: Uint8Array | null }> => ({ publicKey: MAIN_KEY }),
  derive: async (info: string) => deriveAgeIdentityFromRootKey(ROOT, info),
}
const ref = (grantId: string): GrantRef => ({ network: 'mainnet', escrowAppId: '1001', grantId })

/** One folder, and what each device wrote to it. */
let folder: Map<string, string>
let writes: number
const filesFor = (device: string): CompanionFiles => ({
  readPeers: async () => [...folder].filter(([d]) => d !== device).map(([, text]) => text),
  readOwn: async () => folder.get(device) ?? null,
  writeOwn: async (text) => {
    writes++
    folder.set(device, text)
  },
})

let seq = 0
const device = () => {
  const cred = `cred-sync-${++seq}`
  const args = { client, mainAddress: MAIN, credentialId: cred }
  const codec = async () => (await connectCodecs(client, MAIN)).store
  return {
    args,
    sync: () => grantNameCompanion(args).sync(filesFor(cred)),
    save: async (id: string, update: Parameters<typeof saveGrantName>[2], now?: number) =>
      saveGrantName(cred, ref(id), update, await codec(), now),
    forget: async (id: string) => forgetGrantName(cred, ref(id), await codec()),
    /** Every row there is, the ones listing would leave out too. */
    stored: () => withDb(cred, (db) => run<number>(db, 'readonly', (s) => s.count())),
    names: async () =>
      (await listGrantNames(cred, await codec())).map((n) => [n.grantId, n.name, n.nextKey]).sort(),
    cred,
  }
}

beforeEach(() => {
  folder = new Map()
  writes = 0
  vi.clearAllMocks()
})

describe('syncing the names of the user’s own grants', () => {
  it('gives every device every name, and the highest key number', async () => {
    const [a, b, c] = [device(), device(), device()]
    await a.save('7', { name: 'Nightly CI', nextKey: 1 }, 100)
    await b.save('7', { nextKey: 3 }, 50)
    await b.save('8', { name: 'Deploys', nextKey: 1 }, 100)
    await a.sync()
    await b.sync()
    await c.sync()
    await a.sync()
    const all = [
      ['7', 'Nightly CI', 3],
      ['8', 'Deploys', 1],
    ]
    for (const d of [a, b, c]) expect(await d.names()).toEqual(all)
  })

  it('takes a rename over the name it replaced, whichever device is read last', async () => {
    const [a, b] = [device(), device()]
    await a.save('7', { name: 'Old' }, 100)
    await a.sync()
    await b.sync()
    await b.save('7', { name: 'New' }, 50)
    await b.sync()
    await a.sync()
    await b.sync()
    expect(await a.names()).toEqual([['7', 'New', 0]])
    expect(await b.names()).toEqual([['7', 'New', 0]])
  })

  it('writes once, and again only for a change or another folder', async () => {
    const a = device()
    await a.sync()
    // Nothing to say, so nothing says this account has grants.
    expect(writes).toBe(0)
    await a.save('7', { name: 'CI' })
    await a.sync()
    await a.sync()
    expect(writes).toBe(1)
    await a.save('7', { name: 'CI 2' })
    await a.sync()
    expect(writes).toBe(2)
    folder = new Map()
    await a.sync()
    expect(writes).toBe(3)
  })

  // A new secret made on a device the name has not reached yet.
  it('carries a key number over no name', async () => {
    const [a, b] = [device(), device()]
    await a.save('7', { name: 'Nightly CI', nextKey: 1 }, 100)
    await b.save('7', { nextKey: 2 }, 200)
    await b.sync()
    await a.sync()
    await b.sync()
    for (const d of [a, b]) expect(await d.names()).toEqual([['7', 'Nightly CI', 2]])
  })

  // Another tab may have saved it, and only the one that syncs can send it.
  it('knows when there is something it has not sent', async () => {
    const a = device()
    const companion = grantNameCompanion(a.args)
    const sync = () => companion.sync(filesFor(a.cred))
    expect(await companion.changed()).toBe(false)
    await a.save('7', { name: 'CI' })
    expect(await companion.changed()).toBe(true)
    await sync()
    expect(await companion.changed()).toBe(false)
    await a.save('7', { nextKey: 2 })
    expect(await companion.changed()).toBe(true)
  })

  it('has not sent what was saved while it was sending', async () => {
    const a = device()
    const companion = grantNameCompanion(a.args)
    await a.save('7', { name: 'CI' })
    const files = filesFor(a.cred)
    await companion.sync({
      ...files,
      writeOwn: async (text) => {
        await files.writeOwn(text)
        await a.save('8', { name: 'Two' })
      },
    })
    expect(await companion.changed()).toBe(true)
  })

  // Sent, it could not be taken back: another device would hand it on, and it
  // would show on whichever grant got the number.
  it('sends a grant’s name only once it is known to be made', async () => {
    const [a, b] = [device(), device()]
    const companion = grantNameCompanion(a.args)
    await a.save('7', { name: 'Never made', nextKey: 1, pending: true })
    await a.save('8', { name: 'Made', nextKey: 1, pending: true })
    expect(await companion.changed()).toBe(false)
    await a.sync()
    expect(writes).toBe(0)
    await a.forget('7')
    await a.save('8', {})
    for (const d of [a, b, a]) await d.sync()
    for (const d of [a, b]) expect(await d.names()).toEqual([['8', 'Made', 1]])
  })

  // Another device found the grant by its keys, before the one that made it
  // knew that it had.
  it('keeps the only name there is when another device sends a row without one', async () => {
    const [a, b] = [device(), device()]
    await a.save('7', { name: 'Nightly CI', nextKey: 1, pending: true }, 100)
    await b.save('7', { nextKey: 2 }, 200)
    await b.sync()
    await a.sync()
    expect(await a.names()).toEqual([['7', 'Nightly CI', 2]])
    // Still not known here to be the grant this name was for.
    expect(folder.has(a.cred)).toBe(false)
    await a.save('7', {})
    for (const d of [a, b]) await d.sync()
    for (const d of [a, b]) expect(await d.names()).toEqual([['7', 'Nightly CI', 2]])
  })

  // The name of one device and the number of another, whichever is read first.
  it('keeps the highest number as a pending name gives way', async () => {
    const [a, b, c] = [device(), device(), device()]
    await a.save('7', { name: 'Pending', nextKey: 1, pending: true }, 100)
    await b.save('7', { nextKey: 3 }, 200)
    await b.sync()
    await c.save('7', { name: 'Named' }, 300)
    await c.sync()
    folder.set(c.cred, folder.get(c.cred)!.replace('"nextKey":3', '"nextKey":0'))
    await a.sync()
    expect(await a.names()).toEqual([['7', 'Named', 3]])
  })

  it('has not sent what could not be written', async () => {
    const a = device()
    const companion = grantNameCompanion(a.args)
    await a.save('7', { name: 'CI' })
    const writeOwn = async () => Promise.reject(new Error('gone'))
    await expect(companion.sync({ ...filesFor(a.cred), writeOwn })).rejects.toThrow('gone')
    expect(await companion.changed()).toBe(true)
  })

  it('keeps out what isn’t a row, and one that is pending, and takes the rest', async () => {
    const a = device()
    const good = { ...ref('7'), name: 'CI', nextKey: 1, updatedAt: 1 }
    const names = [
      { ...good, ...ref('0') },
      { ...good, ...ref('8'), name: 'x'.repeat(5_000) },
      { ...good, ...ref('9'), pending: true },
      good,
    ]
    folder.set('peer', JSON.stringify({ v: 1, names }))
    await a.sync()
    expect(await a.names()).toEqual([['7', 'CI', 1]])
    expect(await a.stored()).toBe(1)
  })

  // Missing from a file is not deleted: the device may never have had it.
  it('forgets no name another device’s file lacks', async () => {
    const [a, b] = [device(), device()]
    await a.save('7', { name: 'CI' })
    await b.save('8', { name: 'Other' })
    await b.sync()
    await a.sync()
    expect((await a.names()).map(([id]) => id)).toEqual(['7', '8'])
  })

  it.each([
    ['no JSON', 'nonsense'],
    ['nothing', 'null'],
    ['a later format', JSON.stringify({ v: 2, names: [{ ...ref('9'), name: 'X' }] })],
    ['no names', JSON.stringify({ v: 1 })],
    [
      'a row that isn’t one',
      JSON.stringify({ v: 1, names: [{ ...ref('0'), name: 'X', nextKey: 0, updatedAt: 1 }] }),
    ],
  ])('takes nothing from a file that holds %s', async (_what, text) => {
    const a = device()
    folder.set('peer', text)
    await a.sync()
    expect(await a.names()).toEqual([])
    expect(folder.get('peer')).toBe(text)
  })

  it('tells an open list when names came in, and only then', async () => {
    const [a, b] = [device(), device()]
    const heard = vi.fn()
    const stop = onGrantNamesMerged(heard)
    await a.save('7', { name: 'CI' })
    await a.sync()
    expect(heard).not.toHaveBeenCalled()
    await b.sync()
    await b.sync()
    expect(heard).toHaveBeenCalledTimes(1)
    stop()
    await a.save('8', { name: 'Two' })
    await a.sync()
    await b.sync()
    expect(heard).toHaveBeenCalledTimes(1)
  })

  // Its rows would be sealed under, or read with, another account's key.
  it('does nothing once another account is loaded', async () => {
    const a = device()
    await a.save('7', { name: 'CI' })
    const other = { ...client, status: async () => ({ publicKey: new Uint8Array(32).fill(2) }) }
    const companion = grantNameCompanion({ ...a.args, client: other })
    await expect(companion.sync(filesFor(a.cred))).rejects.toThrow()
    expect(writes).toBe(0)
  })
})

describe('startGrantNameSync', () => {
  it('has the mirror carry the names, and told of each change, until it is stopped', () => {
    const stop = startGrantNameSync(device().args)
    expect(engine.set).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ dir: 'grants' }))
    grantNamesChanged()
    expect(engine.dirty).toHaveBeenCalledTimes(1)
    stop()
    grantNamesChanged()
    expect(engine.dirty).toHaveBeenCalledTimes(1)
    expect(engine.stop).toHaveBeenCalledTimes(1)
  })
})
