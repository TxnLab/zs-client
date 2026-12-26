/**
 * The user's own names for the spending grants they made themselves, kept on
 * this device beside the connected apps (./app-store) and sealed as they are.
 *
 * A name never goes on chain. It reaches the user's other devices only through
 * sync, when they have turned it on (./agent-names-sync). A device without it
 * still knows the grant for the user's own, by its keys, and shows its number.
 *
 * A row also keeps the number the grant's next key gets. The chain says which
 * numbers are on the grant now, but not which were and have been deleted since,
 * and a number must never be used twice (./agent-key).
 */
import type { Network } from '../algorand/network'
import type { EncryptionCodec } from '../persistence/codec'
import { padUtf8, utf8Length } from '../persistence/pad-utf8'
import { ConnectStoreError, SEALED_PLAINTEXT_LENGTH, run, withDb } from './app-store'

/** Beside ./app-store's 1 and 2, in the same store: no reader of one opens another. */
const GRANT_NAME_RECORD_VERSION = 3

/** The longest name, in characters as a user counts them. */
export const MAX_GRANT_NAME = 60

/** Which grant: a number means nothing without the escrow app and its network. */
export interface GrantRef {
  network: Network
  /** Decimal. */
  escrowAppId: string
  /** Decimal. */
  grantId: string
}

export interface GrantName extends GrantRef {
  /** Empty while the user has given none. */
  name: string
  /** The lowest number no key of the grant's has had, as far as this device knows. */
  nextKey: number
  /**
   * When the name was given: epoch ms, but always past the name it replaced,
   * since a merge keeps the later (mergeGrantNames). 0 while there is none.
   */
  updatedAt: number
  /**
   * Its grant is not known to have been made, so this device alone has the row
   * (./agent-names-sync). One that was sent could not be taken back: every
   * other device would hand the name on, to whichever grant got the number.
   */
  pending?: true
}

/** Not a site's row for the same grant (connectGrantId), which has a "g" here. */
export const grantNameId = (ref: GrantRef) => `${ref.network}:n:${ref.escrowAppId}:${ref.grantId}`

const nameAad = (id: string) => new TextEncoder().encode(`connect:name:${id}`)

/** What the user typed as a name is kept: one line, no longer than MAX_GRANT_NAME. */
export function cleanGrantName(typed: string): string {
  const oneLine = typed.replace(/[\s\p{Cc}]+/gu, ' ').trim()
  return Array.from(oneLine).slice(0, MAX_GRANT_NAME).join('').trim()
}

/** Whether a decrypted value, from the store or another device, is one of these. */
export function isGrantName(value: unknown): value is GrantName {
  const v = value as GrantName | null
  return (
    typeof v === 'object' &&
    v !== null &&
    (v.network === 'mainnet' || v.network === 'testnet' || v.network === 'localnet') &&
    typeof v.escrowAppId === 'string' &&
    /^[1-9][0-9]*$/.test(v.escrowAppId) &&
    typeof v.grantId === 'string' &&
    /^[1-9][0-9]*$/.test(v.grantId) &&
    typeof v.name === 'string' &&
    v.name === cleanGrantName(v.name) &&
    Number.isSafeInteger(v.nextKey) &&
    v.nextKey >= 0 &&
    Number.isSafeInteger(v.updatedAt) &&
    (v.pending === undefined || v.pending === true)
  )
}

/**
 * Two copies of one grant's row, as any device merges them: the later name, and
 * the higher key number whichever copy has it. A pending name gives way to any
 * other: a device that has that knows of a grant that was made under the number.
 * Beside a copy without a name it stays, and stays pending. The device that sent
 * that one found the grant by its keys, and this may be the only one that has
 * its name.
 */
export function mergeGrantNames(a: GrantName, b: GrantName): GrantName {
  const nextKey = Math.max(a.nextKey, b.nextKey)
  if (a.pending !== b.pending) {
    const [pending, made] = a.pending ? [a, b] : [b, a]
    return { ...(made.updatedAt > 0 ? made : pending), nextKey }
  }
  const later = a.updatedAt !== b.updatedAt ? a.updatedAt > b.updatedAt : a.name >= b.name
  return { ...(later ? a : b), nextKey }
}

