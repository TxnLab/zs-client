import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../../auth/age-identity.ts'
import { createAgeCodec } from '../../persistence/age-codec.ts'
import type { ConnectorsKey } from '../codec-store.ts'
import {
  hasConnectorConnection,
  loadConnectorConnection,
  saveConnectorConnection,
} from '../connection-store.ts'
import { connectorDbNames, deleteConnectorDbs } from '../wipe.ts'
import {
  addPicked,
  clearOtherAccountFiles,
  deleteDrive,
  DRIVE_MAX_PICKED,
  loadDrive,
  pickedByOtherAccount,
  removePicked,
  saveDriveToken,
  updatePickedMeta,
} from './store.ts'

let seq = 0
async function keyFor(seed = 1): Promise<ConnectorsKey> {
  return {
    credentialId: `cred-drive-${++seq}`,
    // The real AGE codec: the AAD slot is what these tests exist to prove.
    codec: await createAgeCodec(
      deriveAgeIdentityFromRootKey(new Uint8Array(32).fill(seed), 'dek.connectors'),
    ),
  }
}

const TOKEN = { accessToken: 'ya29.SECRET_DRIVE_TOKEN', expiresAt: 1_800_000_000_000 }
const doc = (id: string) => ({
  id,
  name: `Doc ${id}`,
  mimeType: 'application/vnd.google-apps.document',
  modifiedTime: '2026-09-24T10:00:00.000Z',
  size: null,
})

async function rawRow(credentialId: string): Promise<Record<string, unknown>> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(`zs-connectors-${credentialId}`)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction('connections').objectStore('connections').get('drive')
      req.onsuccess = () => resolve(req.result as Record<string, unknown>)
      req.onerror = () => reject(req.error)
    })
  } finally {
    db.close()
  }
}

describe("Google Drive's sealed record", () => {
  it('round-trips the token, its account and the picked set', async () => {
    const key = await keyFor()
    await saveDriveToken(key, TOKEN, 'perm-1')
    await addPicked(key, [doc('a'), doc('b')])
    const rec = await loadDrive(key)
    expect(rec).toMatchObject({ ...TOKEN, permissionId: 'perm-1' })
    expect(rec?.picked.map((p) => [p.id, p.pickedBy])).toEqual([
      ['a', 'perm-1'],
      ['b', 'perm-1'],
    ])
  })

  it('stores nothing in the clear but the key and version', async () => {
    const key = await keyFor()
    await saveDriveToken(key, TOKEN, 'perm-1')
    await addPicked(key, [doc('a')])
    const row = await rawRow(key.credentialId)
    expect(Object.keys(row).sort()).toEqual(['sealed', 'v', 'vendorId'])
    const raw = new TextDecoder().decode(row.sealed as Uint8Array)
    expect(raw).not.toContain('SECRET_DRIVE_TOKEN')
    expect(raw).not.toContain('Doc a')
  })

  it('counts as connected, for the per-turn check', async () => {
    const key = await keyFor()
    expect(await hasConnectorConnection(key.credentialId, 'drive')).toBe(false)
    await saveDriveToken(key, TOKEN, undefined)
    expect(await hasConnectorConnection(key.credentialId, 'drive')).toBe(true)
  })

  it('cannot be opened as an MCP connection, nor an MCP row as Drive (separate AAD slots)', async () => {
    const key = await keyFor()
    await saveDriveToken(key, TOKEN, 'perm-1')
    expect(await loadConnectorConnection(key.credentialId, 'drive', key.codec)).toBeNull()

    const other = await keyFor()
    await saveConnectorConnection(
      other.credentialId,
      {
        vendorId: 'drive',
        serverUrl: 'https://x.example',
        client: { client_id: 'c' },
        tokens: { access_token: 'mcp', token_type: 'bearer' },
        expiresAt: null,
        discovery: { authorizationServerUrl: 'https://x.example' } as never,
        savedAt: 0,
      },
      other.codec,
    )
    expect(await loadDrive(other)).toBeNull()
  })

  it("won't open under another profile's key", async () => {
    const key = await keyFor(1)
    await saveDriveToken(key, TOKEN, 'perm-1')
    const stranger = { ...(await keyFor(2)), credentialId: key.credentialId }
    expect(await loadDrive(stranger)).toBeNull()
  })

  it('a failed account lookup keeps the stored account', async () => {
    const key = await keyFor()
    await saveDriveToken(key, TOKEN, 'perm-1')
    await saveDriveToken(key, { ...TOKEN, accessToken: 'next' }, undefined)
    expect(await loadDrive(key)).toMatchObject({ accessToken: 'next', permissionId: 'perm-1' })
  })
})

