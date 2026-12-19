import { base64urlnopad } from '@scure/base'

import type { S3MirrorConfig } from './client'
import { S3_PROVIDERS, type S3ProviderId } from './providers'

// One string that carries a whole bucket configuration, so the second device
// does not have to retype six fields on a phone keyboard.
//
// This is where the feature lives or dies. Device 1 needs the form; device 2
// needs to not need it. Endpoint, region, bucket, prefix, key id and secret
// typed on a touch keyboard, with a secret that is 40 random characters, is
// where a user gives up — and a single wrong character produces a 403 that
// reads exactly like the wrong key.
//
// **It is a bearer credential in one line.** Anyone holding it can read and
// write the bucket. That is why every surface that produces one gates on the
// passkey first, and why the deep-link form of it rides a URL *fragment*, which
// browsers never send to a server.
//
// `base64urlnopad` rather than plain base64 for one reason that matters: the
// string travels inside a URL fragment, and `+`, `/` and `=` all need escaping
// there. Encoding around that at each call site is how the two halves drift.

const VERSION = 1
const PREFIX = `zsmirror${VERSION}:`

/** Matches any version of the format, so a newer one is recognised rather than rejected as noise. */
const ANY_VERSION = /^zsmirror(\d+):/

/**
 * What actually rides in the blob.
 *
 * Field names are the config's own rather than one-letter abbreviations. The
 * saving would be about 60 bytes on a string that is comfortably inside what a
 * QR holds at this size, and a self-describing blob is one a user can paste
 * into a decoder when something has gone wrong.
 */
interface ConnectionPayload {
  endpoint: string
  region: string
  bucket: string
  prefix?: string
  accessKeyId: string
  secretAccessKey: string
  forcePathStyle?: boolean
  /**
   * Which preset the sender picked. Carried rather than inferred from the
   * endpoint: a self-hosted server is on an arbitrary hostname, so inference
   * would answer `other` for exactly the two providers whose region defaults
   * differ — and a wrong guess there locks or mis-seeds a field.
   */
  providerId?: S3ProviderId
}

export type ConnectionStringFailure =
  /** Not this format at all — most likely the user pasted something else. */
  | 'not-a-connection-string'
  /** This format, from a version that postdates this build. */
  | 'newer-version'
  /** Right prefix, but the body is not base64url of JSON. */
  | 'malformed'
  /** Decoded, but a field the mirror cannot work without is missing or the wrong type. */
  | 'incomplete'

export type ConnectionStringResult =
  | { ok: true; config: S3MirrorConfig; providerId: S3ProviderId }
  | { ok: false; reason: ConnectionStringFailure }