interface StoredName {
  id: string
  v: number
  sealed: Uint8Array
}

async function seal(row: GrantName, codec: EncryptionCodec): Promise<StoredName> {
  const id = grantNameId(row)
  const json = JSON.stringify({
    network: row.network,
    escrowAppId: row.escrowAppId,
    grantId: row.grantId,
    name: row.name,
    nextKey: row.nextKey,
    updatedAt: row.updatedAt,
    pending: row.pending,
  })
  if (utf8Length(json) > SEALED_PLAINTEXT_LENGTH) {
    throw new ConnectStoreError('the grant’s name is too long to store')
  }
  return {
    id,
    v: GRANT_NAME_RECORD_VERSION,
    // Padded, or the row's length would say how long the name is.
    sealed: await codec.encrypt(padUtf8(json, SEALED_PLAINTEXT_LENGTH), nameAad(id)),
  }
}

/** Null for a row that isn't one of these, or that this profile can't open. */
async function unseal(
  stored: StoredName | undefined,
  codec: EncryptionCodec,
): Promise<GrantName | null> {
  if (stored?.v !== GRANT_NAME_RECORD_VERSION) return null
  try {
    const row: unknown = JSON.parse(await codec.decrypt(stored.sealed, nameAad(stored.id)))
    return isGrantName(row) && grantNameId(row) === stored.id ? row : null
  } catch {
    return null
  }
}

const sameRow = (a: StoredName | undefined, b: StoredName | undefined) =>
  a === undefined || b === undefined
    ? a === b
    : a.v === b.v &&
      a.sealed.length === b.sealed.length &&
      a.sealed.every((x, i) => x === b.sealed[i])

/**
 * Puts `next` where `before` still is, or nothing for null. False, and no
 * change, when it no longer is.
 */
function replace(
  db: IDBDatabase,
  before: StoredName | undefined,
  id: string,
  next: StoredName | null,
): Promise<boolean> {
  let replaced = false
  return run(db, 'readwrite', (store) => {
    const read = store.get(id) as IDBRequest<StoredName | undefined>
    read.addEventListener('success', () => {
      if (!sameRow(read.result, before)) return
      if (next === null) store.delete(id)
      else store.put(next)
      replaced = true
    })
    return read
  }).then(() => replaced)
}

/** A later build's row, which is not this one's to replace. */
class NewerRowError extends ConnectStoreError {}

/**
 * Reads the grant's row, changes it and writes it. Sealing takes longer than a
 * transaction may stay open, and sync or another tab can write in between, so a
 * row that has moved is read and changed again. Null from `change` writes nothing.
 */
async function change(
  credentialId: string,
  ref: GrantRef,
  codec: EncryptionCodec,
  apply: (now: GrantName | null) => GrantName | null,
): Promise<GrantName | null> {
  const id = grantNameId(ref)
  return withDb(credentialId, async (db) => {
    for (;;) {
      const stored = await run<StoredName | undefined>(db, 'readonly', (s) => s.get(id))
      // One of this version that doesn't open is replaced: it was already lost.
      if (stored !== undefined && stored.v !== GRANT_NAME_RECORD_VERSION) {
        throw new NewerRowError('this grant is recorded by a newer version of the app')
      }
      const current = await unseal(stored, codec)
      const next = apply(current)
      if (next === null) return current
      if (await replace(db, stored, id, await seal(next, codec))) return next
    }
  })
}

/**
 * Records what is given of the grant's name and next key number, and keeps the
 * rest. The number only ever goes up. `pending` is for a grant that is about to
 * be made, and any later save, with nothing in it too, says that it was; under
 * a number that has a grant already it changes nothing. Resolves once it is on
 * disk.
 */
