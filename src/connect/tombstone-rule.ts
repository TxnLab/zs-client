/**
 * The one transaction the session worker signs as a tombstone key
 * (./tombstone): the escrow's `setTombstone(pay)void` call from that key,
 * referencing that key's own box, and nothing else.
 *
 * A tombstone cannot be undone, so a stray signature as this key cannot
 * un-revoke anything. What it could still do is revoke early (a call the page
 * sends before the user asked), or put the key's signature on a call to some
 * other app, or on another network, where this build has no say over what it
 * means. The rule keeps the key to exactly one transaction: this build's
 * escrow, this build's network, this key's own box. Which app and which
 * network come from the worker's build, never from the message, or a caller
 * could name an app it controls.
 *
 * The worker bundle carries no algosdk, so this does not decode a transaction
 * and judge its fields: a decoder lenient about one field is a way past the
 * rule. It reads only the fields that vary between legitimate revokes (the
 * validity rounds, the genesis and the group), rebuilds the whole transaction
 * canonically from them and from values the worker itself holds, and signs
 * only bytes identical to that. Anything else, from an extra key or an access
 * list in place of `apbx` to an integer encoded one byte wider than it needs,
 * differs from the rebuild.
 *
 * Bundled into the session worker behind the Connect flag: nothing at module
 * scope but functions, so a build without the flag drops all of it (./seed).
 */

interface CallFields {
  firstValid: bigint
  lastValid: bigint
  /** The genesis id's bytes; null when the transaction names none. */
  genesisId: Uint8Array | null
  genesisHash: Uint8Array
  group: Uint8Array
}

// `setTombstone(pay)void`, written out rather than derived: a selector
// computed from the ARC-56 would follow the ARC-56 wherever it moved. The test
// checks it against algosdk's computation.
function setTombstoneSelector(): number[] {
  return [0x89, 0x4d, 0x75, 0x0c]
}

/**
 * Whether `message` is exactly the bytes algosdk signs (`TX` and the
 * canonical msgpack) for this key's `setTombstone` call: type `appl`, NoOp, on
 * `escrowAppId`, sender the tombstone key, one app arg (the selector), one box
 * (`r` and the key, on the called app) and then four empty box references, a
 * group id, and no fee, note, lease, rekey, other reference or other field.
 * Never throws.
 */
export function tombstoneSetAllowed(
  message: Uint8Array,
  tombstonePublicKey: Uint8Array,
  escrowAppId: bigint,
  /** The network's genesis hash, or null where it has no fixed one (localnet). */
  genesisHash: Uint8Array | null,
): boolean {
  try {
    if (!(tombstonePublicKey instanceof Uint8Array) || tombstonePublicKey.length !== 32) {
      return false
    }
    // App 0 is a create, and no app id is past a u64.
    if (typeof escrowAppId !== 'bigint' || escrowAppId <= 0n || escrowAppId > u64Max()) {
      return false
    }
    if (
      genesisHash !== null &&
      (!(genesisHash instanceof Uint8Array) || genesisHash.length !== 32)
    ) {
      return false
    }
    const fields = readCallFields(message, tombstonePublicKey, escrowAppId)
    if (fields === null) return false
    // A first round of 0 is omitted by the canonical encoding, so no real
    // transaction carries one; the ledger refuses a window that ends first.
    if (fields.firstValid === 0n || fields.lastValid < fields.firstValid) return false
    // The worker's own hash where the network has one, so the rebuild differs
    // from a message signed for another network.
    const expected = encodeCall(
      { ...fields, genesisHash: genesisHash ?? fields.genesisHash },
      tombstonePublicKey,
      escrowAppId,
    )
    return expected !== null && sameBytes(expected, message)
  } catch {
    return false
  }
}

