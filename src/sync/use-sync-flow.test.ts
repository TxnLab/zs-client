/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'

vi.mock('../persistence/mirror/engine', () => ({
  exportBucketConnection: vi.fn(async () => null),
}))

import { forgetGeneratedBucketName, useSyncFlow } from './use-sync-flow'
import { railStateFor } from './constants'
import { exportBucketConnection } from '../persistence/mirror/engine'
import { BUCKET_RE } from '../persistence/mirror/backends/s3/setup'
import type { S3MirrorConfig } from '../persistence/mirror/backends/s3/client'

const stored = vi.mocked(exportBucketConnection)

const CONFIG: S3MirrorConfig = {
  endpoint: 'https://s3.filebase.io',
  region: 'auto',
  bucket: 'zs-k3v9m2qp',
  prefix: 'chats',
  accessKeyId: 'AKIAEXAMPLE',
  secretAccessKey: 'the-secret-that-must-not-be-seeded',
  forcePathStyle: true,
}

beforeEach(() => {
  stored.mockReset()
  stored.mockResolvedValue(null)
  forgetGeneratedBucketName()
})

afterEach(cleanup)

describe('useSyncFlow — the generated bucket name', () => {
  it('pre-fills the draft with a name the form would accept', () => {
    const { result } = renderHook(() => useSyncFlow({ lane: null, step: 'choose' }))
    expect(result.current.bucketName).toMatch(/^zs-[0-9a-z]{8}$/)
    expect(BUCKET_RE.test(result.current.bucketName)).toBe(true)
    expect(result.current.draft.bucket).toBe(result.current.bucketName)
  })

  it('keeps the same name across a remount', () => {
    // The name is carried into a provider console in another tab, and this
    // route gets remounted underneath itself while the session settles. A fresh
    // name on the remount leaves the user having created `zs-abc12345` while
    // the Keys screen pre-fills something else — and the failure lands as
    // `NoSuchBucket` against a bucket they are looking at.
    const first = renderHook(() => useSyncFlow({ lane: null, step: 'choose' }))
    const name = first.result.current.bucketName
    first.unmount()

    const second = renderHook(() => useSyncFlow({ lane: null, step: 'choose' }))
    expect(second.result.current.bucketName).toBe(name)
  })
})

describe('useSyncFlow — seeding from a stored connection', () => {
  it('fills everything the user does not have to retype', async () => {
    stored.mockResolvedValue({ config: CONFIG, providerId: 'filebase' })
    const { result } = renderHook(() =>
      useSyncFlow({ lane: 'bucket', step: 'keys', seedFromStored: true }),
    )
    await waitFor(() => expect(result.current.draft.bucket).toBe('zs-k3v9m2qp'))
    expect(result.current.draft).toMatchObject({
      providerId: 'filebase',
      endpoint: 'https://s3.filebase.io',
      region: 'auto',
      prefix: 'chats',
      forcePathStyle: true,
      accessKeyId: 'AKIAEXAMPLE',
    })
  })

  it('leaves the secret field empty even though the codec could fill it', async () => {
    // The whole reason this entry point exists is `permission-lapsed` — the key
    // has been revoked or narrowed, and the user is here to replace it. A
    // pre-filled secret is then a stale value they must notice and clear before
    // they can type the new one, and a bearer credential sitting in a text
    // field for no benefit at all. The config above proves it WAS readable.
    stored.mockResolvedValue({ config: CONFIG, providerId: 'filebase' })
    const { result } = renderHook(() =>
      useSyncFlow({ lane: 'bucket', step: 'keys', seedFromStored: true }),
    )
    await waitFor(() => expect(result.current.draft.accessKeyId).toBe('AKIAEXAMPLE'))
    expect(result.current.draft.secretAccessKey).toBe('')
  })

  it('drops the secret from an explicit seed too, not just the stored one', async () => {
    // The dialog seeds from `openSyncSetup`'s arguments rather than from the
    // codec, which is a second way in — and amendment 1 has to hold on both.
    // Enforced inside the hook so a caller cannot opt out by accident.
    const { result } = renderHook(() =>
      useSyncFlow({
        lane: 'bucket',
        step: 'keys',
        seed: {
          bucket: 'zs-seeded',
          accessKeyId: 'AKIASEEDED',
          secretAccessKey: 'must-not-survive',
        },
      }),
    )
    expect(result.current.draft.bucket).toBe('zs-seeded')
    expect(result.current.draft.accessKeyId).toBe('AKIASEEDED')
    expect(result.current.draft.secretAccessKey).toBe('')
  })

  it('opens on the step it was handed, without consulting the address', async () => {
    // The hook never reads `location` — the route and the dialog both hand it
    // an entry, which is what lets one wizard serve both.
    const { result } = renderHook(() => useSyncFlow({ lane: 'bucket', step: 'console' }))
    expect(result.current.lane).toBe('bucket')
    expect(result.current.step).toBe('console')
  })

  it('does not read the stored connection at all when the entry did not ask', async () => {
    renderHook(() => useSyncFlow({ lane: null, step: 'choose' }))
    await waitFor(() => expect(stored).not.toHaveBeenCalled())
  })

  it('names no bucket at all when there is nothing stored to seed from', async () => {
    // It used to fall back to the generated name here. On a repair that is a
    // plausible WRONG answer — the screen would name a bucket the user does not
    // own, and the checks would then run against one that does not exist. An
    // empty field says the true thing: this entry knows of no bucket yet.
    stored.mockResolvedValue(null)
    const { result } = renderHook(() =>
      useSyncFlow({ lane: 'repair-keys', step: 'keys', seedFromStored: true }),
    )
    await waitFor(() => expect(stored).toHaveBeenCalled())
    expect(result.current.draft.bucket).toBe('')
    // The generated name still exists for the setup lane that owns it.
    expect(result.current.bucketName).toMatch(BUCKET_RE)
  })
})

