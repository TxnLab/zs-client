import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { discardSourceLocalData } from './discard-source'

const A = 'cred-a'
let deleted: string[] = []
const realDelete = indexedDB.deleteDatabase.bind(indexedDB)

beforeEach(() => {
  deleted = []
  vi.spyOn(indexedDB, 'deleteDatabase').mockImplementation((name: string) => {
    deleted.push(name)
    return realDelete(name)
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('discardSourceLocalData — connector state', () => {
  it('deletes the source profile’s connector tokens and folder index when connectors are built in', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    await discardSourceLocalData(A)
    expect(deleted).toEqual(expect.arrayContaining([`zs-connectors-${A}`, `zs-folder-index-${A}`]))
    // Only the source profile's, and each once.
    expect(deleted.filter((n) => n.includes('connectors') || n.includes('folder'))).toEqual([
      `zs-connectors-${A}`,
      `zs-folder-index-${A}`,
    ])
  })

  it('touches no connector database in a build without connectors', async () => {
    await discardSourceLocalData(A)
    expect(deleted.some((n) => n.startsWith('zs-connectors') || n.startsWith('zs-folder'))).toBe(
      false,
    )
  })

  it('never fails the move when a connector database cannot be deleted', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    vi.mocked(indexedDB.deleteDatabase).mockImplementation((name: string) => {
      deleted.push(name)
      if (name.startsWith('zs-folder-index')) throw new Error('boom')
      return realDelete(name)
    })
    await expect(discardSourceLocalData(A)).resolves.toBeUndefined()
  })
})