describe('the picked set', () => {
  it('adds each id once; a re-pick refreshes it', async () => {
    const key = await keyFor()
    await saveDriveToken(key, TOKEN, 'p')
    await addPicked(key, [doc('a')])
    const out = await addPicked(key, [{ ...doc('a'), name: 'Renamed' }, doc('b')])
    expect(out.added).toBe(1)
    expect(out.record?.picked.map((p) => p.name)).toEqual(['Renamed', 'Doc b'])
  })

  it(`holds at most ${DRIVE_MAX_PICKED} files and says how many it refused`, async () => {
    const key = await keyFor()
    await saveDriveToken(key, TOKEN, 'p')
    const many = Array.from({ length: DRIVE_MAX_PICKED + 3 }, (_, i) => doc(`f${i}`))
    const out = await addPicked(key, many)
    expect(out.added).toBe(DRIVE_MAX_PICKED)
    expect(out.refused).toBe(3)
    expect(out.record?.picked).toHaveLength(DRIVE_MAX_PICKED)
  })

  it('removes a file', async () => {
    const key = await keyFor()
    await saveDriveToken(key, TOKEN, 'p')
    await addPicked(key, [doc('a'), doc('b')])
    const rec = await removePicked(key, ['a'])
    expect(rec?.picked.map((p) => p.id)).toEqual(['b'])
  })

  it('metadata updates never bring back a removed file', async () => {
    const key = await keyFor()
    await saveDriveToken(key, TOKEN, 'p')
    await addPicked(key, [doc('a')])
    await removePicked(key, ['a'])
    const rec = await updatePickedMeta(key, [{ ...doc('a'), name: 'Back?' }])
    expect(rec?.picked).toEqual([])
  })

  it('knows which files another Google account picked, and clears only those', async () => {
    const key = await keyFor()
    await saveDriveToken(key, TOKEN, 'first')
    await addPicked(key, [doc('mine-before')])
    await saveDriveToken(key, TOKEN, 'second')
    await addPicked(key, [doc('mine-now')])
    const rec = (await loadDrive(key))!
    expect(rec.picked.filter((p) => pickedByOtherAccount(rec, p)).map((p) => p.id)).toEqual([
      'mine-before',
    ])
    const cleared = await clearOtherAccountFiles(key)
    expect(cleared?.picked.map((p) => p.id)).toEqual(['mine-now'])
  })

  it('a file with no known picker, or a token with no known account, is never "other"', async () => {
    const rec = {
      vendorId: 'drive' as const,
      accessToken: null,
      expiresAt: null,
      permissionId: null,
      picked: [],
      savedAt: 0,
    }
    const f = { ...doc('a'), pickedBy: 'x' }
    expect(pickedByOtherAccount(rec, f)).toBe(false)
    expect(pickedByOtherAccount({ ...rec, permissionId: 'y' }, { ...f, pickedBy: null })).toBe(
      false,
    )
    expect(pickedByOtherAccount({ ...rec, permissionId: 'y' }, f)).toBe(true)
    expect(pickedByOtherAccount({ ...rec, permissionId: 'x' }, f)).toBe(false)
  })
})

describe('lifecycle', () => {
  it('deleteDrive clears the token and the picked set', async () => {
    const key = await keyFor()
    await saveDriveToken(key, TOKEN, 'p')
    await addPicked(key, [doc('a')])
    await deleteDrive(key)
    expect(await loadDrive(key)).toBeNull()
    expect(await hasConnectorConnection(key.credentialId, 'drive')).toBe(false)
  })

  it("an account move's wipe deletes it", async () => {
    const key = await keyFor()
    await saveDriveToken(key, TOKEN, 'p')
    expect(connectorDbNames(key.credentialId)).toContain(`zs-connectors-${key.credentialId}`)
    await deleteConnectorDbs(key.credentialId)
    expect(await loadDrive(key)).toBeNull()
  })
})