function isProviderId(value: unknown): value is S3ProviderId {
  return typeof value === 'string' && S3_PROVIDERS.some((p) => p.id === value)
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * Build the string for a configuration this device is already using.
 *
 * `sessionToken` is deliberately dropped. It is a short-lived credential, and
 * putting one in a string whose whole purpose is to be scanned later would hand
 * the second device a configuration that works on the day it is set up and
 * stops without explanation afterwards.
 */
export function encodeConnectionString(config: S3MirrorConfig, providerId: S3ProviderId): string {
  const payload: ConnectionPayload = {
    endpoint: config.endpoint,
    region: config.region,
    bucket: config.bucket,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    providerId,
  }
  if (config.prefix) payload.prefix = config.prefix
  // Only when it differs from the default the reader applies, so the common
  // case stays out of the blob.
  if (config.forcePathStyle === false) payload.forcePathStyle = false

  const bytes = new TextEncoder().encode(JSON.stringify(payload))
  return `${PREFIX}${base64urlnopad.encode(bytes)}`
}

/**
 * Read a string a user pasted, or one lifted out of a URL fragment.
 *
 * Every failure is named, because the three are different problems with
 * different fixes: the wrong thing on the clipboard, a string from a newer
 * build, and a string that has been truncated in transit.
 */
export function decodeConnectionString(text: string): ConnectionStringResult {
  const trimmed = text.trim()

  const version = ANY_VERSION.exec(trimmed)
  if (!version) return { ok: false, reason: 'not-a-connection-string' }
  if (Number(version[1]) !== VERSION) return { ok: false, reason: 'newer-version' }

  let payload: unknown
  try {
    payload = JSON.parse(
      new TextDecoder().decode(base64urlnopad.decode(trimmed.slice(PREFIX.length))),
    )
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  // Arrays are objects, and one reaching the field checks below would be
  // reported `incomplete` — "generate a fresh one" — when what actually
  // happened is that the bytes are not this format at all.
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { ok: false, reason: 'malformed' }
  }

  const p = payload as Record<string, unknown>
  if (
    !nonEmptyString(p.endpoint) ||
    !nonEmptyString(p.region) ||
    !nonEmptyString(p.bucket) ||
    !nonEmptyString(p.accessKeyId) ||
    !nonEmptyString(p.secretAccessKey)
  ) {
    return { ok: false, reason: 'incomplete' }
  }

  // Rebuilt field by field rather than spread. The blob is untrusted input, and
  // a spread would carry anything the sender put in it — including a
  // `sessionToken` this format deliberately does not transport.
  const config: S3MirrorConfig = {
    endpoint: p.endpoint.trim(),
    region: p.region.trim(),
    bucket: p.bucket.trim(),
    accessKeyId: p.accessKeyId.trim(),
    secretAccessKey: p.secretAccessKey.trim(),
    // Re-segmented exactly the way `normalizeS3Config` does, and for a reason
    // the other fields do not have: `/sync` hands this config straight to
    // `connectBucket` without it ever passing through the form's
    // normalisation. A prefix of `' chats'` is a DIFFERENT key namespace — the
    // device connects, all four probe steps pass, and it quietly syncs into an
    // empty parallel tree beside the one its peers are using.
    prefix:
      typeof p.prefix === 'string' ? p.prefix.trim().split('/').filter(Boolean).join('/') : '',
    // Path-style is the default everywhere but AWS, so an absent flag means
    // true. Only an explicit `false` turns it off.
    forcePathStyle: p.forcePathStyle !== false,
  }

  return { ok: true, config, providerId: isProviderId(p.providerId) ? p.providerId : 'other' }
}

/**
 * The link a QR encodes: this app's own address with the string in the
 * fragment.
 *
 * The fragment is the point. It is never sent to a server — not in the request
 * line, not in a referrer — so the credential reaches the second device without
 * transiting anything on the way. The receiving route strips it from the
 * address bar before it does anything else.
 *
 * The colon is emitted raw, and that is the whole of the `.replace` below.
 * Terminal and IDE link openers run `encodeURI` over a URL they are about to
 * hand to a browser; `encodeURI` leaves `:` alone but escapes `%`, so a
 * pre-encoded `%3A` arrives as `%253A` and decodes to the literal text
 * `zsmirror1%3A…`, which fails the prefix check as "not a connection string".
 * A bare colon survives that pass untouched.
 *
 * The `encodeURIComponent` around it stays: `base64urlnopad` is the encoder
 * today, but the escaping and the alphabet are two independent defences
 * against the same thing, and dropping this one lets a later switch to plain
 * base64 put a `+` in a fragment that `URLSearchParams` then reads back as a
 * space — a 403 on the receiving device that reads exactly like a wrong key.
 * Escape everything, then un-escape only the one character that needs to be
 * literal. The decoder accepts both forms, so links already in the wild keep
 * working.
 */
export function connectionDeepLink(origin: string, connectionString: string): string {
  return `${origin}/sync#c=${encodeURIComponent(connectionString).replace(/%3A/g, ':')}`
}

/** The other half of `connectionDeepLink`, for whatever is holding a fragment. */
export function connectionStringFromFragment(hash: string): string | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''))
  const value = params.get('c')
  return value && value.length > 0 ? value : null
}
