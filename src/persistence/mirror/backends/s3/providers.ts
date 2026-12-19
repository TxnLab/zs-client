// The providers we can fill a form in for, and the endpoint hazards that are
// worth stopping a user on.
//
// The backend itself is provider-agnostic — nothing under `backends/s3/` other
// than this file names a vendor, and adding a provider is a preset here rather
// than a code path anywhere else. What lives here is only what a user cannot
// reasonably be expected to know: which host to sign against, what to put in
// the region field when the vendor does not have regions, and whether the
// vendor's TLS certificate covers `<bucket>.<host>`.
//
// **The self-hosted category is the reason this list is not just "Filebase".**
// A server the user runs is the configuration where "your own storage" needs no
// qualification: no vendor, no account, no third party. Everything else here is
// the same arrangement with a different amount of convenience traded in, which
// is why the two groups are labelled on screen rather than mixed into one row.
//
// Garage and SeaweedFS are the two named self-hosted servers because both
// implement the whole surface this app needs — `ListObjectsV2` and the
// `PutBucketCors` / `GetBucketCors` / `DeleteBucketCors` trio — in their
// free, maintained server. MinIO was named here first and is not any more: the
// community edition's repository was archived in February 2026, and per-bucket
// CORS had already moved to the paid product before that. An existing MinIO
// still works and belongs under `other`.

/** Which vendor's defaults to prefill. `other` prefills nothing. */
export type S3ProviderId = 'filebase' | 'r2' | 'aws' | 'garage' | 'seaweedfs' | 'other'

/**
 * Whose machine the storage is on.
 *
 * The distinction is the product argument, not a taxonomy: `self-hosted` is the
 * arrangement with no third party in it at all, and it reads as a real option
 * only if the UI says so before the user has picked. `other` is neither — it is
 * the escape hatch for a server this file has never heard of.
 */
export type S3ProviderCategory = 'hosted' | 'self-hosted' | 'other'

export interface S3Provider {
  id: S3ProviderId
  label: string
  category: S3ProviderCategory
  /** Fixed endpoint, or null when it is per-account and must be typed. */
  endpoint: string | null
  endpointPlaceholder: string
  region: string
  /** False when the vendor has exactly one signing region and typing another only breaks it. */
  regionEditable: boolean
  /**
   * Path-style (`endpoint/bucket/key`) rather than virtual-host style
   * (`bucket.endpoint/key`).
   *
   * True for everything except AWS, and the reason is TLS rather than
   * preference: virtual-host style needs a wildcard certificate and per-bucket
   * DNS, which a self-hosted server behind a single-name certificate does not
   * have. AWS is the exception both because it has the wildcard cert and
   * because path-style is the deprecated form there.
   */
  forcePathStyle: boolean
  /**
   * What the vendor's own dashboard calls the two halves of the key pair.
   *
   * SigV4 calls them the access key id and the secret access key, and the
   * config fields keep those names because that is what they are on the wire.
   * The *form* does not: a user is looking at one specific dashboard while they
   * fill it in, and a field labelled with a synonym of what is on their screen
   * is a field they have to stop and reason about. Filebase issues an "access
   * token"; `garage key create` prints a "Key ID"; SeaweedFS calls it an
   * "access key"; AWS and R2 say "access key ID".
   */
  accessKeyLabel: string
  secretKeyLabel: string
  /**
   * Whose namespace bucket names live in.
   *
   * `global` means the name is shared with every other customer of that
   * service, so an obvious one is almost certainly taken and the failure
   * arrives as a creation error on their dashboard rather than anything this
   * app can see. `private` means the namespace is the user's own account or
   * their own server, where any name works and a suggested one is harmless.
   *
   * This is why nothing here suggests a bucket name: a default would be the
   * one name every user of this app tried first, and on a global namespace
   * exactly one of them could ever have it.
   */
  bucketNamespace: 'global' | 'private'
}

