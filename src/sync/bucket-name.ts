import { base32crockford } from '@scure/base'

import { BUCKET_RE } from '../persistence/mirror/backends/s3/setup'

/**
 * A bucket name the user does not have to invent.
 *
 * Naming a bucket is the step where a first-time setup stalls: on Filebase and
 * S3 the namespace is shared with every other customer, so every obvious name
 * is taken, and the failure arrives as a creation error on a console page in
 * another tab — nothing this app can see or explain. `providers.ts` says why
 * nothing here suggests a *fixed* default; a random one is the other half of
 * that reasoning, and it is why this generates rather than proposing `zs-chats`.
 *
 * Crockford base32, not RFC 4648: it drops `I`, `L`, `O` and `U`, so the name
 * survives being read off one screen and typed into another — which is exactly
 * what happens between here and the provider's console. 5 bytes is 40 bits,
 * which is 8 characters with no padding to strip.
 *
 * Lowercased because S3 bucket names are, and validated against the form's own
 * `BUCKET_RE` so a generated name can never be one the form would reject.
 */
export function generateBucketName(): string {
  const name = `zs-${base32crockford.encode(crypto.getRandomValues(new Uint8Array(5))).toLowerCase()}`
  // Unreachable by construction, and asserted rather than trusted: this value
  // is carried to a provider console and typed in by hand before anything
  // validates it, so a drift between the alphabet here and the regex there
  // would surface as a creation failure in a different application.
  if (!BUCKET_RE.test(name)) throw new Error('generated bucket name is not a valid bucket name')
  return name
}
