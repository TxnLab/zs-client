import { describe, expect, it } from 'vitest'

import {
  endpointCautions,
  isLocalHost,
  providerById,
  providersInCategory,
  S3_PROVIDER_CATEGORIES,
  S3_PROVIDERS,
  type S3ProviderCategory,
} from './providers'
import { emptyS3Form } from './setup'

describe('mirror/s3 providers — presets', () => {
  it('resolves every id in the union', () => {
    for (const provider of S3_PROVIDERS) {
      expect(providerById(provider.id).id).toBe(provider.id)
    }
  })

  it('leaves the region editable exactly where the vendor has a choice', () => {
    // Filebase and R2 have one signing region each; typing another only breaks
    // the signature, so the field is locked rather than merely prefilled.
    expect(providerById('filebase').regionEditable).toBe(false)
    expect(providerById('r2').regionEditable).toBe(false)
    expect(providerById('aws').regionEditable).toBe(true)
    expect(providerById('garage').regionEditable).toBe(true)
    expect(providerById('seaweedfs').regionEditable).toBe(true)
  })

  it('guesses each self-hosted server’s own signing region rather than one default', () => {
    // Not cosmetic and not interchangeable: a wrong region fails as
    // `AuthorizationHeaderMalformed`, which a user reads as "my keys are
    // wrong". Garage's published samples sign against `garage`; SeaweedFS
    // against `us-east-1`. Collapsing both onto one value would make the guess
    // wrong for one of them every time.
    expect(providerById('garage').region).toBe('garage')
    expect(providerById('seaweedfs').region).toBe('us-east-1')
  })

  it('names the key pair the way each vendor’s own dashboard names it', () => {
    // The user is reading one specific dashboard while they fill the form in.
    // A field labelled with a synonym of what is on their screen is a field
    // they have to stop and reason about.
    expect(providerById('filebase').accessKeyLabel).toBe('Access token')
    expect(providerById('garage').accessKeyLabel).toBe('Key ID')
    expect(providerById('seaweedfs').accessKeyLabel).toBe('Access key')
    expect(providerById('aws').accessKeyLabel).toBe('Access key ID')
    expect(providerById('filebase').secretKeyLabel).toBe('Secret key')
    expect(providerById('aws').secretKeyLabel).toBe('Secret access key')
  })

  it('knows whose namespace each vendor’s bucket names live in', () => {
    // Filebase and AWS share one namespace across every customer; R2 is
    // per-account and a self-hosted server is per-server. It decides what the
    // form says, and getting it backwards tells a user to work around a
    // collision that cannot happen — or not to expect one that will.
    expect(providerById('filebase').bucketNamespace).toBe('global')
    expect(providerById('aws').bucketNamespace).toBe('global')
    expect(providerById('r2').bucketNamespace).toBe('private')
    expect(providerById('garage').bucketNamespace).toBe('private')
    expect(providerById('seaweedfs').bucketNamespace).toBe('private')
    // Unknown vendor: assume shared, since that is the advice that is merely
    // unnecessary when wrong rather than misleading.
    expect(providerById('other').bucketNamespace).toBe('global')
  })

  it('suggests no bucket name at all', () => {
    // A default would be the one name every user of this app tried first, and
    // on a shared namespace exactly one of them could ever have it.
    for (const provider of S3_PROVIDERS) {
      expect(JSON.stringify(provider)).not.toContain('zs-chats')
    }
    expect(emptyS3Form('filebase').bucket).toBe('')
  })

  it('uses path-style everywhere but AWS', () => {
    // Virtual-host addressing needs a wildcard certificate and per-bucket DNS,
    // which a self-hosted server behind one certificate does not have.
    expect(providerById('garage').forcePathStyle).toBe(true)
    expect(providerById('seaweedfs').forcePathStyle).toBe(true)
    expect(providerById('other').forcePathStyle).toBe(true)
    expect(providerById('aws').forcePathStyle).toBe(false)
  })

  it('keeps the escape hatch last, because that is what providerById falls back to', () => {
    expect(S3_PROVIDERS[S3_PROVIDERS.length - 1].id).toBe('other')
  })
})