// Array order is on-screen order within each category, and `other` stays last
// because `providerById` falls back to the final element.
export const S3_PROVIDERS: readonly S3Provider[] = [
  {
    id: 'filebase',
    label: 'Filebase',
    category: 'hosted',
    // The `.io` host is Filebase's documented S3 endpoint and `auto` its
    // documented region — see `endpointCautions` for why the `.com` host is
    // called out rather than quietly accepted.
    endpoint: 'https://s3.filebase.io',
    endpointPlaceholder: 'https://s3.filebase.io',
    region: 'auto',
    regionEditable: false,
    forcePathStyle: true,
    accessKeyLabel: 'Access token',
    secretKeyLabel: 'Secret key',
    bucketNamespace: 'global',
  },
  {
    id: 'r2',
    label: 'Cloudflare R2',
    category: 'hosted',
    endpoint: null,
    endpointPlaceholder: 'https://<account-id>.r2.cloudflarestorage.com',
    region: 'auto',
    regionEditable: false,
    forcePathStyle: true,
    accessKeyLabel: 'Access key ID',
    secretKeyLabel: 'Secret access key',
    bucketNamespace: 'private',
  },
  {
    id: 'aws',
    label: 'Amazon S3',
    category: 'hosted',
    endpoint: null,
    endpointPlaceholder: 'https://s3.us-east-1.amazonaws.com',
    region: 'us-east-1',
    regionEditable: true,
    forcePathStyle: false,
    accessKeyLabel: 'Access key ID',
    secretKeyLabel: 'Secret access key',
    bucketNamespace: 'global',
  },
  {
    id: 'garage',
    label: 'Garage',
    category: 'self-hosted',
    endpoint: null,
    endpointPlaceholder: 'https://storage.example.com',
    // Garage signs against whatever `s3_region` in its own config says, and
    // every published sample sets `garage` — so that is the better guess than
    // `us-east-1`. Getting it wrong is worth guessing well because the failure
    // arrives as `AuthorizationHeaderMalformed`, which reads as a credential
    // problem and is not one.
    region: 'garage',
    regionEditable: true,
    forcePathStyle: true,
    // `garage key create` prints "Key ID" and "Secret key" under those names.
    accessKeyLabel: 'Key ID',
    secretKeyLabel: 'Secret key',
    bucketNamespace: 'private',
  },
  {
    id: 'seaweedfs',
    label: 'SeaweedFS',
    category: 'self-hosted',
    endpoint: null,
    endpointPlaceholder: 'https://storage.example.com',
    // SeaweedFS signs against `us-east-1` unless its operator configured
    // another region, so the field stays editable and starts on the default.
    region: 'us-east-1',
    regionEditable: true,
    forcePathStyle: true,
    // `s3.configure` takes `-access_key` / `-secret_key`.
    accessKeyLabel: 'Access key',
    secretKeyLabel: 'Secret key',
    bucketNamespace: 'private',
  },
  {
    id: 'other',
    label: 'Other S3-compatible',
    category: 'other',
    endpoint: null,
    endpointPlaceholder: 'https://s3.example.com',
    region: 'us-east-1',
    regionEditable: true,
    forcePathStyle: true,
    accessKeyLabel: 'Access key ID',
    secretKeyLabel: 'Secret access key',
    // Unknowable from here: this is whatever the user is running. `global` is
    // the cautious half of the guess — it tells them a name may be taken,
    // which is noise on their own server but avoids the reverse mistake of
    // promising a private namespace a hosted service does not have.
    bucketNamespace: 'global',
  },
]

/** The categories in on-screen order, each with the heading it renders under. */
export const S3_PROVIDER_CATEGORIES: readonly { id: S3ProviderCategory; label: string }[] = [
  { id: 'hosted', label: 'Someone hosts it' },
  { id: 'self-hosted', label: 'You host it' },
  { id: 'other', label: 'Something else' },
]

export function providersInCategory(category: S3ProviderCategory): S3Provider[] {
  return S3_PROVIDERS.filter((p) => p.category === category)
}

export function providerById(id: S3ProviderId): S3Provider {
  // The list is a constant and every id in the union appears in it, so the
  // fallback is unreachable rather than a real default.
  return S3_PROVIDERS.find((p) => p.id === id) ?? S3_PROVIDERS[S3_PROVIDERS.length - 1]
}

/**
 * Is this host a loopback or private-network address?
 *
 * Not a security check — it decides whether to warn. The ranges are the ones
 * browsers treat as "local network" for the permission gate: loopback,
 * RFC1918, link-local, and `.local` names.
 */
export function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true
  if (host === '[::1]' || host === '::1') return true
  if (/^127\./.test(host)) return true
  if (/^10\./.test(host)) return true
  if (/^192\.168\./.test(host)) return true
  if (/^169\.254\./.test(host)) return true
  // 172.16.0.0 – 172.31.255.255. Written as a range test rather than a regex
  // because `172.3.` and `172.320.` both match the obvious pattern and neither
  // is in the block.
  const octets = host.split('.')
  if (octets.length === 4 && octets[0] === '172') {
    const second = Number(octets[1])
    if (Number.isInteger(second) && second >= 16 && second <= 31) return true
  }
  return false
}

/**
 * Things about this endpoint the user should know before they connect.
 *
 * Cautions, not errors: every one of them describes something that may well
 * work in the browser the user is sitting in front of and fail in the next one,
 * which is precisely the class of problem that is unbearable to diagnose after
 * the fact. Ordered most-likely-to-bite first.
 */
export function endpointCautions(endpoint: string): string[] {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return []
  }
  const cautions: string[] = []

  if (url.protocol === 'http:') {
    cautions.push(
      isLocalHost(url.hostname)
        ? 'This is a plain http:// address on your own machine or network. Browsers allow that only after asking your permission, and some refuse outright — putting a TLS certificate in front of your storage is the configuration that works everywhere.'
        : 'This is a plain http:// address. A page served over https cannot make requests to it, so this will fail in every browser. Use https://.',
    )
  } else if (isLocalHost(url.hostname)) {
    cautions.push(
      'This address is on your own machine or local network. Browsers now ask permission before a website may reach one, and a phone on a different network will not reach it at all — give your storage a public hostname if you want your other devices to sync.',
    )
  }

  if (url.hostname === 's3.filebase.com') {
    // Two separate facts, and the earlier wording ran them together as one.
    // The host warning stands on its own: `.com` and `.io` are different
    // namespaces, so an S3-type bucket created on `.io` answers 404 on `.com`
    // (observed 2026-09-02). But IPFS-vs-S3 is a **per-bucket** property chosen
    // at creation, not a property of the host — and every bucket created over
    // the S3 API is an IPFS one regardless of which host created it, which is
    // why the setup flow sends the user to the console for that step.
    cautions.push(
      'Filebase documents s3.filebase.io as its S3 endpoint, and the two hosts are separate namespaces — a bucket made on one is not visible on the other. Whichever host you use, the bucket has to have been created in the console with the S3 type: buckets created over the S3 API are always IPFS ones, whose objects stay fetchable by CID from public gateways even when the bucket is private, and for which unpinning is not a guaranteed delete.',
    )
  }

  return cautions
}
