// Seal / open one mirror file. Pure with respect to storage: it takes a
// codec and a string, and knows nothing about IndexedDB or the filesystem.
//
// Two properties this module is responsible for holding:
//
//   - **Domain separation from the at-rest codec.** The outer AAD is
//     `mirror:v1:<deviceId>:<kind>:<recordId>`, which shares no prefix with
//     the at-rest `conv:{id}` / `msg:{cid}:{id}`. A folder blob therefore
//     cannot be substituted into an IDB record slot, or vice versa, even
//     though both are AGE and both are reachable from the same rootKey.
//   - **Identity binding, not path binding.** The AAD names the logical
//     record, not the file it happens to live in. A sync client that renames
//     our file to `foo (1).age` has not invalidated it, so the sweeper can
//     still read (and therefore safely retire) the duplicate — while a file
//     *moved into another device's subtree* fails validation, because the
//     declared `deviceId` no longer matches where it was found.

import { toCiphertextBase64, type EncryptionCodec } from '../codec.ts'
import type { ConversationRecord, MessageRecord } from '../schema.ts'
import { parseWithBigint, stringifyWithBigint } from './bigint-json.ts'
import {
  CONVERSATION_REGISTERS,
  MESSAGE_REGISTERS,
  MIRROR_FORMAT,
  MIRROR_VERSION,
  MirrorEnvelopeError,
  MirrorVersionError,
  type MirrorEnvelope,
  type MirrorKind,
} from './types.ts'

export function mirrorAAD(deviceId: string, kind: MirrorKind, recordId: string): Uint8Array {
  return new TextEncoder().encode(`mirror:v${MIRROR_VERSION}:${deviceId}:${kind}:${recordId}`)
}

// `head` is per-device rather than per-record, so it binds a fixed literal in
// the record-id slot instead of leaving the slot absent — an empty component
// would let a head blob and a record blob with an empty id collide.
export const HEAD_AAD_ID = '#head'

function recordIdOf(env: MirrorEnvelope): string {
  switch (env.kind) {
    case 'conv':
    case 'msg':
      return env.record.id
    case 'tomb':
      return env.target.id
    case 'head':
      return HEAD_AAD_ID
  }
}

/**
 * Seal an envelope to the RAW AGE bytes that go on disk. The file holds the
 * ciphertext itself, never base64 text: base64 would inflate every record by a
 * third everywhere the bytes pile up (local copy, cloud copy, version history,
 * and a replica on every other machine).
 *
 * The INNER `record.encrypted` is normalised to base64 first, and that is what
 * holds `MIRROR_VERSION` at 1 through the at-rest bytes migration:
 * the envelope JSON is the wire
 * format, and it stays byte-identical to what string-era builds wrote. A
 * byte-shaped record would otherwise `JSON.stringify` to `{"0":82,"1":...}` —
 * valid JSON that no peer, and no rolled-back copy of this build, can ever
 * decrypt. The compiler cannot see it, because `stringifyWithBigint` takes
 * `unknown`.
 */
export async function sealEnvelope(
  codec: EncryptionCodec,
  env: MirrorEnvelope,
): Promise<Uint8Array> {
  const aad = mirrorAAD(env.deviceId, env.kind, recordIdOf(env))
  return codec.encrypt(stringifyWithBigint(withBase64Record(env)), aad)
}

// `tomb` and `head` carry no record and pass through untouched. Returns the
// envelope itself when the ciphertext is already a string (a legacy record
// that nothing has rewritten), so that case allocates nothing.
function withBase64Record(env: MirrorEnvelope): MirrorEnvelope {
  if (env.kind !== 'conv' && env.kind !== 'msg') return env
  const { encrypted } = env.record
  if (typeof encrypted === 'string') return env
  // Rebuilt per kind rather than spread over the union: a spread widens
  // `record` to the union of both record types, which no longer satisfies
  // either branch.
  return env.kind === 'conv'
    ? { ...env, record: { ...env.record, encrypted: toCiphertextBase64(encrypted) } }
    : { ...env, record: { ...env.record, encrypted: toCiphertextBase64(encrypted) } }
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    throw new MirrorEnvelopeError(`${what} is not an object`)
  }
  return value as Record<string, unknown>
}

function assertStamps(value: unknown, registers: readonly string[]): void {
  const obj = asObject(value, 'stamps')
  for (const r of registers) {
    if (typeof obj[r] !== 'string' || obj[r] === '') {
      throw new MirrorEnvelopeError(`stamps.${r} missing`)
    }
  }
}

