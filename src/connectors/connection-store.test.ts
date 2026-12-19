import 'fake-indexeddb/auto'
import { base64 } from '@scure/base'
import { describe, expect, it } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../auth/age-identity.ts'
import { createAgeCodec } from '../persistence/age-codec.ts'
import type { EncryptionCodec } from '../persistence/codec.ts'
import {
  CONNECTION_RECORD_VERSION,
  connectionAad,
  deleteConnectorConnection,
  loadConnectorConnection,
  saveConnectorConnection,
  sealConnection,
  unsealConnection,
  type ConnectorConnection,
} from './connection-store.ts'

let credSeq = 0
const freshCredentialId = () => `cred-connectors-${++credSeq}`

// The real AGE codec, not identityCodec(): the double ignores AAD, and slot
// isolation is exactly what these tests exist to prove.
async function codecFor(seed: number, info = 'dek.connectors'): Promise<EncryptionCodec> {
  return createAgeCodec(deriveAgeIdentityFromRootKey(new Uint8Array(32).fill(seed), info))
}

const ACCESS = 'lin_oauth_ACCESS_TOKEN_SECRET_VALUE'
const REFRESH = 'lin_oauth_REFRESH_TOKEN_SECRET_VALUE'

function connection(vendorId = 'linear'): ConnectorConnection {
  return {
    vendorId,
    serverUrl: `https://mcp.${vendorId}.example/mcp`,
    client: { client_id: 'client-abc123', issuer: `https://mcp.${vendorId}.example` },
    tokens: {
      access_token: ACCESS,
      refresh_token: REFRESH,
      token_type: 'bearer',
      expires_in: 3600,
    },
    expiresAt: 1_800_000_000_000,
    discovery: {
      authorizationServerUrl: `https://mcp.${vendorId}.example`,
      resourceMetadataUrl: `https://mcp.${vendorId}.example/.well-known/oauth-protected-resource/mcp`,
    },
    savedAt: 1_700_000_000_000,
  }
}

async function rawRow(credentialId: string, vendorId: string): Promise<Record<string, unknown>> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(`zs-connectors-${credentialId}`)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction('connections').objectStore('connections').get(vendorId)
      req.onsuccess = () => resolve(req.result as Record<string, unknown>)
      req.onerror = () => reject(req.error)
    })
  } finally {
    db.close()
  }
}

async function putRaw(credentialId: string, row: Record<string, unknown>): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(`zs-connectors-${credentialId}`)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  try {
    await new Promise<void>((resolve, reject) => {
      const req = db.transaction('connections', 'readwrite').objectStore('connections').put(row)
      req.onsuccess = () => resolve()
      req.onerror = () => reject(req.error)
    })
  } finally {
    db.close()
  }
}

describe('connector connection store', () => {
  it('round-trips a sealed connection', async () => {
    const cid = freshCredentialId()
    const codec = await codecFor(1)
    await saveConnectorConnection(cid, connection(), codec)
    expect(await loadConnectorConnection(cid, 'linear', codec)).toEqual(connection())
  })

  it('stores raw AGE bytes with only the vendor id and version in the clear', async () => {
    const cid = freshCredentialId()
    await saveConnectorConnection(cid, connection(), await codecFor(1))
    const row = await rawRow(cid, 'linear')
    expect(Object.keys(row).sort()).toEqual(['sealed', 'v', 'vendorId'])
    expect(row.v).toBe(CONNECTION_RECORD_VERSION)
    // Tag check, not instanceof: fake-indexeddb's structured clone hands back a
    // Uint8Array from another realm under jsdom.
    expect(Object.prototype.toString.call(row.sealed)).toBe('[object Uint8Array]')
    const asText = new TextDecoder('latin1').decode(row.sealed as Uint8Array)
    for (const secret of [ACCESS, REFRESH, 'client-abc123']) expect(asText).not.toContain(secret)
    expect(asText.startsWith('age-encryption.org/v1')).toBe(true)
  })

  it('refuses a row replayed into another vendor slot', async () => {
    const cid = freshCredentialId()
    const codec = await codecFor(1)
    await saveConnectorConnection(cid, connection('linear'), codec)
    const linearRow = await rawRow(cid, 'linear')
    // Same ciphertext, filed under Notion's key: an attacker (or a bug) trying
    // to hand Notion's server a Linear token.
    await putRaw(cid, { ...linearRow, vendorId: 'notion' })
    expect(await loadConnectorConnection(cid, 'notion', codec)).toBeNull()
    // The original slot still opens.
    expect(await loadConnectorConnection(cid, 'linear', codec)).not.toBeNull()
  })

  it('binds the AAD to the vendor and to the connectors namespace', () => {
    const decode = (b: Uint8Array) => new TextDecoder().decode(b)
    expect(decode(connectionAad('linear'))).toBe('connectors:connection:linear')
    expect(decode(connectionAad('linear'))).not.toBe(decode(connectionAad('notion')))
  })

  it('cannot be opened by another profile or another purpose key', async () => {
    const sealed = await sealConnection(connection(), await codecFor(1))
    expect(await unsealConnection(sealed, await codecFor(2))).toBeNull()
    expect(await unsealConnection(sealed, await codecFor(1, 'dek.content'))).toBeNull()
    expect(await unsealConnection(sealed, await codecFor(1))).not.toBeNull()
  })

  it('refuses an unknown record version rather than guessing at its shape', async () => {
    const codec = await codecFor(1)
    const sealed = await sealConnection(connection(), codec)
    expect(
      await unsealConnection({ ...sealed, v: CONNECTION_RECORD_VERSION + 1 }, codec),
    ).toBeNull()
  })

  it('refuses a plaintext whose vendor disagrees with its slot', async () => {
    const codec = await codecFor(1)
    // Sealed for the notion slot, but carrying a linear connection inside.
    const sealed = {
      vendorId: 'notion',
      v: CONNECTION_RECORD_VERSION,
      sealed: await codec.encrypt(JSON.stringify(connection('linear')), connectionAad('notion')),
    }
    expect(await unsealConnection(sealed, codec)).toBeNull()
  })

  it('still reads a base64-shaped record (at-rest read tolerance)', async () => {
    const codec = await codecFor(1)
    const sealed = await sealConnection(connection(), codec)
    const legacy = { ...sealed, sealed: base64.encode(sealed.sealed as Uint8Array) }
    expect(await unsealConnection(legacy, codec)).toEqual(connection())
  })

  it('disconnect deletes only that vendor', async () => {
    const cid = freshCredentialId()
    const codec = await codecFor(1)
    await saveConnectorConnection(cid, connection('linear'), codec)
    await saveConnectorConnection(cid, connection('notion'), codec)
    await deleteConnectorConnection(cid, 'linear')
    expect(await loadConnectorConnection(cid, 'linear', codec)).toBeNull()
    expect(await loadConnectorConnection(cid, 'notion', codec)).not.toBeNull()
  })

  it('keeps profiles in separate databases', async () => {
    const a = freshCredentialId()
    const b = freshCredentialId()
    const codec = await codecFor(1)
    await saveConnectorConnection(a, connection(), codec)
    expect(await loadConnectorConnection(b, 'linear', codec)).toBeNull()
  })
})