describe('mirror/s3 providers — categories', () => {
  it('reaches every preset through exactly one category', () => {
    // The chooser renders category by category, so a preset whose category has
    // no heading — or a heading dropped from the list — is a provider the user
    // simply cannot pick, with nothing failing anywhere.
    const grouped = S3_PROVIDER_CATEGORIES.flatMap((c) => providersInCategory(c.id))
    expect(grouped.map((p) => p.id).sort()).toEqual(S3_PROVIDERS.map((p) => p.id).sort())
    expect(grouped).toHaveLength(S3_PROVIDERS.length)
  })

  it('offers storage the user hosts themselves as its own group', () => {
    // The product argument, not a taxonomy: a bucket on the user's own server
    // is the arrangement with no third party in it, and it only reads as a real
    // option if the chooser says so before anything is picked.
    //
    // Pinned as exact membership rather than `toContain`, in both directions.
    // A vendor drifting into the wrong group is not a cosmetic error — filing
    // Amazon S3 under "You host it" states the opposite of the thing this
    // grouping exists to say, and every `toContain` assertion stays green.
    expect(providersInCategory('self-hosted').map((p) => p.id)).toEqual(['garage', 'seaweedfs'])
    expect(providersInCategory('hosted').map((p) => p.id)).toEqual(['filebase', 'r2', 'aws'])
  })

  it('says which is which, in the words the user actually reads', () => {
    // Everything else here keys off `category.id`, which is invisible on
    // screen. Swap the two LABELS and every id-based assertion stays green
    // while the chooser files Amazon S3 under "You host it" and Garage under
    // "Someone hosts it" — stating the exact opposite of the thing this
    // grouping was added to communicate. The one string that carries the
    // argument was the one string nothing pinned.
    const label = (id: S3ProviderCategory) => S3_PROVIDER_CATEGORIES.find((c) => c.id === id)?.label
    expect(label('self-hosted')).toBe('You host it')
    expect(label('hosted')).toBe('Someone hosts it')
  })

  it('puts them on screen in the order the constant claims to be in', () => {
    // Its own doc comment says "in on-screen order", and the membership tests
    // above all normalise with `.sort()` or look up by id — so the order is
    // asserted nowhere and the comment is the only thing holding it. Reversed,
    // "Something else" heads the chooser and the escape hatch is the first
    // thing a user is offered.
    expect(S3_PROVIDER_CATEGORIES.map((c) => c.id)).toEqual(['hosted', 'self-hosted', 'other'])
  })

  it('does not file the unknown-vendor escape hatch under either', () => {
    // `other` is whatever the user is running — claiming it is hosted or
    // self-hosted would be a guess the app has no basis for.
    expect(providerById('other').category).toBe('other')
  })
})

describe('mirror/s3 providers — local addresses', () => {
  it('recognises loopback and the private ranges', () => {
    for (const host of [
      'localhost',
      'garage.local',
      '127.0.0.1',
      '10.1.2.3',
      '192.168.1.9',
      '172.16.0.1',
      '172.31.255.254',
      '169.254.1.1',
    ]) {
      expect(isLocalHost(host)).toBe(true)
    }
  })

  it('does not mistake a public address in the 172 block for a private one', () => {
    // 172.16/12 is 172.16 through 172.31. The obvious `^172\.` test would
    // condemn most of a public /8, and warn everyone using it that their
    // storage is unreachable when it is not.
    for (const host of ['172.15.0.1', '172.32.0.1', '172.5.0.1', 's3.example.com', '8.8.8.8']) {
      expect(isLocalHost(host)).toBe(false)
    }
  })
})

describe('mirror/s3 providers — endpoint cautions', () => {
  it('says nothing about an ordinary https endpoint', () => {
    expect(endpointCautions('https://s3.example.com')).toEqual([])
  })

  it('calls plain http on a public host a certain failure, not a caveat', () => {
    // A page served over https cannot reach it at all, in any browser.
    const [caution] = endpointCautions('http://storage.example.com')
    expect(caution).toContain('every browser')
  })

  it('treats a local http address as the permission-gated case it is', () => {
    // Browsers gate requests from a site to a local address behind a prompt
    // rather than refusing outright, so the advice is different from the
    // public-http case above.
    const [caution] = endpointCautions('http://localhost:9000')
    expect(caution).toContain('permission')
    expect(caution).not.toContain('every browser')
  })

  it('warns that a local https address is still not reachable from a phone', () => {
    const [caution] = endpointCautions('https://192.168.1.9:9000')
    expect(caution).toContain('phone')
  })

  it('steers a Filebase endpoint off the undocumented host', () => {
    const cautions = endpointCautions('https://s3.filebase.com')
    expect(cautions.some((line) => line.includes('s3.filebase.io'))).toBe(true)
    expect(cautions.some((line) => line.includes('IPFS'))).toBe(true)
    expect(endpointCautions('https://s3.filebase.io')).toEqual([])
  })

  it('says the IPFS hazard is per bucket, not per host', () => {
    // The two are separate facts and the earlier wording ran them together, so
    // a reader came away believing `.io` was the safe host and the bucket type
    // followed from it. Observed 2026-09-02: the type is chosen at creation,
    // and a bucket created over the S3 API is IPFS on either host — which is
    // why the setup flow sends the user to the console for that one step.
    const [caution] = endpointCautions('https://s3.filebase.com').filter((line) =>
      line.includes('IPFS'),
    )
    expect(caution).toContain('created in the console')
    expect(caution).toContain('S3 API')
    // The host warning is still there, and still its own claim.
    expect(caution).toContain('separate namespaces')
  })

  it('says nothing at all about an address it cannot parse', () => {
    // The form's own validation reports that; a second complaint about the
    // same field would be noise.
    expect(endpointCautions('not a url')).toEqual([])
  })
})
