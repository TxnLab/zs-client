import { describe, expect, it } from 'vitest'

import {
  consoleChecklist,
  consoleHeading,
  terminalChecklist,
  terminalCommand,
  terminalSummary,
  versioningNote,
} from './console-checklists'
import { emptyS3Form } from '../persistence/mirror/backends/s3/setup'
import { S3_PROVIDERS } from '../persistence/mirror/backends/s3/providers'
import { consoleFor } from './provider-notes'

const BUCKET = 'zs-k3v9m2qp'
const ids = S3_PROVIDERS.map((p) => p.id)

describe('console checklist — the versioning caveat, only where versioning is real', () => {
  it('warns Filebase, AWS and SeaweedFS users', () => {
    // Deleting a chat has to actually delete it, and a version history keeps
    // the copy the user asked to be rid of. No check catches this: `Can delete`
    // passes against a versioned bucket, which answers a DELETE by writing a
    // delete marker over a copy it keeps.
    for (const id of ['filebase', 'aws', 'seaweedfs'] as const) {
      expect(versioningNote(id)).toContain('deleted')
    }
  })

  it('says nothing to R2 and Garage, which have nothing to switch', () => {
    // R2 has no versioning at all and Garage's is a stub that always answers
    // "not enabled". Telling those users to check a setting sends them looking
    // for something that is not there.
    for (const id of ['r2', 'garage'] as const) {
      expect(versioningNote(id)).toBeNull()
    }
  })

  it('is never a checklist row, on any provider', () => {
    // As a row it was a step that asks the user to do nothing — this flow
    // generates a NEW bucket, and a new bucket has versioning off everywhere it
    // exists at all. Filebase, the default lane, has no versioning control in
    // its console for anyone to switch even if they wanted to.
    for (const id of ids) {
      expect(consoleChecklist(id, BUCKET).map((i) => i.id)).not.toContain('versioning')
    }
  })
})

describe('console checklist — what each provider actually has to do', () => {
  it('carries the generated bucket name wherever a bucket is created', () => {
    for (const id of ids) {
      const rows = consoleChecklist(id, BUCKET)
      const mentions = rows.some((r) => r.copy === BUCKET || r.code?.includes(BUCKET))
      expect(mentions, `${id} never names the bucket`).toBe(true)
    }
  })

  it('gives every provider a CORS row, since no browser can apply it', () => {
    // The preflight chicken-and-egg: a PUT to `?cors` is a cross-origin request
    // like any other, so it needs the rule it would be installing. This step
    // can never be automated away, on any provider.
    for (const id of ids) {
      expect(
        consoleChecklist(id, BUCKET).some((r) => r.cors),
        id,
      ).toBe(true)
    }
  })

  it('keeps “S3, not IPFS” a detail on the Filebase bucket row', () => {
    // Deliberately not a sixth check on screen 7: the browser cannot read
    // `x-amz-meta-cid` because the CORS rule exposes only ETag.
    const bucketRow = consoleChecklist('filebase', BUCKET).find((r) => r.id === 'bucket')
    expect(bucketRow?.detail).toContain('S3, not IPFS')
  })

  it('distinguishes R2’s two tokens, which is the thing to get wrong there', () => {
    // The narrow token passes all five checks and still cannot create the
    // bucket or edit CORS, so a user who made only that one gets a green run
    // after two failures they could not explain.
    const keys = consoleChecklist('r2', BUCKET).find((r) => r.id === 'keys')
    expect(keys?.text).toContain('Object Read & Write')
    expect(keys?.detail).toContain('Admin Read & Write')
  })

  it('warns Filebase users that Read-Only passes the early checks', () => {
    const cors = consoleChecklist('filebase', BUCKET).find((r) => r.id === 'cors')
    expect(cors?.text).toContain('Public Read-Write')
    expect(cors?.detail).toContain('Read-Only')
  })

  it('gives every row a stable id and a line of text', () => {
    for (const id of ids) {
      const rows = consoleChecklist(id, BUCKET)
      expect(rows.length).toBeGreaterThan(0)
      expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length)
      for (const row of rows) expect(row.text).toBeTruthy()
    }
  })
})