function u64Max(): bigint {
  return 0xffff_ffff_ffff_ffffn
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** A canonical msgpack writer for the handful of shapes the call holds. */
function writer() {
  const out: number[] = []
  const key = (name: string) => {
    out.push(0xa0 | name.length)
    for (let i = 0; i < name.length; i++) out.push(name.charCodeAt(i))
  }
  // The smallest width that holds the value, as the canonical encoding does.
  const uint = (value: bigint): boolean => {
    if (value < 0n || value > u64Max()) return false
    let width: number
    if (value <= 0x7fn) {
      out.push(Number(value))
      return true
    } else if (value <= 0xffn) {
      out.push(0xcc)
      width = 1
    } else if (value <= 0xffffn) {
      out.push(0xcd)
      width = 2
    } else if (value <= 0xffff_ffffn) {
      out.push(0xce)
      width = 4
    } else {
      out.push(0xcf)
      width = 8
    }
    for (let i = width - 1; i >= 0; i--) out.push(Number((value >> BigInt(8 * i)) & 0xffn))
    return true
  }
  const bin = (bytes: ArrayLike<number>) => {
    out.push(0xc4, bytes.length)
    for (let i = 0; i < bytes.length; i++) out.push(bytes[i])
  }
  return { out, key, uint, bin }
}

/**
 * `apaa`, `apbx` and `apid`, which sort ahead of every variable field and are
 * fixed by the worker's own values. Null for an app id no encoding holds.
 */
function fixedPrefix(tombstone: Uint8Array, appId: bigint): number[] | null {
  const w = writer()
  w.key('apaa')
  w.out.push(0x91) // fixarray of 1
  w.bin(setTombstoneSelector())
  w.key('apbx')
  // A fixarray of 5. The key's own box is a fixmap of 1: `i` is 0 (the called
  // app), so the canonical encoding omits it.
  w.out.push(0x95, 0x81)
  w.key('n')
  w.bin([0x72, ...tombstone]) // 'r' and the key: the protocol's tombstoneBoxKey
  // The four references the SDK adds to every escrow call, since algod counts
  // the size of the escrow's program against a budget each one raises. They
  // name no box, so `n` is omitted too and each is an empty map.
  w.out.push(0x80, 0x80, 0x80, 0x80)
  w.key('apid')
  if (!w.uint(appId)) return null
  return w.out
}

/**
 * The variable fields, read from a fixed shape: `TX`, a fixmap of 9 entries
 * (10 with `gen`), the fixed prefix byte for byte, then `fv`, `gen`?, `gh`,
 * `grp`, `lv` in canonical key order. The rest of the message is never read
 * here; the comparison with the rebuild covers it byte for byte.
 */
function readCallFields(m: Uint8Array, tombstone: Uint8Array, appId: bigint): CallFields | null {
  if (m.length < 3 || m[0] !== 0x54 || m[1] !== 0x58) return null
  const withGenesisId = m[2] === 0x8a
  if (!withGenesisId && m[2] !== 0x89) return null
  const prefix = fixedPrefix(tombstone, appId)
  if (prefix === null || m.length < 3 + prefix.length) return null
  for (let i = 0; i < prefix.length; i++) if (m[3 + i] !== prefix[i]) return null
  let at = 3 + prefix.length

  const key = (name: string): boolean => {
    if (m[at] !== (0xa0 | name.length)) return false
    for (let i = 0; i < name.length; i++) {
      if (m[at + 1 + i] !== name.charCodeAt(i)) return false
    }
    at += 1 + name.length
    return true
  }
  // Any width msgpack allows for an unsigned integer; the rebuild uses the
  // smallest, so a wider one read here fails the comparison.
  const uint = (): bigint | null => {
    const lead = m[at]
    if (lead === undefined) return null
    if (lead <= 0x7f) {
      at += 1
      return BigInt(lead)
    }
    const width = lead === 0xcc ? 1 : lead === 0xcd ? 2 : lead === 0xce ? 4 : lead === 0xcf ? 8 : 0
    if (width === 0 || at + 1 + width > m.length) return null
    let value = 0n
    for (let i = 0; i < width; i++) value = (value << 8n) | BigInt(m[at + 1 + i])
    at += 1 + width
    return value
  }
  const bin32 = (): Uint8Array | null => {
    if (m[at] !== 0xc4 || m[at + 1] !== 32 || at + 34 > m.length) return null
    const out = m.slice(at + 2, at + 34)
    at += 34
    return out
  }
  const str = (): Uint8Array | null => {
    const lead = m[at]
    if (lead === undefined) return null
    let length: number
    let skip: number
    if ((lead & 0xe0) === 0xa0) {
      length = lead & 0x1f
      skip = 1
    } else if (lead === 0xd9 && at + 1 < m.length) {
      length = m[at + 1]
      skip = 2
    } else {
      return null
    }
    if (at + skip + length > m.length) return null
    const out = m.slice(at + skip, at + skip + length)
    at += skip + length
    return out
  }

  if (!key('fv')) return null
  const firstValid = uint()
  if (firstValid === null) return null
  let genesisId: Uint8Array | null = null
  if (withGenesisId) {
    if (!key('gen')) return null
    genesisId = str()
    if (genesisId === null) return null
  }
  if (!key('gh')) return null
  const genesisHash = bin32()
  if (genesisHash === null) return null
  if (!key('grp')) return null
  const group = bin32()
  if (group === null) return null
  if (!key('lv')) return null
  const lastValid = uint()
  if (lastValid === null) return null
  return { firstValid, lastValid, genesisId, genesisHash, group }
}

/** The canonical bytes to sign for the call, or null for fields no canonical encoding holds. */
function encodeCall(f: CallFields, tombstone: Uint8Array, appId: bigint): Uint8Array | null {
  const prefix = fixedPrefix(tombstone, appId)
  if (prefix === null) return null
  const w = writer()
  w.out.push(0x54, 0x58, f.genesisId === null ? 0x89 : 0x8a, ...prefix)
  w.key('fv')
  if (!w.uint(f.firstValid)) return null
  if (f.genesisId !== null) {
    // An empty id is omitted, never encoded; past 255 bytes it needs str16,
    // and no network's id is that long.
    const length = f.genesisId.length
    if (length === 0 || length > 0xff) return null
    w.key('gen')
    if (length <= 31) w.out.push(0xa0 | length)
    else w.out.push(0xd9, length)
    for (const b of f.genesisId) w.out.push(b)
  }
  w.key('gh')
  w.bin(f.genesisHash)
  w.key('grp')
  w.bin(f.group)
  w.key('lv')
  if (!w.uint(f.lastValid)) return null
  w.key('snd')
  w.bin(tombstone)
  w.key('type')
  w.out.push(0xa4, 0x61, 0x70, 0x70, 0x6c) // fixstr 'appl'
  return Uint8Array.from(w.out)
}