export async function saveGrantName(
  credentialId: string,
  ref: GrantRef,
  update: { name?: string; nextKey?: number; pending?: true },
  codec: EncryptionCodec,
  now: number = Date.now(),
): Promise<GrantName> {
  const saved = await change(credentialId, ref, codec, (current) => {
    if (update.pending && current !== null && !current.pending) return null
    return updated(ref, current, update, now)
  })
  return saved!
}

function updated(
  ref: GrantRef,
  current: GrantName | null,
  update: { name?: string; nextKey?: number; pending?: true },
  now: number,
): GrantName {
  return {
    network: ref.network,
    escrowAppId: ref.escrowAppId,
    grantId: ref.grantId,
    name: update.name === undefined ? (current?.name ?? '') : cleanGrantName(update.name),
    nextKey: Math.max(current?.nextKey ?? 0, update.nextKey ?? 0),
    // Only a name moves it. This device may not have the grant's name yet, or
    // have an old one, and a new key number dated now would carry that over the
    // name on every other device. Past the one it replaces even on a clock that
    // is behind the device that wrote it, or a merge would keep the old name.
    updatedAt:
      update.name === undefined
        ? (current?.updatedAt ?? 0)
        : Math.max(now, (current?.updatedAt ?? 0) + 1),
    ...(update.pending && { pending: true as const }),
  }
}

/**
 * Merges rows from another device into this one's. How many changed anything
 * here. One a later build has here is passed over, and costs the rest nothing.
 */
export async function mergeIntoGrantNames(
  credentialId: string,
  rows: readonly GrantName[],
  codec: EncryptionCodec,
): Promise<number> {
  let changed = 0
  for (const row of rows) {
    let differs = false
    await change(credentialId, row, codec, (current) => {
      const merged = current === null ? row : mergeGrantNames(current, row)
      differs =
        current === null ||
        merged.name !== current.name ||
        merged.nextKey !== current.nextKey ||
        merged.updatedAt !== current.updatedAt ||
        merged.pending !== current.pending
      return differs ? merged : null
    }).catch((err: unknown) => {
      if (!(err instanceof NewerRowError)) throw err
    })
    if (differs) changed++
  }
  return changed
}

/** Every one of this device's that opens. */
export async function listGrantNames(
  credentialId: string,
  codec: EncryptionCodec,
): Promise<GrantName[]> {
  return withDb(credentialId, async (db) => {
    const rows = await run<StoredName[]>(db, 'readonly', (s) => s.getAll())
    const names = await Promise.all(rows.map((row) => unseal(row, codec)))
    return names.filter((name) => name !== null)
  })
}

let changed: (() => void) | null = null

/** Has `listener` told when the user gave, changed or added to a name. Null stops it. */
export function onGrantNamesChanged(listener: (() => void) | null): void {
  changed = listener
}

/** Tells sync there is something to send. Not from the store's own writes: a merge is no change. */
export function grantNamesChanged(): void {
  changed?.()
}

const mergedListeners = new Set<() => void>()

/** Has `listener` told when names came in from another device. Returns the unsubscribe. */
export function onGrantNamesMerged(listener: () => void): () => void {
  mergedListeners.add(listener)
  return () => {
    mergedListeners.delete(listener)
  }
}

/** Tells an open Settings list that the names it read are old. */
export function grantNamesMerged(): void {
  for (const listener of mergedListeners) listener()
}

/**
 * Forgets the pending row of a grant that was never made: another owner took its
 * number first. Kept, the name would show on whichever grant of the user's
 * another device made under that number. A row that is not pending stays: it is
 * that grant's own.
 */
export async function forgetGrantName(
  credentialId: string,
  ref: GrantRef,
  codec: EncryptionCodec,
): Promise<void> {
  const id = grantNameId(ref)
  await withDb(credentialId, async (db) => {
    const stored = await run<StoredName | undefined>(db, 'readonly', (s) => s.get(id))
    if ((await unseal(stored, codec))?.pending) await replace(db, stored, id, null)
  })
}
