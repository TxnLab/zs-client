// Google Drive's sealed record: the access token, whose account it is, and the
// picked set — the files the user chose in Google's Picker, which are the
// whole of what the model may read.
//
// It lives in the profile's `zs-connectors-<cred>` store under the key
// `drive`, beside the hosted vendors' connections, so `hasConnectorConnection`
// answers "connected", an account move's wipe deletes it and logout keeps it.
// Its own AAD slot, so neither side can open the other's record as its own:
// a Drive row read as an MCP connection (or the reverse) fails to decrypt.
//
// Every change is a read-modify-write under the connection's Web Lock, so a
// token re-issue in one tab and a pick in another can't drop each other's
// write.

import type { ConnectorsKey } from '../codec-store.ts'
import { withStore } from '../connection-store.ts'
import { withRefreshLock } from '../token-refresh.ts'

export const DRIVE_VENDOR_ID = 'drive'
/** Bumped only by a change a v1 reader must refuse rather than misread. */
export const DRIVE_RECORD_VERSION = 1
/** The picked set's cap: a list refresh is one request per stale file. */
export const DRIVE_MAX_PICKED = 50

export interface PickedFile {
  id: string
  name: string
  mimeType: string
  /** ISO 8601, as Drive reports it. */
  modifiedTime: string | null
  /** Bytes; Google Docs, Sheets and Slides have none. */
  size: number | null
  /** The Google account (Drive `permissionId`) that picked it; null if unknown. */
  pickedBy: string | null
}

/** The sealed plaintext. */
export interface DriveRecord {
  vendorId: typeof DRIVE_VENDOR_ID
  accessToken: string | null
  /** Epoch ms. */
  expiresAt: number | null
  /** The account the current token belongs to. Only its opaque Drive id,
   *  never the email. */
  permissionId: string | null
  picked: PickedFile[]
  savedAt: number
}

interface StoredRecord {
  vendorId: string
  v: number
  sealed: Uint8Array | string
}

export function driveAad(): Uint8Array {
  return new TextEncoder().encode(`connectors:drive:v${DRIVE_RECORD_VERSION}`)
}

export async function sealDrive(record: DriveRecord, key: ConnectorsKey): Promise<StoredRecord> {
  return {
    vendorId: DRIVE_VENDOR_ID,
    v: DRIVE_RECORD_VERSION,
    sealed: await key.codec.encrypt(JSON.stringify(record), driveAad()),
  }
}

/** Null for anything that can't be trusted as this profile's Drive record. */
export async function unsealDrive(
  stored: StoredRecord,
  key: ConnectorsKey,
): Promise<DriveRecord | null> {
  if (stored.v !== DRIVE_RECORD_VERSION || stored.vendorId !== DRIVE_VENDOR_ID) return null
  try {
    const parsed = JSON.parse(await key.codec.decrypt(stored.sealed, driveAad())) as DriveRecord
    return parsed.vendorId === DRIVE_VENDOR_ID && Array.isArray(parsed.picked) ? parsed : null
  } catch {
    return null
  }
}

export async function loadDrive(key: ConnectorsKey): Promise<DriveRecord | null> {
  const stored = await withStore<StoredRecord | undefined>(key.credentialId, 'readonly', (s) =>
    s.get(DRIVE_VENDOR_ID),
  )
  return stored ? unsealDrive(stored, key) : null
}

/**
 * Change the record under the lock. `fn` gets the current record (null when
 * there is none) and returns the next one, or null to delete it.
 */
export function updateDrive(
  key: ConnectorsKey,
  fn: (current: DriveRecord | null) => DriveRecord | null,
  now: () => number = Date.now,
): Promise<DriveRecord | null> {
  return withRefreshLock(key.credentialId, DRIVE_VENDOR_ID, async () => {
    const next = fn(await loadDrive(key))
    if (next === null) {
      await withStore(key.credentialId, 'readwrite', (s) => s.delete(DRIVE_VENDOR_ID))
      return null
    }
    const stamped = { ...next, savedAt: now() }
    const sealed = await sealDrive(stamped, key)
    await withStore(key.credentialId, 'readwrite', (s) => s.put(sealed))
    return stamped
  })
}

function empty(): DriveRecord {
  return {
    vendorId: DRIVE_VENDOR_ID,
    accessToken: null,
    expiresAt: null,
    permissionId: null,
    picked: [],
    savedAt: 0,
  }
}

/**
 * A new token, creating the record on first connect. `permissionId` undefined
 * keeps the one stored: the account lookup failed, which mustn't block the
 * grant, and the next grant looks again.
 */
export function saveDriveToken(
  key: ConnectorsKey,
  token: { accessToken: string; expiresAt: number },
  permissionId: string | undefined,
): Promise<DriveRecord | null> {
  return updateDrive(key, (current) => ({
    ...(current ?? empty()),
    accessToken: token.accessToken,
    expiresAt: token.expiresAt,
    permissionId: permissionId ?? current?.permissionId ?? null,
  }))
}

export interface AddOutcome {
  record: DriveRecord | null
  added: number
  /** Over the cap: not added. */
  refused: number
}

/** Adds what the Picker returned, once per id; a re-pick refreshes the entry. */
export async function addPicked(
  key: ConnectorsKey,
  files: ReadonlyArray<Omit<PickedFile, 'pickedBy'>>,
): Promise<AddOutcome> {
  let added = 0
  let refused = 0
  const record = await updateDrive(key, (current) => {
    const base = current ?? empty()
    const picked = [...base.picked]
    for (const f of files) {
      const entry: PickedFile = { ...f, pickedBy: base.permissionId }
      const at = picked.findIndex((p) => p.id === f.id)
      if (at >= 0) picked[at] = entry
      else if (picked.length >= DRIVE_MAX_PICKED) refused++
      else {
        picked.push(entry)
        added++
      }
    }
    return { ...base, picked }
  })
  return { record, added, refused }
}

export function removePicked(key: ConnectorsKey, ids: readonly string[]) {
  return updateDrive(key, (current) =>
    current ? { ...current, picked: current.picked.filter((p) => !ids.includes(p.id)) } : null,
  )
}

/** Fresh metadata from Drive for files still in the set; a removed one stays removed. */
export function updatePickedMeta(
  key: ConnectorsKey,
  metas: ReadonlyArray<Pick<PickedFile, 'id' | 'name' | 'mimeType' | 'modifiedTime' | 'size'>>,
) {
  return updateDrive(key, (current) => {
    if (!current) return null
    const byId = new Map(metas.map((m) => [m.id, m]))
    return {
      ...current,
      picked: current.picked.map((p) => {
        const m = byId.get(p.id)
        return m ? { ...p, ...m } : p
      }),
    }
  })
}

/** Picked by a different Google account than the token's: unreadable now. */
export function pickedByOtherAccount(record: DriveRecord, file: PickedFile): boolean {
  return (
    record.permissionId !== null && file.pickedBy !== null && file.pickedBy !== record.permissionId
  )
}

export function clearOtherAccountFiles(key: ConnectorsKey) {
  return updateDrive(key, (current) =>
    current
      ? { ...current, picked: current.picked.filter((p) => !pickedByOtherAccount(current, p)) }
      : null,
  )
}

export function deleteDrive(key: ConnectorsKey): Promise<unknown> {
  return updateDrive(key, () => null)
}
