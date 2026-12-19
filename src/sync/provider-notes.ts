import type { S3ProviderId } from '../persistence/mirror/backends/s3/providers'

// Where the console steps happen, per provider.
//
// The client's `providers.ts` deliberately names no vendor beyond what a
// request needs — endpoint, region, path-style, key labels. This is the other
// half: the pages a user has to visit and the facts about each vendor's console
// that the checklist encodes. Kept apart so `backends/s3/` stays free of URLs
// that rot when a dashboard is reorganised.
//
// Mirrors `zs-sync-setup`'s `provider-notes.ts`, which is where the observed
// behaviour behind these entries was recorded (live pass, 2026-09-02).

export interface ProviderConsole {
  /** The console's front door, linked from the step header. Null for self-hosted. */
  home: string | null
  /** Where buckets are made. */
  buckets: string | null
  /** Where keys are made. */
  keys: string | null
  /**
   * Does this provider have object versioning worth a checklist row?
   *
   * Only where the feature is real: R2 has none, and Garage's is a stub that
   * always answers "not enabled". A row telling a Garage user to check a
   * setting that does not exist is a step they cannot complete.
   */
  versioning: boolean
  /**
   * Can the terminal tool create the bucket?
   *
   * False on Filebase, where a bucket created over the S3 API lands on IPFS
   * with no way to choose otherwise (observed), and on R2, where creation needs
   * an Admin Read & Write token rather than the object-scoped one the app keeps.
   */
  toolCreatesBucket: boolean
}

export const PROVIDER_CONSOLES: Record<S3ProviderId, ProviderConsole> = {
  filebase: {
    home: 'https://console.filebase.com',
    buckets: 'https://console.filebase.com/buckets',
    keys: 'https://console.filebase.com/keys',
    versioning: true,
    toolCreatesBucket: false,
  },
  r2: {
    home: 'https://dash.cloudflare.com',
    buckets: 'https://dash.cloudflare.com/?to=/:account/r2/overview',
    keys: 'https://dash.cloudflare.com/?to=/:account/r2/api-tokens',
    versioning: false,
    toolCreatesBucket: false,
  },
  aws: {
    home: 'https://s3.console.aws.amazon.com/s3/buckets',
    buckets: 'https://s3.console.aws.amazon.com/s3/buckets',
    keys: 'https://console.aws.amazon.com/iam/home#/users',
    versioning: true,
    toolCreatesBucket: true,
  },
  garage: { home: null, buckets: null, keys: null, versioning: false, toolCreatesBucket: true },
  seaweedfs: { home: null, buckets: null, keys: null, versioning: true, toolCreatesBucket: true },
  other: { home: null, buckets: null, keys: null, versioning: false, toolCreatesBucket: true },
}

export function consoleFor(providerId: S3ProviderId): ProviderConsole {
  return PROVIDER_CONSOLES[providerId]
}