// Record shape is validated only as far as the mirror actually depends on it:
// a stable id and an opaque ciphertext string. Everything else rides through
// untouched, which is what lets a record gain optional fields (the
// decrypt-side read-tolerance pattern) without a mirror format bump.
function assertRecordShape(value: unknown, what: string): void {
  const obj = asObject(value, what)
  if (typeof obj.id !== 'string' || obj.id === '') {
    throw new MirrorEnvelopeError(`${what}.id missing`)
  }
  if (typeof obj.encrypted !== 'string') {
    throw new MirrorEnvelopeError(`${what}.encrypted missing`)
  }
}

export interface ExpectedIdentity {
  deviceId: string
  kind: MirrorKind
  recordId: string
}

/**
 * Decrypt and validate one file's contents.
 *
 * Throws `MirrorVersionError` for a format version this build does not know —
 * the caller must leave such a file strictly alone (never applied, never
 * collected), so that an older client sharing a folder with a newer one
 * cannot destroy what it fails to understand.
 *
 * Throws `MirrorEnvelopeError` for anything malformed or mis-filed. The
 * caller treats that as "unreadable", caches it against the file's size and
 * mtime, and does not retry until the bytes change — which is also how a
 * torn, half-replicated file heals itself once the sync client finishes.
 */
export async function openEnvelope(
  codec: EncryptionCodec,
  ciphertext: Uint8Array,
  expected: ExpectedIdentity,
): Promise<MirrorEnvelope> {
  const aad = mirrorAAD(expected.deviceId, expected.kind, expected.recordId)
  // A decrypt failure here is an AEAD failure — wrong key, wrong AAD, or torn
  // bytes. It propagates as-is; the caller does not need to distinguish them,
  // and trying to would leak which of the three it was.
  //
  // A file written before records moved from base64 text to raw bytes lands
  // here too: its ASCII handed straight to AGE is not a parseable header, so
  // it fails closed as unreadable rather than being misread.
  const plaintext = await codec.decrypt(ciphertext, aad)

  let parsed: unknown
  try {
    parsed = parseWithBigint(plaintext)
  } catch {
    throw new MirrorEnvelopeError('envelope is not valid JSON')
  }
  const obj = asObject(parsed, 'envelope')

  if (obj.f !== MIRROR_FORMAT) throw new MirrorEnvelopeError('not a mirror envelope')
  // Version is checked before anything else structural: a v2 envelope is
  // expected to look unfamiliar, and must not be reported as malformed.
  if (obj.v !== MIRROR_VERSION) throw new MirrorVersionError(obj.v)

  if (obj.kind !== expected.kind) {
    throw new MirrorEnvelopeError(`kind ${String(obj.kind)} found under ${expected.kind}`)
  }
  // The declared writer must match the subtree the file was found in. This is
  // what makes the one-writer-per-file invariant checkable rather than merely
  // intended — a file relocated into someone else's subtree is rejected.
  if (obj.deviceId !== expected.deviceId) {
    throw new MirrorEnvelopeError('deviceId does not match its subtree')
  }

  switch (obj.kind) {
    case 'conv':
      assertRecordShape(obj.record, 'record')
      assertStamps(obj.stamps, CONVERSATION_REGISTERS)
      break
    case 'msg':
      assertRecordShape(obj.record, 'record')
      assertStamps(obj.stamps, MESSAGE_REGISTERS)
      break
    case 'tomb': {
      const target = asObject(obj.target, 'target')
      if (target.kind !== 'conv' && target.kind !== 'msg') {
        throw new MirrorEnvelopeError('tombstone target kind invalid')
      }
      if (typeof target.id !== 'string' || target.id === '') {
        throw new MirrorEnvelopeError('tombstone target id missing')
      }
      if (typeof obj.stamp !== 'string' || obj.stamp === '') {
        throw new MirrorEnvelopeError('tombstone stamp missing')
      }
      break
    }
    case 'head':
      if (typeof obj.seq !== 'number' || !Number.isFinite(obj.seq)) {
        throw new MirrorEnvelopeError('head seq missing')
      }
      break
    default:
      throw new MirrorEnvelopeError(`unknown kind ${String(obj.kind)}`)
  }

  const env = obj as unknown as MirrorEnvelope
  // The id inside the envelope is authoritative; the filename only had to be
  // good enough to reproduce the AAD. Disagreement means the file was
  // tampered with or mis-filed, and either way it is not usable.
  if (recordIdOf(env) !== expected.recordId) {
    throw new MirrorEnvelopeError('record id does not match its filename')
  }
  return env
}

export type { ConversationRecord, MessageRecord }
