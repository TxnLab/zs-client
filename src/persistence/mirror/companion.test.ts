import { beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../../auth/age-identity'
import { createAgeCodec } from '../age-codec'
import type { EncryptionCodec } from '../codec'
import type { MirrorBackend } from './backend'
import { FsAccessBackend } from './backends/fs-access'
import { companionFiles, companionPath } from './companion'
import { parseRelPath } from './paths'
import { createFakeFs } from './test-helpers'

let codec: EncryptionCodec
let backend: MirrorBackend

beforeAll(async () => {
  const root = new Uint8Array(32).fill(3)
  codec = await createAgeCodec(await deriveAgeIdentityFromRootKey(root, 'dek.mirror'))
})
beforeEach(() => {
  backend = new FsAccessBackend(createFakeFs('ZeroSignal').root)
})

const files = (deviceId: string, dir = 'grants', live = () => true) =>
  companionFiles({ codec, backend, deviceId, live }, dir)
const bytesOf = async (deviceId: string) =>
  (await backend.readBinaryFile(companionPath(deviceId, 'grants')))!

describe('companionFiles', () => {
  it('hands each device what the others wrote, and never its own', async () => {
    await files('a').writeOwn('from a')
    await files('b').writeOwn('from b')
    await files('c').writeOwn('from c')
    expect((await files('a').readPeers()).sort()).toEqual(['from b', 'from c'])
    expect(await files('a').readOwn()).toBe('from a')
  })

  it('reads nothing on a target nothing has written to', async () => {
    expect(await files('a').readPeers()).toEqual([])
    expect(await files('a').readOwn()).toBeNull()
  })

  // A folder is shared with a sync provider, and two people can share one.
  it('leaves out a file it can’t open, and keeps the rest', async () => {
    await files('b').writeOwn('from b')
    await files('c').writeOwn('from c')
    await backend.writeBinaryFile(companionPath('b', 'grants'), (await bytesOf('b')).slice(0, 40))
    expect(await files('a').readPeers()).toEqual(['from c'])
  })

  it('binds a file to the device that wrote it, and to its directory', async () => {
    await files('b').writeOwn('from b')
    await backend.writeBinaryFile(companionPath('c', 'grants'), await bytesOf('b'))
    await backend.writeBinaryFile(companionPath('d', 'other'), await bytesOf('b'))
    expect(await files('a').readPeers()).toEqual(['from b'])
    expect(await files('a', 'other').readPeers()).toEqual([])
  })

  it('shows the same size for any small text', async () => {
    await files('a').writeOwn('x')
    const short = (await bytesOf('a')).length
    await files('a').writeOwn('x'.repeat(3_000))
    expect((await bytesOf('a')).length).toBe(short)
    expect(await files('a').readOwn()).toBe('x'.repeat(3_000))
    // In bytes: two of a string's units each, and four of UTF-8's.
    await files('a').writeOwn('🚀'.repeat(1_000))
    expect((await bytesOf('a')).length).toBe(short)
  })

  it('leaves a target the user has disconnected alone', async () => {
    await files('b').writeOwn('from b')
    let live = true
    const mine = files('a', 'grants', () => live)
    const writing = mine.writeOwn('from a')
    live = false
    // Not in silence: the caller would take it for sent.
    await expect(writing).rejects.toThrow('disconnected')
    expect(await files('a').readOwn()).toBeNull()
    expect(await mine.readPeers()).toEqual([])
  })

  // What keeps every build's chat scan, this one's and earlier ones', off it.
  it('is at a path the chat scan does not know', () => {
    expect(companionPath('a', 'grants')).toEqual(['zs-chats', 'devices', 'a', 'grants', 'data.age'])
    expect(parseRelPath(companionPath('a', 'grants'))).toBeNull()
  })
})