describe('terminal checklist — four rows, and the one that varies', () => {
  it('is always the same four beats', () => {
    for (const id of ids) {
      expect(terminalChecklist(id, BUCKET).map((r) => r.id)).toEqual([
        'create',
        'keys',
        'run',
        'link',
      ])
    }
  })

  it('sends Filebase and R2 users to create the bucket themselves', () => {
    // Filebase: a bucket created over the S3 API lands on IPFS with no way to
    // choose otherwise. R2: creation needs an Admin token, not the object-scoped
    // one the app keeps.
    expect(terminalChecklist('filebase', BUCKET)[0].copy).toBe(BUCKET)
    expect(terminalChecklist('filebase', BUCKET)[0].detail).toContain('IPFS')
    expect(terminalChecklist('r2', BUCKET)[0].detail).toContain('Admin Read & Write')
  })

  it('tells everyone else the command makes it', () => {
    for (const id of ['aws', 'garage', 'seaweedfs', 'other'] as const) {
      expect(terminalChecklist(id, BUCKET)[0].text).toContain('the command makes the bucket')
    }
  })
})

describe('terminal command — only the flags the wizard knows the answers to', () => {
  it('passes the provider and the bucket and nothing else for a preset', () => {
    // Endpoint and region come from the preset, so passing them would only
    // repeat what the tool already has.
    expect(terminalCommand('filebase', BUCKET)).toBe(
      'npx @txnlab/zs-sync-setup --provider filebase --bucket zs-k3v9m2qp',
    )
    expect(terminalCommand('aws', BUCKET)).not.toContain('--region')
  })

  it('passes what the user typed for a server the tool cannot guess', () => {
    const draft = {
      ...emptyS3Form('other'),
      endpoint: 'https://storage.example.com',
      region: 'garage',
    }
    const command = terminalCommand('other', BUCKET, draft)
    expect(command).toContain('--endpoint https://storage.example.com')
    expect(command).toContain('--region garage')
  })

  it('omits an Other flag the user left blank rather than passing an empty one', () => {
    const draft = { ...emptyS3Form('other'), endpoint: '   ', region: '' }
    const command = terminalCommand('other', BUCKET, draft)
    expect(command).not.toContain('--endpoint')
    expect(command).not.toContain('--region')
  })

  it('says what the command does, and that keys still come from elsewhere', () => {
    for (const id of ids) expect(terminalSummary(id)).toContain('Keys still come from')
    expect(terminalSummary('filebase')).toContain('Checks the bucket')
    expect(terminalSummary('aws')).toContain('Creates the bucket')
  })
})

describe('console checklist — the CORS rule, shown or folded', () => {
  it('folds the rule on Filebase, whose row offers a one-click preset instead', () => {
    // The block sitting open under "choose Public Read-Write and save" was
    // read AS the instruction — the preset above it went unseen — so on the
    // one provider with a one-click path the JSON is the fallback, not the
    // headline.
    const cors = consoleChecklist('filebase', BUCKET).find((r) => r.id === 'cors')

    expect(cors?.cors).toBe('folded')
    expect(cors?.detail).not.toContain('paste')
  })

  it('leaves the rule open everywhere pasting it is the step', () => {
    // R2 and AWS have no preset: the JSON is the thing the user came to this
    // row for, and folding it would hide the only content it has.
    for (const id of ['r2', 'aws', 'other'] as const) {
      const cors = consoleChecklist(id, BUCKET).find((r) => r.id === 'cors')
      expect(cors?.cors).toBe('shown')
    }
  })
})

describe('console checklist — the step heading', () => {
  it('names the console on the side where the console is the place', () => {
    expect(consoleHeading('filebase', 'console')).toBe('Do these in the Filebase console')
    expect(consoleHeading('r2', 'console')).toBe('Do these in the Cloudflare R2 console')
    expect(consoleHeading('aws', 'console')).toBe('Do these in the Amazon S3 console')
  })

  it('names no console for the providers that have none', () => {
    // Garage, SeaweedFS and Other have `home: null` — the same flag that keeps
    // the "Open X" link off this screen — and their console-route rows are
    // shell commands. "Do these in the Garage console" sent them to a console
    // the product does not have, over three `garage`/`aws` invocations.
    for (const id of ['garage', 'seaweedfs', 'other'] as const) {
      expect(consoleFor(id).home).toBeNull()
      expect(consoleHeading(id, 'console')).toBe('Set up the bucket')
    }
  })

  it('names the route, not a place, on the terminal side', () => {
    // The heading was always the console one. True enough for Filebase and R2,
    // whose terminal list still starts in a console — but AWS, Garage,
    // SeaweedFS and Other open that list with "Nothing to create — the command
    // makes the bucket", under a heading that had just sent them to a console
    // to make one. Every provider on this side gets the route instead.
    for (const id of ids) {
      expect(consoleHeading(id, 'terminal')).toBe('Set this up from a terminal')
      expect(consoleHeading(id, 'terminal')).not.toContain('console')
    }
  })
})