describe('useSyncFlow — moving between steps', () => {
  it('enters a lane on its first SCREEN, not its first rail beat', () => {
    // The bucket and folder lists open on `choose`, correctly — the user has
    // just completed that step and the rail should show it done. But `choose`
    // has no screen inside a lane, so entering on it leaves the user looking at
    // the lane choice they just made.
    const { result } = renderHook(() => useSyncFlow({ lane: null, step: 'choose' }))
    act(() => result.current.chooseLane('bucket'))
    expect(result.current.lane).toBe('bucket')
    expect(result.current.step).toBe('provider')

    act(() => result.current.chooseLane('folder'))
    expect(result.current.step).toBe('folder')

    act(() => result.current.chooseLane('device2'))
    expect(result.current.step).toBe('paste')
  })

  it('shows the Choose beat as done once a lane is entered', () => {
    // The rail state is what makes the beat worth keeping in the list at all.
    const { result } = renderHook(() => useSyncFlow({ lane: null, step: 'choose' }))
    act(() => result.current.chooseLane('bucket'))
    expect(railStateFor(result.current.lane, result.current.step)).toEqual({ active: 1, done: 1 })
  })

  it('walks back one step along the lane it is in', () => {
    const { result } = renderHook(() => useSyncFlow({ lane: 'bucket', step: 'keys' }))
    act(() => result.current.back())
    expect(result.current.step).toBe('console')
  })

  it('leaves the lane entirely from its first step', () => {
    // Device 2's list has no `Choose` beat, so there is nothing behind `Paste`
    // to walk back to within the lane itself.
    const { result } = renderHook(() => useSyncFlow({ lane: 'device2', step: 'paste' }))
    act(() => result.current.back())
    expect(result.current.lane).toBeNull()
    expect(result.current.step).toBe('choose')
  })

  it('re-seeds only the fields a preset owns, leaving what was typed', () => {
    const { result } = renderHook(() => useSyncFlow({ lane: 'bucket', step: 'provider' }))
    act(() => result.current.setDraft({ accessKeyId: 'typed-by-hand', bucket: 'mine' }))
    act(() => result.current.chooseProvider('aws'))
    expect(result.current.draft).toMatchObject({
      providerId: 'aws',
      region: 'us-east-1',
      forcePathStyle: false,
      accessKeyId: 'typed-by-hand',
      bucket: 'mine',
    })
  })

  it('ticks checklist items on and off without gating anything', () => {
    const { result } = renderHook(() => useSyncFlow({ lane: 'bucket', step: 'console' }))
    act(() => result.current.toggleTick('cors'))
    expect(result.current.ticks.has('cors')).toBe(true)
    act(() => result.current.toggleTick('cors'))
    expect(result.current.ticks.has('cors')).toBe(false)
  })
})

describe('useSyncFlow — seeding survives an effect that runs twice', () => {
  it('seeds the stored bucket even when React runs the effect mount → cleanup → mount', async () => {
    // The bug this pins cost a whole test round. The effect guarded itself with
    // a ref AND discarded its read from the cleanup: run one flipped the ref
    // and started the read, the cleanup marked that read dead, and run two
    // returned early because the ref was already set. Nothing was ever seeded.
    //
    // The user saw it as a repair screen naming a freshly generated `zs-…`
    // instead of the bucket they own — and checks that then ran against a
    // bucket that does not exist. StrictMode reproduces the double invocation
    // that dev mode performs anyway.
    stored.mockResolvedValue({ config: CONFIG, providerId: 'filebase' })

    const { result } = renderHook(
      () => useSyncFlow({ lane: 'repair-cors', step: 'cors', seedFromStored: true }),
      { wrapper: StrictMode },
    )

    await waitFor(() => expect(result.current.draft.bucket).toBe(CONFIG.bucket))
    expect(result.current.draft.accessKeyId).toBe(CONFIG.accessKeyId)
    expect(result.current.draft.secretAccessKey).toBe('')
  })

  it('opens a repair with no bucket rather than a generated one', () => {
    // The generated name belongs to setup — it is the bucket about to be
    // created. On a repair it is a plausible wrong answer, and it is rendered
    // on screen before the read lands.
    stored.mockResolvedValue({ config: CONFIG, providerId: 'filebase' })

    const { result } = renderHook(() =>
      useSyncFlow({ lane: 'repair-cors', step: 'cors', seedFromStored: true }),
    )

    expect(result.current.draft.bucket).toBe('')
    // Setup still gets one, and it still has to look like a bucket name.
    const setup = renderHook(() => useSyncFlow({ lane: 'bucket', step: 'provider' }))
    expect(setup.result.current.draft.bucket).toMatch(BUCKET_RE)
  })
})
